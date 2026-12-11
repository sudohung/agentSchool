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
