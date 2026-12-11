import { randomUUID } from 'node:crypto';
import { errorFields, silentLogger, type Logger } from '../logger';
import type { AgentPool } from '../pool/pool';
import { runAgentOneShot } from './agentOneShot';
import {
  buildInspectorPrompt,
  buildInspectorRepairPrompt,
  buildLeadPrompt,
  parseInspectorOutput,
  type LeadMemberResult,
} from './inspectionPrompts';
import { buildJudgeRepairPrompt } from './goalPrompts';
import { JUDGE_SYSTEM_HINT, parseJudgeOutput, toVerdict } from './goalJudge';
import type { JudgeSubgoalContext } from './goalPrompts';
import type {
  CheckFindings,
  GoalCheckRecord,
  GoalEvidenceStatus,
  GoalToolEvidence,
  GoalVerdict,
  InspectorConfig,
  InspectionConfig,
} from './goalTypes';

/** 检查员/负责人统一要求：只输出 JSON。 */
const CHECK_SYSTEM_HINT = '[系统] 你是检查组成员，只输出 JSON；不要调用工具、不要修改任何文件。';

/**
 * 检查组执行器：并行跑各检查员 → 收集 findings → 由负责人汇总裁决。
 *
 * 设计约束：
 * - 检查员失败不阻塞其他人（`onMemberError=skip`），全部失败时返回 `verdict=null` 交由上层回退单评审；
 * - 总时长受 `totalTimeoutMs` 约束，剩余预算不足时后续成员直接标记超时；
 * - 所有结果通过 `onCheck` 增量回传，便于上层落库与前端展示。
 */

const MIN_TIMEOUT_MS = 5_000;
/** 负责人检查记录的固定 id（前端按它展示「检查负责人」）。 */
export const LEAD_CHECK_ID = 'lead';

export interface InspectionInput {
  goalId: string;
  round: number;
  goal: string;
  supplement: string;
  result: string;
  evidence: GoalToolEvidence[];
  evidenceStatus?: GoalEvidenceStatus;
  /** 本次实际生效的检查员（已按 maxMembers 截断）。 */
  members: InspectorConfig[];
  settings: InspectionConfig;
  threshold: number;
  subgoal?: JudgeSubgoalContext;
  lastVerdict?: GoalVerdict;
  signal?: AbortSignal;
  /** 每完成一个检查员/负责人即回调，便于增量落库。 */
  onCheck?: (record: GoalCheckRecord) => void;
}

export interface InspectionResult {
  /** 负责人裁决；null 表示检查组整体不可用，调用方应回退单评审。 */
  verdict: GoalVerdict | null;
  raw: string;
  attempts: number;
  checks: GoalCheckRecord[];
  degraded: boolean;
  error?: string;
}

export class InspectionRunner {
  private readonly log: Logger;
  private readonly now: () => number;

  constructor(
    private readonly options: {
      pool: AgentPool;
      logger?: Logger;
      now?: () => number;
    },
  ) {
    this.log = (options.logger ?? silentLogger).child({ component: 'inspection' });
    this.now = options.now ?? (() => Date.now());
  }

