import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { silentLogger, type Logger } from '../logger';
import type { InspectorConfig, InspectionConfig } from './goalTypes';

/** 内置综合评审员：对应改造前的单评审能力，不可删除/停用。 */
export const BUILTIN_INSPECTOR_ID = 'builtin-reviewer';

export const INSPECTOR_ID_PATTERN = /^[a-z][a-z0-9_-]{2,40}$/;
export const INSPECTOR_PROMPT_MIN = 20;
export const INSPECTOR_PROMPT_MAX = 2000;
export const INSPECTOR_TEMPLATE_MAX = 20000;

/** 检查员模板可用占位符（公共骨架由检查员自己维护）。 */
export const INSPECTOR_TEMPLATE_PLACEHOLDERS = [
  'name',
  'domain',
  'focus',
  'goal',
  'supplement',
  'subgoalBlock',
  'completedBlock',
  'result',
  'evidenceBlock',
  'rules',
  'outputFormat',
] as const;

/** 缺少这些占位符会让检查员失去目标/产物/输出约束，直接拒绝保存。 */
export const REQUIRED_INSPECTOR_TEMPLATE_PLACEHOLDERS: readonly string[] = ['goal', 'result', 'outputFormat'];

export const DEFAULT_INSPECTORS: readonly InspectorConfig[] = [
  {
    id: BUILTIN_INSPECTOR_ID,
    name: '综合评审员',
    domain: '通用验收',
    description: '按目标与验收标准做通用检查，覆盖完整性、正确性、边界与可运行性。',
    prompt: '重点检查：目标是否被完整覆盖；关键路径是否可运行；边界与异常是否处理；结论是否有可复核的依据。',
    profileId: 'x-router',
    model: '',
    template: '',
    enabled: true,
    builtin: true,
    order: 0,
  },
];

const inspectorSchema = z
  .object({
    id: z.string().regex(INSPECTOR_ID_PATTERN, 'id 需为 3-41 位小写字母/数字/下划线/连字符，且以字母开头'),
    name: z.string().trim().min(1).max(30),
    domain: z.string().trim().min(1).max(20),
    description: z.string().trim().max(200).default(''),
    prompt: z.string().trim().min(INSPECTOR_PROMPT_MIN).max(INSPECTOR_PROMPT_MAX),
    template: z.string().max(INSPECTOR_TEMPLATE_MAX).default(''),
    profileId: z.string().min(1),
    model: z.string().max(200).default(''),
    enabled: z.boolean().default(true),
    builtin: z.boolean().default(false),
    order: z.number().int().min(0).max(999).default(100),
  })
  .strict();

const inspectorsFileSchema = z.object({
  version: z.number().int().default(1),
  items: z.array(inspectorSchema).max(50).default([]),
});

export type InspectorsFile = z.infer<typeof inspectorsFileSchema>;

/** 规范化：补齐内置评审员、去重、排序，并强制内置项不可停用。 */
export function normalizeInspectors(items: InspectorConfig[]): InspectorConfig[] {
  const byId = new Map<string, InspectorConfig>();
  for (const item of items) {
    if (byId.has(item.id)) continue;
    // builtin 只允许内置 id，避免自定义项被误标成不可删。
    byId.set(item.id, { ...item, template: item.template ?? '', builtin: item.id === BUILTIN_INSPECTOR_ID });
  }
  const builtin = byId.get(BUILTIN_INSPECTOR_ID) ?? { ...DEFAULT_INSPECTORS[0] };
  byId.set(BUILTIN_INSPECTOR_ID, {
    ...builtin,
    id: BUILTIN_INSPECTOR_ID,
    template: builtin.template ?? '',
    builtin: true,
    enabled: true,
  });
  return [...byId.values()].sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));
}

export function parseInspectors(input: unknown): InspectorConfig[] {
  const parsed = inspectorsFileSchema.parse(input ?? {});
  return normalizeInspectors(parsed.items as InspectorConfig[]);
}

/** 校验单个检查员（供管理端写入/更新使用）。 */
export function parseInspector(input: unknown): InspectorConfig {
  return inspectorSchema.parse(input) as InspectorConfig;
}

const TEMPLATE_PLACEHOLDER_RE = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g;

export interface InspectorTemplateValidation {
  ok: boolean;
  error?: string;
  missing?: string[];
  unknown?: string[];
}

/** 校验单个检查员的自定义模板；空串表示使用内置模板。 */
export function validateInspectorTemplate(template: string): InspectorTemplateValidation {
  const text = template ?? '';
  if (!text.trim()) return { ok: true };
  if (text.length < 100) {
    return { ok: false, error: '模板过短（至少 100 字符），无法覆盖检查要素' };
  }
  const used = new Set<string>();
  for (const match of text.matchAll(TEMPLATE_PLACEHOLDER_RE)) used.add(match[1]);
  const known = new Set<string>(INSPECTOR_TEMPLATE_PLACEHOLDERS);
  const unknown = [...used].filter((name) => !known.has(name));
  if (unknown.length) {
    return { ok: false, error: `存在未知占位符：${unknown.map((name) => `{{${name}}}`).join('、')}`, unknown };
  }
  const missing = REQUIRED_INSPECTOR_TEMPLATE_PLACEHOLDERS.filter((name) => !used.has(name));
  if (missing.length) {
    return { ok: false, error: `缺少必需占位符：${missing.map((name) => `{{${name}}}`).join('、')}`, missing };
  }
  return { ok: true };
}

