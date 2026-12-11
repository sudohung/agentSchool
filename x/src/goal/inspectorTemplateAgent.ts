import { silentLogger, type Logger } from '../logger';
import type { AgentPool } from '../pool/pool';
import { runAgentOneShot } from './agentOneShot';
import {
  INSPECTOR_TEMPLATE_PLACEHOLDERS,
  REQUIRED_INSPECTOR_TEMPLATE_PLACEHOLDERS,
  validateInspectorTemplate,
} from './inspectorConfig';
import { DEFAULT_INSPECTOR_TEMPLATE } from './inspectionPrompts';

/**
 * 用 agent 为单个检查员生成评审模板草稿。
 *
 * 只生成不落盘：管理端拿到后填入编辑框，由用户确认再保存。
 */

const INSPECTOR_TEMPLATE_SYSTEM_HINT =
  '[系统] 你是评审提示词工程师，只输出模板文本，不要解释、不要用 Markdown 代码块包裹。';

export interface GenerateInspectorTemplateInput {
  pool: AgentPool;
  profileId: string;
  model?: string;
  timeoutMs: number;
  inspector: {
    name: string;
    domain: string;
    prompt: string;
  };
  hint?: string;
  current?: string;
  logger?: Logger;
}

export interface GenerateInspectorTemplateResult {
  template: string;
  warnings: string[];
}

export function buildInspectorTemplateGenerationPrompt(
  input: Pick<GenerateInspectorTemplateInput, 'inspector' | 'hint' | 'current'>,
): string {
  const current = (input.current ?? '').trim() || DEFAULT_INSPECTOR_TEMPLATE;
  return [
    '[任务]',
    `请为检查员「${input.inspector.name}」（领域：${input.inspector.domain}）生成一份评审模板。`,
    '模板会作为该检查员检核产物时的完整提示词骨架，必须只输出模板全文。',
    '',
    '[该检查员关注点]',
    input.inspector.prompt,
    '',
    '[硬性要求]',
    `1. 只能使用以下占位符：${INSPECTOR_TEMPLATE_PLACEHOLDERS.map((name) => `{{${name}}}`).join('、')}；`,
    `2. 必须包含：${REQUIRED_INSPECTOR_TEMPLATE_PLACEHOLDERS.map((name) => `{{${name}}}`).join('、')}；`,
    '3. 用 {{focus}} 注入上面的关注点，不要把它写死成固定文字；',
    '4. 必须保留「只输出 JSON」的输出格式约束，且 JSON 字段（summary/issues/positives）含义不变；',
    '5. 不要引入新的占位符、不要写死具体项目或业务名词；',
    '6. 不要输出 Markdown 代码块包裹，不要输出任何解释文字。',
    '',
    '[改写方向]',
    input.hint?.trim() || '在保持结构的前提下，让检核项更可执行、更聚焦该检查员的领域，减少空泛表述。',
    '',
    '[参考模板]',
    current,
  ].join('\n');
}

export async function generateInspectorTemplate(
  input: GenerateInspectorTemplateInput,
): Promise<GenerateInspectorTemplateResult> {
  const log = input.logger ?? silentLogger;
  const raw = await runAgentOneShot({
    pool: input.pool,
    profileId: input.profileId,
    model: input.model,
    timeoutMs: input.timeoutMs,
    systemHint: INSPECTOR_TEMPLATE_SYSTEM_HINT,
    prompt: buildInspectorTemplateGenerationPrompt({
      inspector: input.inspector,
      hint: input.hint,
      current: input.current,
    }),
    sessionTitle: `inspector-template-${input.inspector.name || 'draft'}`,
    errorPrefix: 'INSPECTOR_TEMPLATE',
    logger: log,
  });

  const template = stripCodeFence(raw);
  const validation = validateInspectorTemplate(template);
  if (!validation.ok) {
    throw new Error(`TEMPLATE_INVALID: ${validation.error}`);
  }
  return { template, warnings: [] };
}

/** 模型偶尔仍会用代码块包裹，这里统一剥掉。 */
function stripCodeFence(text: string): string {
  const match = text.match(/```(?:text|markdown|md)?\s*([\s\S]*?)```/i);
  return (match ? match[1] : text).trim();
}

/** 检核要点（focus）生成：agent 产出纯文本要点，不落盘。 */
export interface GenerateInspectorFocusInput {
  pool: AgentPool;
  profileId: string;
  model?: string;
  timeoutMs: number;
  inspector: {
    name: string;
    domain: string;
    description?: string;
  };
  hint?: string;
  current?: string;
  logger?: Logger;
}

const INSPECTOR_FOCUS_SYSTEM_HINT =
  '[系统] 你是检查员设计助手，只输出检核要点正文，不要解释、不要用 Markdown 代码块包裹。';

export function buildInspectorFocusGenerationPrompt(
  input: Pick<GenerateInspectorFocusInput, 'inspector' | 'hint' | 'current'>,
): string {
  return [
    '[任务]',
    `为检查员「${input.inspector.name}」（领域：${input.inspector.domain}）生成检核要点。`,
    '检核要点会被注入检查员的提示词，用来说明这个检查员具体该看什么、判什么。',
    '',
    '[硬性要求]',
    '1. 输出纯文本，3–6 条，每条一句话，可用「；」或换行分隔；不要 JSON、不要标题、不要编号列表以外的修饰；',
    '2. 只写对「目标达成/质量」有实质影响的检查项，不要吹毛求疵，也不要写通用套话；',
    '3. 每条都要可执行、可验证：写清「看什么、判什么」；',
    '4. 不要写死具体项目名、业务名词或工具名，保持跨项目可复用；',
    '5. 总长度控制在 40–300 字。',
    '',
    '[检查员描述]',
    input.inspector.description?.trim() || '(无)',
    '',
    '[生成意图]',
    input.hint?.trim() || '围绕该领域最常见的风险点，给出最值得检查的几项。',
    '',
    '[当前要点]',
    input.current?.trim() || '(无)',
  ].join('\n');
}

export async function generateInspectorFocus(
  input: GenerateInspectorFocusInput,
): Promise<{ focus: string; warnings: string[] }> {
  const log = input.logger ?? silentLogger;
  const raw = await runAgentOneShot({
    pool: input.pool,
    profileId: input.profileId,
    model: input.model,
    timeoutMs: input.timeoutMs,
    systemHint: INSPECTOR_FOCUS_SYSTEM_HINT,
    prompt: buildInspectorFocusGenerationPrompt({
      inspector: input.inspector,
      hint: input.hint,
      current: input.current,
    }),
    sessionTitle: `inspector-focus-${input.inspector.name || 'draft'}`,
    errorPrefix: 'INSPECTOR_FOCUS',
    logger: log,
  });

  const focus = normalizeFocus(raw);
  const length = focus.length;
  if (length < 20 || length > 2000) {
    throw new Error(`FOCUS_INVALID: 检核要点长度需在 20–2000 字之间（当前 ${length}）`);
  }
  return { focus, warnings: [] };
}

/** 去掉代码块/引号/前缀标签，压平多余空行。 */
function normalizeFocus(text: string): string {
  let value = text.trim();
  const fenced = value.match(/```(?:text|markdown|md)?\s*([\s\S]*?)```/i);
  if (fenced) value = fenced[1].trim();
  value = value.replace(/^\s*检核要点\s*[:：]\s*/u, '');
  value = value.replace(/^["'「『]+|["'」』]+$/g, '').trim();
  return value.replace(/\n{3,}/g, '\n\n');
}