  async inspect(input: InspectionInput): Promise<InspectionResult> {
    const { settings } = input;
    const startedAt = this.now();
    const deadline = startedAt + settings.totalTimeoutMs;
    const checks: GoalCheckRecord[] = [];
    const memberResults: LeadMemberResult[] = [];

    const emitCheck = (record: GoalCheckRecord): void => {
      checks.push(record);
      // 审计落库失败不能影响本轮检查结论。
      try {
        input.onCheck?.(record);
      } catch (error) {
        this.log.warn('inspection check persist failed', {
          goalId: input.goalId,
          round: input.round,
          inspectorId: record.inspectorId,
          ...errorFields(error),
        });
      }
    };

    const members = input.members.slice(0, settings.maxMembers);
    const limit = Math.max(1, Math.min(settings.maxParallel, members.length || 1));

    await runWithConcurrency(members, limit, async (inspector) => {
      const remaining = deadline - this.now();
      const check = this.newCheck(input, inspector.id, 'member');
      if (remaining < MIN_TIMEOUT_MS) {
        emitCheck({ ...check, status: 'error', error: 'TOTAL_TIMEOUT', finishedAt: this.now() });
        memberResults.push({ inspector, status: 'error', findings: emptyFindings(), error: 'TOTAL_TIMEOUT' });
        return;
      }
      const timeoutMs = Math.min(settings.memberTimeoutMs, remaining);
      try {
        const text = await runAgentOneShot({
          pool: this.options.pool,
          profileId: inspector.profileId,
          model: inspector.model,
          timeoutMs,
          systemHint: CHECK_SYSTEM_HINT,
          prompt: buildInspectorPrompt({
            inspector,
            goal: input.goal,
            supplement: input.supplement,
            result: input.result,
            evidence: input.evidence,
            evidenceStatus: input.evidenceStatus,
            includeEvidence: settings.includeEvidence,
            subgoal: input.subgoal,
          }),
          sessionTitle: `goal-check-${input.goalId}-r${input.round}-${inspector.id}`,
          errorPrefix: 'CHECK',
          signal: input.signal,
          logger: this.log,
        });
        let findings = parseInspectorOutput(text);
        if (!findings) {
          // 单次修复：模型偶尔会用额外文字包裹或漏字段。
          const repaired = await runAgentOneShot({
            pool: this.options.pool,
            profileId: inspector.profileId,
            model: inspector.model,
            timeoutMs: Math.min(timeoutMs, Math.max(MIN_TIMEOUT_MS, deadline - this.now())),
            systemHint: CHECK_SYSTEM_HINT,
            prompt: buildInspectorRepairPrompt(text),
            sessionTitle: `goal-check-${input.goalId}-r${input.round}-${inspector.id}-repair`,
            errorPrefix: 'CHECK',
            signal: input.signal,
            logger: this.log,
          }).catch(() => '');
          findings = parseInspectorOutput(repaired);
        }
        if (!findings) throw new Error('CHECK_INVALID_OUTPUT');
        memberResults.push({ inspector, status: 'ok', findings });
        emitCheck({
          ...check,
          status: 'ok',
          summary: findings.summary,
          findings,
          finishedAt: this.now(),
        });
      } catch (error) {
        const message = (error as Error).message || 'check failed';
        this.log.warn('inspection member failed', {
          goalId: input.goalId,
          round: input.round,
          inspectorId: inspector.id,
          ...errorFields(error),
        });
        memberResults.push({ inspector, status: 'error', findings: emptyFindings(), error: message });
        emitCheck({ ...check, status: 'error', error: message, finishedAt: this.now() });
      }
    });

    const okMembers = memberResults.filter((item) => item.status === 'ok');
    const failedMembers = memberResults.length - okMembers.length;
    const allFailed = memberResults.length > 0 && okMembers.length === 0;

    if (failedMembers > 0 && settings.onMemberError === 'fail') {
      return {
        verdict: null,
        raw: '',
        attempts: 0,
        checks,
        degraded: false,
        error: 'INSPECTION_MEMBER_FAILED',
      };
    }
    if (allFailed || memberResults.length === 0) {
      return { verdict: null, raw: '', attempts: 0, checks, degraded: true, error: 'INSPECTION_ALL_FAILED' };
    }

    const leadCheck = this.newCheck(input, LEAD_CHECK_ID, 'lead');
    const leadRemaining = deadline - this.now();
    if (leadRemaining < MIN_TIMEOUT_MS) {
      emitCheck({ ...leadCheck, status: 'error', error: 'TOTAL_TIMEOUT', finishedAt: this.now() });
      return { verdict: null, raw: '', attempts: 0, checks, degraded: true, error: 'INSPECTION_LEAD_TIMEOUT' };
    }

    const prompt = buildLeadPrompt({
      goal: input.goal,
      supplement: input.supplement,
      result: input.result,
      members: memberResults,
      subgoal: input.subgoal,
      lastVerdict: input.lastVerdict,
    });
    const leadTimeout = Math.min(settings.lead.timeoutMs, leadRemaining);

    try {
      let raw = await this.runLead(input, prompt, leadTimeout);
      let parsed = parseJudgeOutput(raw);
      if (!parsed) {
        const repaired = await this.runLead(input, buildJudgeRepairPrompt(raw), leadTimeout).catch(() => '');
        raw = repaired;
        parsed = parseJudgeOutput(repaired);
      }
      if (!parsed) throw new Error('INSPECTION_LEAD_INVALID');
      const verdict = toVerdict(parsed, input.threshold);
      emitCheck({
        ...leadCheck,
        status: 'ok',
        summary: verdict.summary,
        score: verdict.score,
        dimensions: verdict.dimensions,
        finishedAt: this.now(),
      });
      return { verdict, raw, attempts: 1, checks, degraded: false };
    } catch (error) {
      const message = (error as Error).message || 'lead failed';
      this.log.warn('inspection lead failed', {
        goalId: input.goalId,
        round: input.round,
        ...errorFields(error),
      });
      emitCheck({ ...leadCheck, status: 'error', error: message, finishedAt: this.now() });
      return { verdict: null, raw: '', attempts: 0, checks, degraded: true, error: message };
    }
  }

  private runLead(input: InspectionInput, prompt: string, timeoutMs: number): Promise<string> {
    return runAgentOneShot({
      pool: this.options.pool,
      profileId: input.settings.lead.profileId,
      model: input.settings.lead.model,
      timeoutMs,
      systemHint: JUDGE_SYSTEM_HINT,
      prompt,
      sessionTitle: `goal-lead-${input.goalId}-r${input.round}`,
      errorPrefix: 'INSPECTION_LEAD',
      signal: input.signal,
      logger: this.log,
    });
  }

  private newCheck(input: InspectionInput, inspectorId: string, role: 'member' | 'lead'): GoalCheckRecord {
    return {
      id: randomUUID(),
      goalId: input.goalId,
      round: input.round,
      subgoalId: input.subgoal?.id,
      subgoalSeq: input.subgoal?.seq,
      inspectorId,
      role,
      status: 'skipped',
      startedAt: this.now(),
    };
  }
}

function emptyFindings(): CheckFindings {
  return { summary: '', issues: [] };
}

/** 本地并发池：保证同一时刻最多 limit 个检查员在跑。 */
async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try {
        await worker(items[index]);
      } catch {
        // 单个任务异常不应中断其他并行任务；具体错误由 worker 内部记录。
      }
    }
  });
  await Promise.all(runners);
}