/**
 * 解析本次目标实际生效的检查员。
 *
 * - 去重保序；
 * - 忽略不存在 / 已停用的 id，并给出 warnings；
 * - 超过上限时截断并告警；
 * - 全部无效时回落到内置评审员。
 */
export function resolveInspectionMembers(
  requested: string[] | undefined,
  items: InspectorConfig[],
  maxMembers: number,
): { memberIds: string[]; warnings: string[] } {
  const warnings: string[] = [];
  const enabled = new Map(items.filter((item) => item.enabled).map((item) => [item.id, item]));
  const wanted = [...new Set((requested ?? []).map((id) => String(id).trim()).filter(Boolean))];
  const missing = wanted.filter((id) => !enabled.has(id));
  if (missing.length) warnings.push(`已忽略不可用的检查员：${missing.join('、')}`);

  let memberIds = wanted.filter((id) => enabled.has(id));
  if (memberIds.length > maxMembers) {
    warnings.push(`检查员超过上限 ${maxMembers} 人，已截断`);
    memberIds = memberIds.slice(0, maxMembers);
  }
  if (memberIds.length === 0) memberIds = [BUILTIN_INSPECTOR_ID];
  return { memberIds, warnings };
}

/** 结构性校验：检查组配置与检查员目录是否自洽。 */
export function validateInspectionConfig(
  config: InspectionConfig,
  items: InspectorConfig[],
): string | undefined {
  const known = new Set(items.map((item) => item.id));
  const unknownDefaults = config.defaultMemberIds.filter((id) => !known.has(id));
  if (unknownDefaults.length) return `默认检查员不存在：${unknownDefaults.join('、')}`;
  if (config.defaultMemberIds.length > config.maxMembers) return '默认检查员数量超过最大成员数';
  return undefined;
}

/** config/inspectors.json 持久化（与 goal.json 同级，支持热更新）。 */
export class InspectorConfigStore {
  private readonly log: Logger;

  constructor(
    private readonly filePath: string,
    logger: Logger = silentLogger,
  ) {
    this.log = logger.child({ component: 'inspectorConfig' });
  }

  load(): InspectorConfig[] {
    if (!existsSync(this.filePath)) return normalizeInspectors([...DEFAULT_INSPECTORS]);
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'));
      return parseInspectors(raw);
    } catch (error) {
      this.log.warn('inspector config read failed, using defaults', { error: (error as Error).message });
      return normalizeInspectors([...DEFAULT_INSPECTORS]);
    }
  }

  /** 严格校验后原子写入；校验失败抛错，调用方返回 400。 */
  save(items: InspectorConfig[]): InspectorConfig[] {
    const normalized = normalizeInspectors(items.map((item) => parseInspector(item)));
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, items: normalized }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.filePath);
    this.log.info('inspector config saved', { path: this.filePath, count: normalized.length });
    return normalized;
  }

  /** 首次启动生成默认目录；并保证内置评审员始终存在且启用。 */
  ensure(): void {
    const current = this.load();
    const builtin = current.find((item) => item.id === BUILTIN_INSPECTOR_ID);
    const healthy = builtin?.enabled === true && builtin?.builtin === true;
    if (existsSync(this.filePath) && healthy) return;
    try {
      this.save(current);
    } catch (error) {
      this.log.warn('inspector config ensure failed', { error: (error as Error).message });
    }
  }

  upsert(input: InspectorConfig, mode: 'create' | 'update'): InspectorConfig[] {
    const items = this.load();
    const index = items.findIndex((item) => item.id === input.id);
    if (mode === 'create' && index >= 0) throw new Error(`INSPECTOR_EXISTS:${input.id}`);
    if (mode === 'update' && index < 0) throw new Error(`INSPECTOR_NOT_FOUND:${input.id}`);
    const isBuiltin = input.id === BUILTIN_INSPECTOR_ID;
    const clean: InspectorConfig = { ...input, builtin: isBuiltin };
    if (isBuiltin) {
      // 内置项只允许改绑定/模型，名称、领域、要点保持默认。
      const base = items[index] ?? { ...DEFAULT_INSPECTORS[0] };
      const next: InspectorConfig = {
        ...base,
        id: BUILTIN_INSPECTOR_ID,
        profileId: clean.profileId,
        model: clean.model,
        // 内置评审员允许自定义模板；留空即沿用代码里的默认模板。
        template: clean.template ?? '',
        enabled: true,
        builtin: true,
      };
      if (index >= 0) items[index] = next;
      else items.push(next);
    } else if (index >= 0) {
      items[index] = clean;
    } else {
      items.push(clean);
    }
    return this.save(items);
  }

  remove(id: string): InspectorConfig[] {
    if (id === BUILTIN_INSPECTOR_ID) throw new Error('BUILTIN_INSPECTOR');
    const items = this.load().filter((item) => item.id !== id);
    return this.save(items);
  }
}
