import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BUILTIN_INSPECTOR_ID,
  DEFAULT_INSPECTORS,
  InspectorConfigStore,
  normalizeInspectors,
  parseInspector,
  resolveInspectionMembers,
  validateInspectionConfig,
  validateInspectorTemplate,
} from '../src/goal/inspectorConfig';
import { DEFAULT_GOAL_CONFIG } from '../src/goal/goalConfig';
import type { InspectorConfig } from '../src/goal/goalTypes';

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function custom(overrides: Partial<InspectorConfig> = {}): InspectorConfig {
  return {
    id: 'ins_security',
    name: '安全审查员',
    domain: '安全与权限',
    description: '关注密钥与越权',
    prompt: '重点检查：是否硬编码密钥；鉴权与越权路径；敏感信息是否落日志。',
    profileId: 'worker',
    model: '',
    enabled: true,
    builtin: false,
    order: 10,
    ...overrides,
  };
}

function storePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'x-inspectors-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'inspectors.json');
}

describe('inspector config', () => {
  it('内置评审员始终存在且不可停用', () => {
    const normalized = normalizeInspectors([custom({ id: BUILTIN_INSPECTOR_ID, enabled: false, builtin: false })] as InspectorConfig[]);
    const builtin = normalized.find((item) => item.id === BUILTIN_INSPECTOR_ID);
    expect(builtin?.enabled).toBe(true);
    expect(builtin?.builtin).toBe(true);
    expect(normalized).toHaveLength(1);
  });

  it('自定义项不会被误标为内置', () => {
    const normalized = normalizeInspectors([custom({ builtin: true })]);
    expect(normalized.find((item) => item.id === 'ins_security')?.builtin).toBe(false);
  });

  it('解析检查员时校验字段范围', () => {
    expect(() => parseInspector(custom({ id: 'BadId' }))).toThrow();
    expect(() => parseInspector(custom({ prompt: '太短' }))).toThrow();
    expect(parseInspector(custom()).id).toBe('ins_security');
  });

  it('解析成员：忽略不可用 id、超过上限截断、全空回落内置', () => {
    const items = normalizeInspectors([custom(), custom({ id: 'ins_perf', name: '性能', order: 20 })]);
    const resolved = resolveInspectionMembers(['ins_perf', 'missing', 'ins_perf'], items, 5);
    expect(resolved.memberIds).toEqual(['ins_perf']);
    expect(resolved.warnings.join()).toContain('missing');

    const capped = resolveInspectionMembers(['ins_perf', 'ins_security'], items, 1);
    expect(capped.memberIds).toEqual(['ins_perf']);
    expect(capped.warnings.join()).toContain('上限');

    expect(resolveInspectionMembers([], items, 5).memberIds).toEqual([BUILTIN_INSPECTOR_ID]);
  });

  it('校验默认检查员是否存在于目录', () => {
    const items = normalizeInspectors([custom()]);
    expect(validateInspectionConfig({ ...DEFAULT_GOAL_CONFIG.inspection, defaultMemberIds: ['missing'] }, items)).toContain('不存在');
    expect(validateInspectionConfig({ ...DEFAULT_GOAL_CONFIG.inspection, defaultMemberIds: [BUILTIN_INSPECTOR_ID] }, items)).toBeUndefined();
  });

  it('store 往返：创建/更新/删除与内置保护', () => {
    const path = storePath();
    const store = new InspectorConfigStore(path);
    store.ensure();
    expect(store.load().map((item) => item.id)).toEqual([BUILTIN_INSPECTOR_ID]);

    let items = store.upsert(custom(), 'create');
    expect(items.map((item) => item.id).sort()).toEqual([BUILTIN_INSPECTOR_ID, 'ins_security'].sort());

    items = store.upsert(custom({ name: '安全审查（改）' }), 'update');
    expect(items.find((item) => item.id === 'ins_security')?.name).toBe('安全审查（改）');

    expect(() => store.upsert(custom(), 'create')).toThrow(/INSPECTOR_EXISTS/);
    expect(() => store.upsert(custom({ id: 'ins_nope' }), 'update')).toThrow(/INSPECTOR_NOT_FOUND/);
    expect(() => store.remove(BUILTIN_INSPECTOR_ID)).toThrow(/BUILTIN_INSPECTOR/);

    items = store.remove('ins_security');
    expect(items.map((item) => item.id)).toEqual([BUILTIN_INSPECTOR_ID]);
  });

  it('检查员模板校验：空=默认、字段齐全才放行', () => {
    expect(validateInspectorTemplate('').ok).toBe(true);
    expect(validateInspectorTemplate('太短').ok).toBe(false);
    const ok = validateInspectorTemplate(
      '[检查角色]\n你是检查员，只做检核，不修改任何文件，也不调用任何工具，不执行任何命令。\n逐项对照目标与验收标准，指出阻塞项与可执行建议，不要吹毛求疵。\n\n[目标]\n{{goal}}\n\n[产物]\n{{result}}\n\n[输出]\n{{outputFormat}}',
    );
    expect(ok.ok).toBe(true);
    const missing = validateInspectorTemplate(
      '[检查角色]\n你是检查员，只做检核，不修改任何文件，也不调用任何工具，不执行任何命令。\n逐项对照目标与验收标准，指出阻塞项与可执行建议，不要吹毛求疵。\n\n[目标]\n{{goal}}\n\n[产物]\n{{result}}',
    );
    expect(missing.ok).toBe(false);
    expect(missing.missing).toContain('outputFormat');
    const unknown = validateInspectorTemplate(
      '[检查角色]\n你是检查员，只做检核，不修改任何文件，也不调用任何工具，不执行任何命令；逐项对照目标。\n{{goal}} {{result}} {{outputFormat}} {{badThing}}',
    );
    expect(unknown.ok).toBe(false);
    expect(unknown.unknown).toEqual(['badThing']);
  });

  it('内置评审员可以保存自定义模板，清空后回到默认', () => {
    const path = storePath();
    const store = new InspectorConfigStore(path);
    store.ensure();
    const base = DEFAULT_INSPECTORS[0];
    const template = '[检查角色]\n{{name}}\n[目标]\n{{goal}}\n[产物]\n{{result}}\n[输出]\n{{outputFormat}}';
    let items = store.upsert({ ...base, profileId: 'worker', model: '', template }, 'update');
    expect(items.find((item) => item.id === BUILTIN_INSPECTOR_ID)?.template).toBe(template);
    items = store.upsert({ ...base, profileId: 'worker', model: '', template: '' }, 'update');
    expect(items.find((item) => item.id === BUILTIN_INSPECTOR_ID)?.template).toBe('');
  });

  it('内置项更新只改绑定与模型', () => {
    const path = storePath();
    const store = new InspectorConfigStore(path);
    store.ensure();
    const base = DEFAULT_INSPECTORS[0];
    const items = store.upsert({ ...base, name: '被改的名字', prompt: '随便写点什么内容用于测试长度限制的情况', profileId: 'worker', model: 'm1' }, 'update');
    const builtin = items.find((item) => item.id === BUILTIN_INSPECTOR_ID)!;
    expect(builtin.name).toBe(base.name);
    expect(builtin.profileId).toBe('worker');
    expect(builtin.model).toBe('m1');
  });
});
