import type { AgentPool } from '../pool/pool';
import { errorFields, silentLogger, type Logger } from '../logger';
import { runAgentOneShot } from './agentOneShot';
import { buildJudgePrompt, buildJudgeRepairPrompt, type JudgeSubgoalContext } from './goalPrompts';
import {
  GOAL_DIMENSIONS,
  GOAL_DIMENSION_WEIGHTS,
  type GoalDimension,
  type GoalEvidenceStatus,
  type GoalJudgeConfig,
  type GoalStrictness,
  type GoalToolEvidence,
  type GoalVerdict,
} from './goalTypes';

export interface JudgeEvaluateInput {
  goalId: string;
  round: number;
  goal: string;
  supplement: string;
  result: string;
  evidence: GoalToolEvidence[];
  /** 本轮工具证据采集状态，决定缺证据是否扣分。 */
  evidenceStatus?: GoalEvidenceStatus;
  executor?: string;
  lastVerdict?: GoalVerdict;
  strictness: GoalStrictness;
  threshold: number;
  config: GoalJudgeConfig;
  subgoal?: JudgeSubgoalContext;
}

export interface JudgeEvaluateResult {
  verdict: GoalVerdict;
  raw: string;
  attempts: number;
}

/** 供 GoalManager 注入测试替身的最小接口。 */
export interface GoalJudgeLike {
  evaluate(input: JudgeEvaluateInput): Promise<JudgeEvaluateResult>;
}

interface JudgeRawResult {
  dimensions?: Partial<Record<GoalDimension, unknown>>;
  verdict?: unknown;
  summary?: unknown;
  reasons?: unknown;
  missing?: unknown;
  nextActions?: unknown;
  evidenceCheck?: unknown;
}

export const JUDGE_SYSTEM_HINT = [
  '[系统] 你是独立验收评审专家，只输出 JSON；不要调用工具、不要修改任何文件。',
].join('\n');

/**
 * 内置决策 Agent（评审者）。
 *
 * - 使用独立 profile 与独立短会话，不复用 worker 会话；
 * - 只负责打分与原因，是否通过由 GoalManager 用服务端阈值裁决；
 * - JSON 解析失败时先做一次修复重试，再做一次完整重试。
 */
export class GoalJudge implements GoalJudgeLike {
  private readonly log: Logger;

  constructor(
    private readonly options: {
      pool: AgentPool;
      logger?: Logger;
      now?: () => number;
    },
  ) {
    this.log = (options.logger ?? silentLogger).child({ component: 'goalJudge' });
  }

  async evaluate(input: JudgeEvaluateInput): Promise<JudgeEvaluateResult> {
    const prompt = buildJudgePrompt({
      goal: input.goal,
      supplement: input.supplement,
      result: input.result,
      evidence: input.evidence,
      evidenceStatus: input.evidenceStatus,
      executor: input.executor,
      lastVerdict: input.lastVerdict,
      strictness: input.strictness,
      subgoal: input.subgoal,
      template: input.config.template,
    });

    let lastError: Error | undefined;
    let lastRaw = '';
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        lastRaw = await this.runJudge(input, prompt);
        const parsed = parseJudgeOutput(lastRaw);
        if (parsed) {
          return {
            verdict: toVerdict(parsed, input.threshold),
            raw: lastRaw,
            attempts: attempt,
          };
        }
        // 解析失败：先在同一轮内做一次"修复 JSON"重试。
        const repairedRaw = await this.runJudge(input, buildJudgeRepairPrompt(lastRaw));
        lastRaw = repairedRaw;
        const repaired = parseJudgeOutput(repairedRaw);
        if (repaired) {
          return {
            verdict: toVerdict(repaired, input.threshold),
            raw: repairedRaw,
            attempts: attempt,
          };
        }
        lastError = new Error('JUDGE_INVALID_JSON');
      } catch (error) {
        lastError = error as Error;
        this.log.warn('judge attempt failed', {
          ...errorFields(error),
          goalId: input.goalId,
          round: input.round,
          attempt,
        });
      }
    }
    throw lastError ?? new Error('JUDGE_FAILED');
  }

  private async runJudge(input: JudgeEvaluateInput, prompt: string): Promise<string> {
    return runAgentOneShot({
      pool: this.options.pool,
      profileId: input.config.profileId,
      model: input.config.model,
      timeoutMs: input.config.timeoutMs,
      systemHint: JUDGE_SYSTEM_HINT,
      prompt,
      sessionTitle: `goal-judge-${input.goalId}-r${input.round}`,
      errorPrefix: 'JUDGE',
      logger: this.log,
    });
  }
}

/** 从任意文本中提取评审 JSON。 */
export function parseJudgeOutput(text: string): JudgeRawResult | null {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as JudgeRawResult;
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.dimensions || typeof parsed.dimensions !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 服务端聚合：维度分加权成 0-100 总分。 */
export function aggregateScore(dimensions: Record<GoalDimension, number>): number {
  const total = GOAL_DIMENSIONS.reduce(
    (sum, dimension) => sum + clampScore(dimensions[dimension]) * GOAL_DIMENSION_WEIGHTS[dimension],
    0,
  );
  return Math.max(0, Math.min(100, Math.round(total)));
}

export function normalizeDimensions(input: Partial<Record<GoalDimension, unknown>> | undefined): Record<GoalDimension, number> {
  const dimensions = {} as Record<GoalDimension, number>;
  for (const dimension of GOAL_DIMENSIONS) {
    dimensions[dimension] = clampScore(input?.[dimension]);
  }
  return dimensions;
}

/** 把 judge 原始输出转换成服务端裁决结果。 */
export function toVerdict(input: JudgeRawResult, threshold: number): GoalVerdict {
  const dimensions = normalizeDimensions(input.dimensions);
  const score = aggregateScore(dimensions);
  return {
    score,
    passed: score >= threshold,
    dimensions,
    verdict: input.verdict === 'pass' || input.verdict === 'fail' ? input.verdict : undefined,
    summary: typeof input.summary === 'string' ? input.summary.slice(0, 600) : '',
    reasons: toStringList(input.reasons, 5),
    missing: toStringList(input.missing, 8),
    nextActions: toStringList(input.nextActions, 8),
    evidenceCheck: toEvidenceChecks(input.evidenceCheck),
  };
}

export function judgeFailureVerdict(reason: string): GoalVerdict {
  return {
    score: 0,
    passed: false,
    dimensions: normalizeDimensions(undefined),
    summary: `评审异常：${reason}`,
    reasons: [],
    missing: [],
    nextActions: [],
    judgeError: true,
  };
}

function toStringList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => (item as string).trim().slice(0, 500))
    .slice(0, limit);
}

function toEvidenceChecks(value: unknown): Array<{ claim: string; verified: boolean }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const record = item as Record<string, unknown>;
      return {
        claim: typeof record.claim === 'string' ? record.claim.slice(0, 400) : '',
        verified: record.verified === true,
      };
    })
    .filter((item) => item.claim);
  return items.length ? items.slice(0, 20) : undefined;
}

function clampScore(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(100, Math.max(0, Math.round(numeric)));
}

