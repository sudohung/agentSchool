import { silentLogger, type Logger } from '../logger';
import type { AgentPool } from '../pool/pool';
import { runAgentOneShot } from './agentOneShot';
import {
  buildJudgeTemplateGenerationPrompt,
  JUDGE_TEMPLATE_SYSTEM_HINT,
  validateJudgeTemplate,
} from './judgeTemplate';

/**
 * 用 agent 生成/改写评审模板。
 *
 * 只生成不落盘：由调用方（后台页面）先展示、再由用户点「保存」显式提交，
 * 避免一次模型输出直接改变线上评审口径。
 */
export interface GenerateJudgeTemplateInput {
  pool: AgentPool;
  profileId: string;
  model?: string;
  timeoutMs: number;
  /** 用户对生成方向的补充说明。 */
  hint?: string;
  /** 当前模板（空串表示内置模板）。 */
  current?: string;
  /** 严格程度口径描述，帮助 agent 对齐评分标准。 */
  strictness?: string;
  logger?: Logger;
}

export interface GenerateJudgeTemplateResult {
  template: string;
  warnings: string[];
}

export async function generateJudgeTemplate(
  input: GenerateJudgeTemplateInput,
): Promise<GenerateJudgeTemplateResult> {
  const log = input.logger ?? silentLogger;
  const raw = await runAgentOneShot({
    pool: input.pool,
    profileId: input.profileId,
    model: input.model,
    timeoutMs: input.timeoutMs,
    systemHint: JUDGE_TEMPLATE_SYSTEM_HINT,
    prompt: buildJudgeTemplateGenerationPrompt({
      hint: input.hint,
      current: input.current,
      strictness: input.strictness,
    }),
    sessionTitle: 'goal-judge-template',
    errorPrefix: 'TEMPLATE',
    logger: log,
  });

  const template = stripCodeFence(raw);
  const validation = validateJudgeTemplate(template);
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
