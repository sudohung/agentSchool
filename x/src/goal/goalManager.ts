import { randomUUID } from 'node:crypto';
import { errorFields, silentLogger, type Logger } from '../logger';
import type { AgentPool } from '../pool/pool';
import type { RouteDecision } from '../decision/router';
import { localTarget, peerTarget } from '../decision/target';
import type { SessionEvent, SessionManager } from '../session/sessionManager';
import type { Store } from '../store/dao';
import type { GoalDao } from '../store/goalDao';
import { GoalConfigStore, normalizeStrictness, resolveThreshold, strictnessLabel } from './goalConfig';
import { GoalJudge, judgeFailureVerdict, type GoalJudgeLike } from './goalJudge';
import { GoalPlanner, type GoalPlannerLike } from './goalPlanner';
import { reconcileToolEvidence } from './evidenceReconcile';
import { BUILTIN_INSPECTOR_ID, InspectorConfigStore, resolveInspectionMembers } from './inspectorConfig';
import { InspectionRunner } from './inspectionRunner';
import { summarizeChecks } from './inspectionPrompts';
import type { JudgeEvaluateInput, JudgeEvaluateResult } from './goalJudge';
import {
  buildWorkerPrompt,
  goalFinalMessage,
  goalStartedMessage,
  roundVerdictMessage,
} from './goalPrompts';
import {
  isTerminalGoalStatus,
  type GoalConfig,
  type GoalDetailView,
  type GoalEvent,
  type GoalEventName,
  type GoalCheckRecord,
  type GoalEvidenceStatus,
  type GoalListFilter,
  type GoalRecord,
  type GoalStartInput,
  type GoalStatus,
  type GoalSubgoalQuestion,
  type GoalSubgoalRecord,
  type GoalSubgoalView,
  type SubgoalStatus,
  type GoalStrictness,
  type GoalSystemMessage,
  type GoalToolEvidence,
  type GoalVerdict,
  type GoalView,
  type InspectorConfig,
} from './goalTypes';

const MAX_GOAL_CHARS = 4000;
const MAX_SUPPLEMENT_CHARS = 4000;
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_EVIDENCE_EVENTS = 50;

interface GoalRun {
  goalId: string;
  cancelled: boolean;
  stopReason?: string;
  /** 检查组并行调用使用的中止信号。 */
  abort?: AbortController;
}

export interface GoalManagerOptions {
  nodeId: string;
  sessions: SessionManager;
  pool: AgentPool;
  store: Store;
  configStore: GoalConfigStore;
  logger?: Logger;
  judge?: GoalJudgeLike;
  planner?: GoalPlannerLike;
  now?: () => number;
  duplicateWindowMs?: number;
  /** 工具证据对账（默认开启）：用 opencode 本地库补齐流事件漏采的调用记录。 */
  evidenceReconcile?: { enabled: boolean; dbPath?: string };
  /** 检查员目录；缺省时检查组功能不可用（回退单评审）。 */
  inspectorStore?: InspectorConfigStore;
  /** 检查组执行器（可注入测试替身）。 */
  inspectionRunner?: InspectionRunnerLike;
}

/** 检查组执行器的最小接口，便于测试注入。 */
export interface InspectionRunnerLike {
  inspect(input: Parameters<InspectionRunner['inspect']>[0]): ReturnType<InspectionRunner['inspect']>;
}

/**
 * 目标循环编排器。
 *
 * 每一轮复用 SessionManager 的普通 turn：
 *   sendMessage → 等待本轮完成 → 采集工具证据 → judge 评分 → 未通过回灌原因。
 * 是否通过由本类按 config.threshold 裁决，judge 的 verdict 仅用于审计。
 */
export class GoalManager {
  private readonly log: Logger;
  private readonly sessions: SessionManager;
  private readonly pool: AgentPool;
  private readonly store: Store;
  private readonly dao: GoalDao;
  private readonly configStore: GoalConfigStore;
  private readonly judge: GoalJudgeLike;
  private readonly planner: GoalPlannerLike;
  private readonly now: () => number;
  private readonly duplicateWindowMs: number;
  private readonly evidenceReconcile: { enabled: boolean; dbPath?: string };
  private readonly inspectorStore?: InspectorConfigStore;
  private readonly inspectionRunner?: InspectionRunnerLike;
  private readonly listeners = new Set<(event: GoalEvent) => void>();
  private readonly runs = new Map<string, GoalRun>();
  private readonly runPromises = new Map<string, Promise<void>>();
  private readonly unsubscribeSessions: () => void;
  private stopped = false;

  constructor(options: GoalManagerOptions) {
    this.sessions = options.sessions;
    this.pool = options.pool;
    this.store = options.store;
    this.dao = options.store.goals;
    this.configStore = options.configStore;
    this.now = options.now ?? (() => Date.now());
    this.duplicateWindowMs = options.duplicateWindowMs ?? DUPLICATE_WINDOW_MS;
    this.evidenceReconcile = options.evidenceReconcile ?? { enabled: true };
    this.inspectorStore = options.inspectorStore;
    this.log = (options.logger ?? silentLogger).child({ component: 'goal', nodeId: options.nodeId });
    this.inspectionRunner = options.inspectionRunner
      ?? (options.inspectorStore
        ? new InspectionRunner({ pool: options.pool, logger: this.log, now: this.now })
        : undefined);
    this.judge = options.judge ?? new GoalJudge({ pool: options.pool, logger: this.log, now: this.now });
    this.planner = options.planner ?? new GoalPlanner({ pool: options.pool, logger: this.log });
    // 会话被删除时，终止其活跃目标（DB 行由 Store.deleteSession 级联删除）。
    this.unsubscribeSessions = this.sessions.subscribe((event) => {
      if (event.type === 'session' && (event.data as { deleted?: boolean } | undefined)?.deleted && event.sessionId) {
        void this.cancelBySession(event.sessionId, 'session deleted').catch((error) => {
          this.log.warn('cancel goal after session delete failed', errorFields(error));
        });
      }
    });
  }

  subscribe(listener: (event: GoalEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 启动时把上次进程遗留的活跃目标标记为 interrupted，并写入系统消息。 */
  recoverOnBoot(): void {
    const interrupted = this.dao.markActiveInterrupted(this.now());
    for (const goal of interrupted) {
      this.appendSystemMessage(goal, `⚠️ X 节点重启，目标已中断（${goal.id}）。可稍后继续或重新发起。`);
      this.log.info('goal interrupted by restart', { goalId: goal.id, sessionId: goal.sessionId });
    }
  }

  async start(input: GoalStartInput): Promise<GoalView> {
    if (this.stopped) throw new Error('GOAL_STOPPED');
    const config = this.configStore.load();
    if (!config.enabled) throw new Error('GOAL_DISABLED');

    const goalText = String(input.goal ?? '').trim();
    if (!goalText) throw new Error('GOAL_EMPTY');
    if (goalText.length > MAX_GOAL_CHARS) throw new Error(`GOAL_TOO_LONG: 目标不能超过 ${MAX_GOAL_CHARS} 字`);
    const sessionId = String(input.sessionId ?? '').trim();
    if (!sessionId) throw new Error('GOAL_SESSION_REQUIRED');

    const session = this.sessions.getSession(sessionId);
    if (!session) throw new Error('GOAL_SESSION_NOT_FOUND');
    if (session.channel === 'peer') throw new Error('GOAL_CHANNEL_UNSUPPORTED');
    if (['running', 'queued', 'waiting', 'cancelling'].includes(session.status)) {
      throw new Error('GOAL_SESSION_BUSY');
    }
    if (!this.pool.hasProfile(config.judge.profileId)) {
      throw new Error(`GOAL_JUDGE_UNAVAILABLE:${config.judge.profileId}`);
    }

    const active = this.dao.getActiveBySession(sessionId);
    if (active) throw new Error(`GOAL_ACTIVE:${active.id}`);

    const duplicate = this.dao.findRecentDuplicate(sessionId, goalText, this.now() - this.duplicateWindowMs);
    if (duplicate) return this.toView(duplicate);

    if (this.activeCount() >= config.maxConcurrentGoals) {
      throw new Error(`GOAL_CONCURRENCY_LIMIT:${config.maxConcurrentGoals}`);
    }

    const decompose = Boolean(input.decompose) && config.subgoals.enabled;
    if (decompose && !this.pool.hasProfile(config.subgoals.planner.profileId)) {
      throw new Error(`GOAL_PLANNER_UNAVAILABLE:${config.subgoals.planner.profileId}`);
    }

    const strictness = normalizeStrictness(input.strictness ?? config.strictness);
    const maxRounds = clampInt(input.maxRounds ?? config.maxRounds, 1, 1000, config.maxRounds);
    const resolved = this.resolveMembers(input.memberIds, config.inspection);
    const snapshot: GoalConfig = {
      ...config,
      judge: { ...config.judge },
      subgoals: { ...config.subgoals, planner: { ...config.subgoals.planner } },
      inspection: {
        ...config.inspection,
        lead: {
          ...config.inspection.lead,
          // 未显式配置负责人时沿用评审 profile。
          profileId: config.inspection.lead.profileId || config.judge.profileId,
        },
        memberIds: resolved.memberIds,
      },
      strictness,
      maxRounds,
    };
    const threshold = resolveThreshold(snapshot);

    const record = this.dao.create({
      sessionId,
      goal: goalText,
      mode: decompose ? 'subgoals' : 'direct',
      status: decompose ? 'planning' : 'pending',
      maxRounds,
      strictness,
      threshold,
      configSnapshot: snapshot,
      createdAt: this.now(),
    });

    const run: GoalRun = { goalId: record.id, cancelled: false };
    this.runs.set(record.id, run);
    this.appendSystemMessage(record, goalStartedMessage({
      goalId: record.id,
      goal: record.goal,
      strictness,
      threshold,
      maxRounds,
    }));
    this.emit('started', record);
    this.log.info('goal started', {
      goalId: record.id,
      sessionId,
      mode: record.mode,
      strictness,
      threshold,
      maxRounds,
    });

    if (decompose) {
      this.appendSystemMessage(record, '🧩 已启用子目标拆分，内部决策 Agent 正在拆解目标…');
      this.emit('planning', record);
      this.trackRun(record.id, this.plan(record, run));
    } else {
      this.trackRun(record.id, this.run(record, run));
    }

    const view = this.toView(record);
    return resolved.warnings.length ? { ...view, warnings: resolved.warnings } : view;
  }

  /**
   * 解析本次生效的检查员。
   *
   * - 未配置检查员目录或检查组被关闭 → 返回空（强制走单评审）；
   * - 未显式指定成员时使用配置里的默认成员；
   * - 始终保证至少包含内置评审员。
   */
  private resolveMembers(
    requested: string[] | undefined,
    inspection: GoalConfig['inspection'],
  ): { memberIds: string[]; warnings: string[] } {
    if (!this.inspectorStore || !inspection.enabled) return { memberIds: [], warnings: [] };
    const items = this.inspectorStore.load();
    const wanted = requested && requested.length > 0 ? requested : inspection.defaultMemberIds;
    const resolved = resolveInspectionMembers(wanted, items, inspection.maxMembers);
    // 目录里连内置项都缺失时，store.ensure() 会补回；这里再兜底一次。
    if (resolved.memberIds.length === 0) resolved.memberIds = [BUILTIN_INSPECTOR_ID];
    return resolved;
  }

  /** 拆解目标并进入 clarifying；失败按 onPlannerError 处理。 */
  private async plan(record: GoalRecord, run: GoalRun): Promise<void> {
    let current = record;
    try {
      const config = current.configSnapshot;
      const plan = await this.planner.plan({
        goalId: current.id,
        goal: current.goal,
        supplement: current.supplement,
        maxSubgoals: config.subgoals.maxSubgoals,
        questionsPerSubgoal: config.subgoals.questionsPerSubgoal,
        config: config.subgoals.planner,
      });
      if (run.cancelled || this.stopped) return;

      const subgoals = this.dao.replaceSubgoals(current.id, plan.subgoals.map((subgoal) => ({
        seq: subgoal.seq,
        title: subgoal.title,
        description: subgoal.description,
        acceptance: subgoal.acceptance,
        questions: subgoal.questions,
        maxRounds: config.subgoals.maxRoundsPerSubgoal,
        status: 'draft' as SubgoalStatus,
      })));
      if (!config.subgoals.requireConfirm) {
        for (const subgoal of subgoals) {
          this.dao.updateSubgoal(subgoal.id, { status: 'confirmed', confirmedAt: this.now() });
        }
        current = this.dao.update(current.id, {
          status: 'pending',
          planMeta: JSON.stringify({ summary: plan.summary, risks: plan.risks }),
          currentSubgoalId: subgoals[0]?.id,
          currentSubgoalSeq: subgoals[0]?.seq ?? 0,
        }) ?? current;
        this.appendSystemMessage(current, `🧩 目标已拆分为 ${subgoals.length} 个子目标，已自动确认并开始执行。`);
        this.emit('plan', current, { subgoals: this.subgoalViews(current.id) });
        this.emit('plan_confirmed', current, { subgoals: this.subgoalViews(current.id) });
        this.runs.delete(current.id);
        this.startRun(current);
        return;
      }
      current = this.dao.update(current.id, {
        status: 'clarifying',
        planMeta: JSON.stringify({ summary: plan.summary, risks: plan.risks }),
        currentSubgoalId: subgoals[0]?.id,
        currentSubgoalSeq: subgoals[0]?.seq ?? 0,
      }) ?? current;
      this.appendSystemMessage(current, [
        `🧩 目标已拆分为 ${subgoals.length} 个子目标：`,
        ...subgoals.map((subgoal) => `${subgoal.seq}. ${subgoal.title}`),
        '',
        '请逐个确认子目标并回答澄清问题；全部确认后自动开始执行。',
      ].join('\n'));
      this.emit('plan', current, { subgoals: this.subgoalViews(current.id) });
      this.emit('clarify', current, { subgoals: this.subgoalViews(current.id) });
      this.log.info('goal planned', { goalId: current.id, subgoals: subgoals.length });
      this.runs.delete(current.id);
    } catch (error) {
      if (run.cancelled || this.stopped) return;
      const message = (error as Error).message || 'planner failed';
      this.log.warn('goal planning failed', { ...errorFields(error), goalId: current.id });
      if (current.configSnapshot.subgoals.onPlannerError === 'fallback_direct') {
        current = this.dao.update(current.id, { mode: 'direct', status: 'pending', error: undefined }) ?? current;
        this.appendSystemMessage(current, `⚠️ 子目标拆解失败（${message}），已转为直接执行。`);
        this.emit('plan_failed', current, { reason: message });
        this.runs.delete(current.id);
        this.startRun(current);
        return;
      }
      const failed = this.dao.update(current.id, {
        status: 'failed',
        error: `PLANNER_FAILED:${message}`,
        finishedAt: this.now(),
      });
      if (failed) {
        this.appendSystemMessage(failed, `❌ 目标拆解失败：${message}`);
        this.emit('done', failed, { reason: message });
      }
      this.runs.delete(current.id);
    }
  }

  /** 用户中途补充内容：不打断当前轮，下一轮注入。 */
  supplement(goalId: string, text: string): GoalView {
    const record = this.requireGoal(goalId);
    if (isTerminalGoalStatus(record.status)) throw new Error('GOAL_FINISHED');
    const addition = String(text ?? '').trim();
    if (!addition) throw new Error('GOAL_SUPPLEMENT_EMPTY');
    let updated: GoalRecord | undefined;
    if (record.mode === 'subgoals') {
      const subgoal = (record.currentSubgoalId ? this.dao.getSubgoal(record.currentSubgoalId) : undefined)
        ?? this.dao.getFirstSubgoalByStatus(record.id, ['running', 'confirmed']);
      if (subgoal) {
        const merged = subgoal.notes ? `${subgoal.notes}\n${addition}`.slice(0, MAX_SUPPLEMENT_CHARS) : addition.slice(0, MAX_SUPPLEMENT_CHARS);
        this.dao.updateSubgoal(subgoal.id, { notes: merged });
        this.appendSystemMessage(record, `📝 已记录到当前子目标 ${subgoal.seq}（将在下一轮纳入）：${addition.slice(0, 600)}`);
      } else {
        const merged = record.supplement ? `${record.supplement}\n${addition}`.slice(0, MAX_SUPPLEMENT_CHARS) : addition.slice(0, MAX_SUPPLEMENT_CHARS);
        updated = this.dao.update(record.id, { supplement: merged });
      }
    } else {
      const merged = record.supplement ? `${record.supplement}\n${addition}`.slice(0, MAX_SUPPLEMENT_CHARS) : addition.slice(0, MAX_SUPPLEMENT_CHARS);
      updated = this.dao.update(record.id, { supplement: merged });
    }
    if (!updated) updated = this.dao.get(record.id);
    if (!updated) throw new Error('GOAL_NOT_FOUND');
    this.appendSystemMessage(updated, `📝 已记录补充：${addition.slice(0, 600)}`);
    this.emit('supplement', updated, { reason: addition.slice(0, 600) });
    return this.toView(updated);
  }


  async confirmSubgoal(input: {
    goalId: string;
    subgoalId: string;
    answers?: Record<string, string>;
    notes?: string;
    title?: string;
    description?: string;
    acceptance?: string[];
  }): Promise<GoalView> {
    const record = this.requireGoal(input.goalId);
    if (record.mode !== 'subgoals') throw new Error('GOAL_NOT_SUBGOALS');
    if (!['clarifying', 'interrupted'].includes(record.status)) {
      throw new Error(`GOAL_NOT_CLARIFYING:${record.status}`);
    }
    const subgoal = this.dao.getSubgoal(input.subgoalId);
    if (!subgoal || subgoal.goalId !== record.id) throw new Error('SUBGOAL_NOT_FOUND');
    if (subgoal.status === 'confirmed' || subgoal.status === 'passed' || subgoal.status === 'skipped') {
      return this.toView(record);
    }
    if (subgoal.status !== 'draft') throw new Error(`SUBGOAL_NOT_DRAFT:${subgoal.status}`);
    const config = record.configSnapshot.subgoals;
    const patch: Parameters<GoalDao['updateSubgoal']>[1] = {
      answers: { ...subgoal.answers, ...(input.answers ?? {}) },
      notes: String(input.notes ?? subgoal.notes ?? '').slice(0, 4000),
      status: 'confirmed',
      confirmedAt: this.now(),
    };
    if (config.allowEdit) {
      if (typeof input.title === 'string' && input.title.trim()) patch.title = input.title.trim().slice(0, 80);
      if (typeof input.description === 'string' && input.description.trim()) patch.description = input.description.trim().slice(0, 2000);
      if (Array.isArray(input.acceptance)) {
        patch.acceptance = input.acceptance.map((item) => String(item).trim()).filter(Boolean).slice(0, 8);
      }
    }
    const updatedSubgoal = this.dao.updateSubgoal(subgoal.id, patch);
    let current = this.dao.update(record.id, { error: undefined }) ?? record;
    this.appendSystemMessage(current, `✅ 子目标 ${subgoal.seq} 已确认：${updatedSubgoal?.title ?? subgoal.title}`);
    const remainingDraft = this.dao.getFirstSubgoalByStatus(record.id, ['draft']);
    if (remainingDraft) {
      current = this.dao.update(record.id, {
        currentSubgoalId: remainingDraft.id,
        currentSubgoalSeq: remainingDraft.seq,
      }) ?? current;
      this.emit('subgoal_confirmed', current, { subgoals: this.subgoalViews(record.id) });
      this.emit('clarify', current, { subgoals: this.subgoalViews(record.id) });
      return this.toView(current);
    }

    const firstConfirmed = this.dao.getFirstSubgoalByStatus(record.id, ['confirmed', 'running']);
    current = this.dao.update(record.id, {
      status: 'pending',
      currentSubgoalId: firstConfirmed?.id,
      currentSubgoalSeq: firstConfirmed?.seq ?? 0,
    }) ?? current;
    this.appendSystemMessage(current, '✅ 全部子目标已确认，开始执行。');
    this.emit('plan_confirmed', current, { subgoals: this.subgoalViews(record.id) });
    this.startRun(current);
    return this.toView(current);
  }

  async replan(goalId: string): Promise<GoalView> {
    const record = this.requireGoal(goalId);
    if (record.mode !== 'subgoals') throw new Error('GOAL_NOT_SUBGOALS');
    if (!['planning', 'clarifying', 'pending'].includes(record.status)) {
      throw new Error(`GOAL_NOT_REPLANNABLE:${record.status}`);
    }
    if (this.runs.has(goalId)) throw new Error('GOAL_RUN_ACTIVE');
    const current = this.dao.update(goalId, {
      status: 'planning',
      error: undefined,
      finishedAt: undefined,
      currentSubgoalId: undefined,
      currentSubgoalSeq: 0,
      planMeta: undefined,
    }) ?? record;
    this.dao.deleteSubgoalsByGoal(goalId);
    this.appendSystemMessage(current, '🔁 正在重新拆解子目标…');
    this.emit('planning', current);
    const run: GoalRun = { goalId, cancelled: false };
    this.runs.set(goalId, run);
    this.trackRun(goalId, this.plan(current, run));
    return this.toView(current);
  }

  skipSubgoal(goalId: string, subgoalId: string): GoalView {
    const record = this.requireGoal(goalId);
    if (record.mode !== 'subgoals') throw new Error('GOAL_NOT_SUBGOALS');
    if (this.runs.has(goalId)) throw new Error('GOAL_RUN_ACTIVE');
    if (!record.configSnapshot.subgoals.allowSkip) throw new Error('GOAL_SKIP_DISABLED');
    const subgoal = this.dao.getSubgoal(subgoalId);
    if (!subgoal || subgoal.goalId !== goalId) throw new Error('SUBGOAL_NOT_FOUND');
    if (!['confirmed', 'exhausted'].includes(subgoal.status)) throw new Error(`SUBGOAL_NOT_SKIPPABLE:${subgoal.status}`);
    this.dao.updateSubgoal(subgoalId, { status: 'skipped', finishedAt: this.now() });
    let current = this.dao.update(goalId, { status: 'pending', error: undefined, finishedAt: undefined }) ?? record;
    const next = this.dao.getFirstSubgoalByStatus(goalId, ['confirmed', 'running']);
    if (next) current = this.dao.update(goalId, { currentSubgoalId: next.id, currentSubgoalSeq: next.seq }) ?? current;
    this.appendSystemMessage(current, `⏭ 已跳过子目标 ${subgoal.seq}：${subgoal.title}`);
    this.emit('subgoal_confirmed', current, { subgoals: this.subgoalViews(goalId) });
    this.startRun(current);
    return this.toView(current);
  }

  extendSubgoal(goalId: string, subgoalId: string, extraRounds = 1): GoalView {
    const record = this.requireGoal(goalId);
    if (record.mode !== 'subgoals') throw new Error('GOAL_NOT_SUBGOALS');
    if (this.runs.has(goalId)) throw new Error('GOAL_RUN_ACTIVE');
    const subgoal = this.dao.getSubgoal(subgoalId);
    if (!subgoal || subgoal.goalId !== goalId) throw new Error('SUBGOAL_NOT_FOUND');
    if (subgoal.status !== 'exhausted') throw new Error(`SUBGOAL_NOT_EXHAUSTED:${subgoal.status}`);
    const extra = clampInt(extraRounds, 1, 20, 1);
    this.dao.updateSubgoal(subgoalId, {
      status: 'confirmed',
      maxRounds: subgoal.maxRounds + extra,
      finishedAt: undefined,
    });
    let current = this.dao.update(goalId, { status: 'pending', error: undefined, finishedAt: undefined }) ?? record;
    current = this.dao.update(goalId, { currentSubgoalId: subgoal.id, currentSubgoalSeq: subgoal.seq }) ?? current;
    this.appendSystemMessage(current, `➕ 子目标 ${subgoal.seq} 已延长 ${extra} 轮预算，继续执行。`);
    this.emit('subgoal_confirmed', current, { subgoals: this.subgoalViews(goalId) });
    this.startRun(current);
    return this.toView(current);
  }

  private startRun(goal: GoalRecord): void {
    if (this.runs.has(goal.id)) return;
    const run: GoalRun = { goalId: goal.id, cancelled: false };
    this.runs.set(goal.id, run);
    this.trackRun(goal.id, this.run(goal, run));
  }

  async cancel(goalId: string, reason = 'cancelled by user'): Promise<GoalView> {
    const record = this.dao.get(goalId);
    if (!record) throw new Error('GOAL_NOT_FOUND');
    if (isTerminalGoalStatus(record.status)) return this.toView(record);

    const run = this.runs.get(goalId);
    if (run) {
      run.cancelled = true;
      run.abort?.abort();
    }
    const updated = this.dao.update(goalId, {
      status: 'cancelled',
      error: reason,
      finishedAt: this.now(),
    });
    if (updated) {
      this.appendSystemMessage(updated, `⏹ 目标已取消：${reason}`);
      this.emit('cancelled', updated, { reason });
    }
    await this.sessions.abortTurn(record.sessionId).catch((error) => {
      this.log.warn('abort turn on cancel failed', { ...errorFields(error), goalId });
    });
    this.runs.delete(goalId);
    this.log.info('goal cancelled', { goalId, reason });
    return this.toView(updated ?? record);
  }

  async cancelBySession(sessionId: string, reason = 'session closed'): Promise<void> {
    const active = this.dao.getActiveBySession(sessionId);
    if (!active) return;
    await this.cancel(active.id, reason);
  }

  /**
   * 跳过当前目标：终止在途轮次，未完成的子目标统一标记 skipped，保留最佳产物后收尾。
   *
   * 与 cancel 的区别：cancel 表示「停止且不产出结论」，skip 表示「本目标让位，继续下一个目标」，
   * 因此仍走 finish 交付已有最佳结果，状态落在 exhausted（之后仍可 resume 继续）。
   */
  async skip(goalId: string, reason = 'skipped by user'): Promise<GoalView> {
    if (this.stopped) throw new Error('GOAL_STOPPED');
    const record = this.dao.get(goalId);
    if (!record) throw new Error('GOAL_NOT_FOUND');
    if (isTerminalGoalStatus(record.status)) throw new Error(`GOAL_NOT_ACTIVE:${record.status}`);

    const run = this.runs.get(goalId);
    if (run) {
      run.cancelled = true;
      run.abort?.abort();
    }
    this.markPendingSubgoalsSkipped(goalId);

    // 先中止在途轮次，避免跳过之后执行者继续产出。
    await this.sessions.abortTurn(record.sessionId).catch((error) => {
      this.log.warn('abort turn on skip failed', { ...errorFields(error), goalId });
    });

    const best = {
      score: record.bestScore,
      round: record.bestRound,
      text: record.bestText ?? '',
    };
    await this.finish(
      record,
      'exhausted',
      best,
      record.lastVerdict,
      record.round,
      reason,
      `⏭ 已跳过当前目标，可以直接发送下一个目标${record.bestScore >= 0 ? `（保留最佳结果 ${record.bestScore} 分）` : ''}。`,
    );
    this.runs.delete(goalId);
    this.log.info('goal skipped', { goalId, reason });
    return this.toView(this.dao.get(goalId) ?? record);
  }

  /** 跳过目标时把尚未完成的子目标标记为 skipped，保证历史记录可复盘。 */
  private markPendingSubgoalsSkipped(goalId: string): void {
    const pending: SubgoalStatus[] = ['draft', 'confirmed', 'running', 'exhausted'];
    for (const subgoal of this.dao.subgoalViews(goalId)) {
      if (!pending.includes(subgoal.status)) continue;
      this.dao.updateSubgoal(subgoal.id, { status: 'skipped', finishedAt: this.now() });
    }
  }

  /** P1：重启/失败后继续未完成目标。 */
  async resume(goalId: string): Promise<GoalView> {
    if (this.stopped) throw new Error('GOAL_STOPPED');
    const record = this.dao.get(goalId);
    if (!record) throw new Error('GOAL_NOT_FOUND');
    if (!['interrupted', 'failed', 'exhausted', 'cancelled'].includes(record.status)) {
      throw new Error(`GOAL_NOT_RESUMABLE:${record.status}`);
    }
    if (this.dao.getActiveBySession(record.sessionId)) throw new Error('GOAL_ACTIVE');
    const session = this.sessions.getSession(record.sessionId);
    if (!session) throw new Error('GOAL_SESSION_NOT_FOUND');
    if (['running', 'queued', 'waiting', 'cancelling'].includes(session.status)) {
      throw new Error('GOAL_SESSION_BUSY');
    }
    const config = this.configStore.load();
    if (!config.enabled) throw new Error('GOAL_DISABLED');

    const nextMax = record.round + Math.max(1, config.maxRounds);
    if (record.mode === 'subgoals') {
      const subgoals = this.dao.listSubgoals(goalId);
      if (subgoals.length === 0) {
        const planning = this.dao.update(goalId, {
          status: 'planning',
          error: undefined,
          finishedAt: undefined,
          consecutiveErrors: 0,
        });
        if (!planning) throw new Error('GOAL_NOT_FOUND');
        this.appendSystemMessage(planning, '▶️ 重新开始子目标拆解。');
        this.emit('planning', planning);
        const run: GoalRun = { goalId, cancelled: false };
        this.runs.set(goalId, run);
        this.trackRun(goalId, this.plan(planning, run));
        return this.toView(planning);
      }
      for (const subgoal of subgoals) {
        if (subgoal.status === 'running') {
          this.dao.updateSubgoal(subgoal.id, { status: 'confirmed' });
        } else if (subgoal.status === 'exhausted' || subgoal.status === 'failed') {
          this.dao.updateSubgoal(subgoal.id, {
            status: 'confirmed',
            maxRounds: subgoal.maxRounds + record.configSnapshot.subgoals.maxRoundsPerSubgoal,
            finishedAt: undefined,
          });
        }
      }
      const draft = this.dao.getFirstSubgoalByStatus(goalId, ['draft']);
      if (draft) {
        const clarifying = this.dao.update(goalId, {
          status: 'clarifying',
          error: undefined,
          finishedAt: undefined,
          consecutiveErrors: 0,
          currentSubgoalId: draft.id,
          currentSubgoalSeq: draft.seq,
        });
        if (!clarifying) throw new Error('GOAL_NOT_FOUND');
        this.appendSystemMessage(clarifying, '▶️ 继续确认子目标。');
        this.emit('clarify', clarifying, { subgoals: this.subgoalViews(goalId) });
        return this.toView(clarifying);
      }
    }
    const updated = this.dao.update(goalId, {
      status: 'pending',
      error: undefined,
      finishedAt: undefined,
      consecutiveErrors: 0,
      maxRounds: nextMax,
      configSnapshot: { ...record.configSnapshot, maxRounds: nextMax },
    });
    if (!updated) throw new Error('GOAL_NOT_FOUND');
    this.appendSystemMessage(updated, `▶️ 目标继续执行（从第 ${updated.round + 1} 轮开始）。`);
    this.emit('started', updated);
    this.startRun(updated);
    return this.toView(updated);
  }

  get(goalId: string): GoalView | null {
    const record = this.dao.get(goalId);
    return record ? this.toView(record) : null;
  }

  getDetail(goalId: string): GoalDetailView | null {
    const record = this.dao.get(goalId);
    if (!record) return null;
    return {
      ...this.toView(record),
      rounds: this.dao.listRounds(goalId),
      config: record.configSnapshot,
      subgoals: this.dao.subgoalViews(goalId),
      checks: this.dao.listChecks(goalId),
    };
  }

  getActiveBySession(sessionId: string): GoalView | null {
    const record = this.dao.getActiveBySession(sessionId);
    return record ? this.toView(record) : null;
  }

  /** 会话当前展示的目标：优先活跃目标，否则最近更新的历史目标。 */
  getLatestBySession(sessionId: string): GoalView | null {
    const active = this.dao.getActiveBySession(sessionId);
    const record = active ?? this.dao.getLatestUpdatedBySession(sessionId);
    return record ? this.toView(record) : null;
  }

  list(filter: GoalListFilter = {}): GoalView[] {
    return this.dao.list(filter).map((record) => this.toView(record));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribeSessions();
    const pending: Promise<void>[] = [];
    for (const [goalId, run] of this.runs) {
      run.cancelled = true;
      run.abort?.abort();
      const record = this.dao.get(goalId);
      if (record) {
        await this.sessions.abortTurn(record.sessionId).catch(() => undefined);
      }
      const promise = this.runPromises.get(goalId);
      if (promise) pending.push(promise);
    }
    await Promise.allSettled(pending);
    this.runs.clear();
    this.runPromises.clear();
  }

  private trackRun(goalId: string, promise: Promise<void>): void {
    const tracked = promise
      .catch((error) => {
        this.log.error('goal run crashed', { ...errorFields(error), goalId });
        return this.failRun(goalId, (error as Error).message);
      })
      .finally(() => {
        if (this.runPromises.get(goalId) === tracked) this.runPromises.delete(goalId);
      });
    this.runPromises.set(goalId, tracked);
  }

  // ==================== 主循环 ====================

  private async run(record: GoalRecord, run: GoalRun): Promise<void> {
    let current = record;
    let best = {
      score: current.bestScore,
      round: current.bestRound,
      text: current.bestText ?? '',
    };
    let lastVerdict = current.lastVerdict;
    let lowProgress = 0;
    let stopReason = '';
    const startedAt = this.now();
    const abort = new AbortController();
    run.abort = abort;

    try {
      while (current.round < current.maxRounds) {
        if (run.cancelled || this.stopped) return;
        const config = current.configSnapshot;
        if (this.now() - startedAt > config.maxDurationMs) {
          stopReason = 'max_duration';
          break;
        }

        // 子目标模式：每轮开始前确定当前子目标；没有可执行子目标时结束或回到确认。
        let subgoal: GoalSubgoalRecord | undefined;
        if (current.mode === 'subgoals') {
          subgoal = this.dao.getFirstSubgoalByStatus(current.id, ['running'])
            ?? this.dao.getFirstSubgoalByStatus(current.id, ['confirmed']);
          if (!subgoal) {
            const draft = this.dao.getFirstSubgoalByStatus(current.id, ['draft']);
            if (draft) {
              current = this.dao.update(current.id, {
                status: 'clarifying',
                currentSubgoalId: draft.id,
                currentSubgoalSeq: draft.seq,
              }) ?? current;
              this.emit('clarify', current, { subgoals: this.subgoalViews(current.id) });
              return;
            }
            const blocked = this.dao.getFirstSubgoalByStatus(current.id, ['exhausted', 'failed']);
            if (blocked) {
              stopReason = `subgoal_${blocked.status}`;
              break;
            }
            // 所有子目标都被跳过（例如用户跳过了整个目标）：不能判定为通过。
            const views = this.dao.subgoalViews(current.id);
            const allSkipped = views.length > 0 && views.every((item) => item.status === 'skipped');
            if (allSkipped) {
              stopReason = 'subgoals_skipped';
              break;
            }
            await this.finish(current, 'passed', best, lastVerdict, current.round);
            return;
          }
          if (subgoal.status === 'confirmed') {
            subgoal = this.dao.updateSubgoal(subgoal.id, {
              status: 'running',
              startedAt: subgoal.startedAt ?? this.now(),
            }) ?? subgoal;
            current = this.dao.update(current.id, {
              status: 'running',
              currentSubgoalId: subgoal.id,
              currentSubgoalSeq: subgoal.seq,
              error: undefined,
            }) ?? current;
            this.emit('subgoal_started', current, { subgoals: this.subgoalViews(current.id) });
            lowProgress = 0;
            lastVerdict = subgoal.lastVerdict;
          }
        }

        const round = current.round + 1;
        current = this.dao.update(current.id, { status: 'running', round, error: undefined }) ?? current;
        this.emit('round', current, { round });
        this.log.info('goal round started', {
          goalId: current.id,
          round,
          maxRounds: current.maxRounds,
          subgoalSeq: subgoal?.seq,
        });

        const subgoals = current.mode === 'subgoals' ? this.dao.listSubgoals(current.id) : [];
        const completed = subgoals
          .filter((item) => item.status === 'passed' || item.status === 'skipped')
          .map((item) => ({
            seq: item.seq,
            title: item.title,
            summary: String(item.bestText ?? '').slice(0, 200),
            score: item.bestScore,
          }));
        const prompt = buildWorkerPrompt({
          goal: current.goal,
          supplement: current.supplement,
          round,
          threshold: current.threshold,
          lastVerdict: subgoal ? subgoal.lastVerdict : lastVerdict,
          subgoal: subgoal ? {
            seq: subgoal.seq,
            total: subgoals.length,
            title: subgoal.title,
            description: subgoal.description,
            acceptance: subgoal.acceptance,
            answers: subgoal.answers,
            notes: subgoal.notes,
            round: subgoal.rounds + 1,
            maxRounds: subgoal.maxRounds,
            completed,
          } : undefined,
        });

        const roundRecord = this.dao.addRound({
          goalId: current.id,
          round,
          subgoalId: subgoal?.id,
          subgoalSeq: subgoal?.seq,
          prompt,
          startedAt: this.now(),
        });

        let text = '';
        let evidence: GoalToolEvidence[] = [];
        let evidenceStatus: GoalEvidenceStatus = 'unavailable';
        try {
          const result = await this.executeRound(current, prompt);
          if (run.cancelled || this.stopped) {
            this.dao.updateRound(roundRecord.id, { error: 'cancelled', finishedAt: this.now() });
            return;
          }
          const session = this.sessions.getSession(current.sessionId);
          if (session?.status === 'cancelled') {
            this.markCancelledBySession(current, 'session cancelled');
            return;
          }
          if (session?.status === 'interrupted') {
            this.dao.update(current.id, { status: 'interrupted', error: 'session interrupted', finishedAt: this.now() });
            this.emit('interrupted', current, { reason: 'session interrupted' });
            return;
          }
          text = result.text;
          evidence = result.evidence;
          evidenceStatus = result.evidenceStatus;
          if (!current.workerTarget && current.configSnapshot.pinWorker) {
            const target = targetOfDecision(result.decision);
            if (target) current = this.dao.update(current.id, { workerTarget: target }) ?? current;
          }
          current = this.dao.update(current.id, { consecutiveErrors: 0 }) ?? current;
          this.dao.updateRound(roundRecord.id, {
            turnId: result.turnId,
            result: text,
            evidence,
            finishedAt: this.now(),
          });
          if (subgoal) {
            subgoal = this.dao.updateSubgoal(subgoal.id, { rounds: subgoal.rounds + 1 }) ?? subgoal;
          }
        } catch (error) {
          const message = (error as Error).message || 'round failed';
          this.dao.updateRound(roundRecord.id, { error: message, finishedAt: this.now() });
          current = this.dao.update(current.id, {
            consecutiveErrors: current.consecutiveErrors + 1,
            error: message,
          }) ?? current;
          if (subgoal) {
            subgoal = this.dao.updateSubgoal(subgoal.id, { rounds: subgoal.rounds + 1 }) ?? subgoal;
          }
          this.log.warn('goal round failed', {
            ...errorFields(error),
            goalId: current.id,
            round,
            subgoalSeq: subgoal?.seq,
            consecutiveErrors: current.consecutiveErrors,
          });
          if (run.cancelled || this.stopped) return;
          if (!this.dao.get(current.id)) return;
          if (current.consecutiveErrors >= 2) {
            stopReason = `round_error:${message}`;
            this.appendSystemMessage(current, `⚠️ 连续 ${current.consecutiveErrors} 轮执行失败：${message}`);
            break;
          }
          this.appendSystemMessage(current, `⚠️ 第 ${round} 轮执行失败（将重试）：${message}`);
          if (subgoal && subgoal.rounds >= subgoal.maxRounds) {
            this.exhaustSubgoal(current, subgoal, 'round_error');
            return;
          }
          continue;
        }

        if (!text.trim()) {
          this.appendSystemMessage(current, `⚠️ 第 ${round} 轮没有产生有效文本结果。`);
        }

        // 跳过/取消可能发生在等待执行结果的间隙，写状态前再确认一次。
        if (run.cancelled || this.stopped) return;
        current = this.dao.update(current.id, { status: 'judging' }) ?? current;
        this.emit('judging', current, { round });

        let verdict: GoalVerdict;
        try {
          const judgeInput: JudgeEvaluateInput = {
            goalId: current.id,
            round,
            goal: current.goal,
            supplement: current.supplement,
            result: text,
            evidence,
            evidenceStatus,
            executor: current.workerTarget,
            lastVerdict: subgoal ? subgoal.lastVerdict : lastVerdict,
            strictness: current.strictness,
            threshold: current.threshold,
            config: current.configSnapshot.judge,
            subgoal: subgoal ? {
              id: subgoal.id,
              seq: subgoal.seq,
              total: subgoals.length,
              title: subgoal.title,
              description: subgoal.description,
              acceptance: subgoal.acceptance,
              answers: subgoal.answers,
              notes: subgoal.notes,
              completed,
            } : undefined,
          };
          const judged = await this.evaluateRound(current, judgeInput, run, round);
          verdict = { ...judged.verdict, passed: judged.verdict.score >= current.threshold };
          this.log.info('goal round judged', {
            goalId: current.id,
            round,
            subgoalSeq: subgoal?.seq,
            score: verdict.score,
            threshold: current.threshold,
            passed: verdict.passed,
            attempts: judged.attempts,
          });
        } catch (error) {
          verdict = judgeFailureVerdict((error as Error).message || 'judge failed');
          this.log.warn('goal judge failed', { ...errorFields(error), goalId: current.id, round, subgoalSeq: subgoal?.seq });
        }

        if (run.cancelled || this.stopped) return;

        this.dao.updateRound(roundRecord.id, {
          score: verdict.score,
          passed: verdict.passed,
          dimensions: verdict.dimensions,
          verdict,
        });

        const previousBest = best.score;
        if (verdict.score > best.score) {
          best = { score: verdict.score, round, text: text || best.text };
        } else if (!best.text) {
          best = { score: best.score, round: best.round || round, text: text };
        }

        if (subgoal) {
          const previousSubBest = subgoal.bestScore;
          const subBest = verdict.score > subgoal.bestScore
            ? { score: verdict.score, text: text || subgoal.bestText || '' }
            : { score: subgoal.bestScore, text: subgoal.bestText || text };
          const passedSubgoal = verdict.passed;
          const updatedSubgoal = this.dao.updateSubgoal(subgoal.id, {
            bestScore: subBest.score,
            bestText: subBest.text || undefined,
            lastVerdict: verdict,
            status: passedSubgoal ? 'passed' : 'running',
            finishedAt: passedSubgoal ? this.now() : undefined,
          });
          current = this.dao.update(current.id, {
            bestScore: best.score,
            bestRound: best.round,
            bestText: best.text,
            lastVerdict: verdict,
            status: 'running',
          }) ?? current;
          this.appendSystemMessage(current, [
            `子目标 ${subgoal.seq}/${subgoals.length}：${subgoal.title}`,
            roundVerdictMessage({ round, verdict, threshold: current.threshold }),
          ].join('\n'));
          this.emit('subgoal_verdict', current, { round, verdict, subgoals: this.subgoalViews(current.id) });
          this.emit('verdict', current, { round, verdict });

          if (verdict.judgeError) {
            stopReason = 'judge_error';
            if (current.configSnapshot.onJudgeError === 'fail') break;
            break;
          }
          if (passedSubgoal) {
            this.appendSystemMessage(current, `✅ 子目标 ${subgoal.seq}/${subgoals.length} 已通过：${subgoal.title}`);
            this.emit('subgoal_passed', current, {
              round,
              verdict,
              subgoals: this.subgoalViews(current.id),
            });
            current = this.dao.update(current.id, {
              currentSubgoalId: undefined,
              currentSubgoalSeq: 0,
            }) ?? current;
            lowProgress = 0;
            lastVerdict = undefined;
            continue;
          }

          const improvement = verdict.score - previousSubBest;
          lowProgress = improvement < current.configSnapshot.minScoreDelta ? lowProgress + 1 : 0;
          const subRounds = updatedSubgoal?.rounds ?? subgoal.rounds;
          if (subRounds >= subgoal.maxRounds || lowProgress >= current.configSnapshot.noProgressRounds) {
            this.exhaustSubgoal(current, updatedSubgoal ?? subgoal, subRounds >= subgoal.maxRounds ? 'round_budget' : 'no_progress');
            return;
          }
          continue;
        }

        lastVerdict = verdict;
        current = this.dao.update(current.id, {
          bestScore: best.score,
          bestRound: best.round,
          bestText: best.text,
          lastVerdict: verdict,
          status: 'running',
        }) ?? current;

        this.appendSystemMessage(current, roundVerdictMessage({
          round,
          verdict,
          threshold: current.threshold,
        }));
        this.emit('verdict', current, { round, verdict });

        if (verdict.judgeError) {
          stopReason = 'judge_error';
          break;
        }

        if (verdict.passed) {
          await this.finish(current, 'passed', best, verdict, round);
          return;
        }

        if (run.cancelled || this.stopped) return;

        const improvement = verdict.score - previousBest;
        lowProgress = improvement < current.configSnapshot.minScoreDelta ? lowProgress + 1 : 0;
        if (lowProgress >= current.configSnapshot.noProgressRounds) {
          stopReason = 'no_progress';
          break;
        }
      }

      if (run.cancelled || this.stopped) return;
      if (current.status === 'passed' || current.status === 'cancelled') return;
      if (current.mode === 'subgoals') {
        const remaining = this.dao.getFirstSubgoalByStatus(current.id, [
          'confirmed', 'running', 'draft', 'exhausted', 'failed',
        ]);
        if (!remaining) {
          const views = this.dao.subgoalViews(current.id);
          // 全部子目标被跳过（用户主动跳过整个目标）不等于达成，按未达线收尾。
          const allSkipped = views.length > 0 && views.every((item) => item.status === 'skipped');
          await this.finish(
            current,
            allSkipped ? 'exhausted' : 'passed',
            best,
            lastVerdict,
            current.round,
            allSkipped ? 'subgoals_skipped' : undefined,
          );
          return;
        }
      }
      if (current.mode === 'subgoals' && stopReason.startsWith('subgoal_')) {
        await this.finish(current, 'exhausted', best, lastVerdict, current.round, stopReason);
        return;
      }
      const judgeFailed = stopReason === 'judge_error' && current.configSnapshot.onJudgeError === 'fail';
      const finalStatus: GoalStatus = judgeFailed
        || (current.configSnapshot.onExhausted === 'fail' && best.score < current.threshold)
        ? 'failed'
        : 'exhausted';
      await this.finish(current, finalStatus, best, lastVerdict, current.round, stopReason);
    } finally {
      abort.abort();
      this.runs.delete(record.id);
    }
  }

  /**
   * 单轮评审入口：检查组启用时走并行检核 + 负责人汇总，否则走单评审。
   *
   * 任何"组不可用"的情况都回退单评审，保证原有行为不被削弱。
   */
  private async evaluateRound(
    current: GoalRecord,
    judgeInput: JudgeEvaluateInput,
    run: GoalRun,
    round: number,
  ): Promise<JudgeEvaluateResult> {
    const inspection = current.configSnapshot.inspection;
    const memberIds = inspection?.memberIds ?? [];
    const useGroup = Boolean(
      inspection?.enabled && memberIds.length > 0 && this.inspectorStore && this.inspectionRunner,
    );
    if (!useGroup) return this.judge.evaluate(judgeInput);

    const members = this.loadMembers(memberIds, inspection.maxMembers);
    if (members.length === 0) {
      this.appendSystemMessage(current, '⚠️ 检查员均不可用，已回退单评审。');
      return this.judge.evaluate(judgeInput);
    }

    this.emit('inspecting', current, { round, memberCount: members.length });
    const result = await this.inspectionRunner!.inspect({
      goalId: current.id,
      round,
      goal: judgeInput.goal,
      supplement: judgeInput.supplement,
      result: judgeInput.result,
      evidence: judgeInput.evidence,
      evidenceStatus: judgeInput.evidenceStatus,
      members,
      settings: { ...inspection, memberIds },
      threshold: judgeInput.threshold,
      subgoal: judgeInput.subgoal,
      lastVerdict: judgeInput.lastVerdict,
      signal: run.abort?.signal,
      onCheck: (record) => {
        this.dao.insertCheck(record);
        this.emit('inspected', current, {
          round,
          partial: true,
          checks: [summarizeCheck(record)],
        });
      },
    });

    const issues = sumIssues(result.checks);
    this.appendSystemMessage(current, summarizeChecks({
      total: members.length,
      ok: result.checks.filter((check) => check.role === 'member' && check.status === 'ok').length,
      failed: result.checks.filter((check) => check.role === 'member' && check.status === 'error').length,
      blockers: issues.blocker,
      majors: issues.major,
      minors: issues.minor,
      degraded: result.degraded,
    }));
    this.emit('inspected', current, {
      round,
      partial: false,
      degraded: result.degraded,
      checks: result.checks.map(summarizeCheck),
    });

    if (!result.verdict) {
      // onMemberError=fail：成员失败即本轮失败，不能降级成单评审绕过配置。
      if (result.error === 'INSPECTION_MEMBER_FAILED') {
        throw new Error('INSPECTION_MEMBER_FAILED');
      }
      this.appendSystemMessage(current, '⚠️ 检查组未能给出结论，已回退单评审。');
      this.log.warn('inspection degraded to single judge', {
        goalId: current.id,
        round,
        error: result.error,
      });
      return this.judge.evaluate(judgeInput);
    }
    return { verdict: result.verdict, raw: result.raw, attempts: result.attempts };
  }

  /** 按快照里的 id 加载启用中的检查员；保留选择顺序。 */
  private loadMembers(memberIds: string[], maxMembers: number): InspectorConfig[] {
    if (!this.inspectorStore) return [];
    const byId = new Map(this.inspectorStore.load().map((item) => [item.id, item]));
    const members: InspectorConfig[] = [];
    for (const id of memberIds) {
      const item = byId.get(id);
      if (!item?.enabled) continue;
      members.push(item);
      if (members.length >= maxMembers) break;
    }
    if (members.length === 0) {
      const builtin = byId.get(BUILTIN_INSPECTOR_ID);
      if (builtin) members.push(builtin);
    }
    return members;
  }

  private exhaustSubgoal(current: GoalRecord, subgoal: GoalSubgoalRecord, reason: string): void {
    this.dao.updateSubgoal(subgoal.id, {
      status: 'exhausted',
      finishedAt: this.now(),
    });
    const updated = this.dao.update(current.id, {
      status: 'exhausted',
      error: `SUBGOAL_EXHAUSTED:${reason}`,
      currentSubgoalId: subgoal.id,
      currentSubgoalSeq: subgoal.seq,
    }) ?? current;
    this.appendSystemMessage(updated, [
      `⚠️ 子目标 ${subgoal.seq} 未达线，目标已暂停。`,
      `原因：${reason} · 本轮预算 ${subgoal.rounds}/${subgoal.maxRounds}`,
      '可在界面选择：继续该子目标 / 跳过 / 取消目标。',
    ].join('\n'));
    this.emit('subgoal_exhausted', updated, {
      reason,
      subgoals: this.subgoalViews(updated.id),
    });
    this.emit('done', updated, { reason: `subgoal_exhausted:${reason}` });
    this.log.info('subgoal exhausted', {
      goalId: updated.id,
      subgoalSeq: subgoal.seq,
      reason,
    });
  }

  private async executeRound(
    goal: GoalRecord,
    prompt: string,
  ): Promise<{
    text: string;
    evidence: GoalToolEvidence[];
    evidenceStatus: GoalEvidenceStatus;
    decision: RouteDecision;
    turnId: string;
  }> {
    const config = goal.configSnapshot;
    const turnId = randomUUID();
    const evidence: GoalToolEvidence[] = [];
    const startedAt = this.now();
    let waiting = false;

    const lastSeq = this.sessions.getEvents(goal.sessionId).reduce((max, event) => Math.max(max, event.seq ?? 0), 0);
    const unsubscribe = this.sessions.subscribeSession(goal.sessionId, (event: SessionEvent) => {
      if (event.turnId && event.turnId !== turnId) return;
      if (event.type === 'tool') {
        const payload = event.data as GoalToolEvidence | undefined;
        if (payload?.name && evidence.length < MAX_EVIDENCE_EVENTS) evidence.push(normalizeEvidence(payload));
        return;
      }
      if (event.type === 'status') {
        const status = (event.data as { status?: string } | undefined)?.status;
        if (status === 'waiting' && !waiting) {
          waiting = true;
          const current = this.dao.get(goal.id);
          if (current && current.status === 'running') {
            const updated = this.dao.update(goal.id, { status: 'waiting_input' });
            if (updated) this.emit('waiting', updated, { round: goal.round });
          }
        } else if ((status === 'running' || status === 'queued') && waiting) {
          waiting = false;
          const current = this.dao.get(goal.id);
          if (current && current.status === 'waiting_input') {
            const updated = this.dao.update(goal.id, { status: 'running' });
            if (updated) this.emit('round', updated, { round: goal.round });
          }
        }
      }
    }, lastSeq);

    try {
      const decision = await this.sessions.sendMessage(goal.sessionId, prompt, {
        target: config.pinWorker ? goal.workerTarget : undefined,
        turnId,
        // 目标轮次显式覆盖 X Core 的全局 executionTimeoutMs；
        // 比 waitForCompletion 多留 60s，避免两个定时器同时触发。
        executionTimeoutMs: Math.max(60_000, config.roundTimeoutMs + 60_000),
      });
      if (decision.kind === 'user') {
        throw new Error(`NO_ROUTE: ${decision.reason || 'no agent available'}`);
      }
      const text = await this.sessions.waitForCompletion(goal.sessionId, config.roundTimeoutMs);
      // 事件流可能漏采（重启/截断/订阅晚），轮次结束后用本地库对账一次。
      const reconciled = await this.reconcileEvidence(goal, decision, evidence, startedAt, this.now());
      return {
        text,
        evidence: reconciled.events,
        evidenceStatus: reconciled.status,
        decision,
        turnId,
      };
    } catch (error) {
      const message = (error as Error).message || 'round failed';
      if (/timeout/i.test(message)) {
        await this.sessions.abortTurn(goal.sessionId).catch(() => undefined);
        throw new Error('ROUND_TIMEOUT');
      }
      throw error;
    } finally {
      unsubscribe();
    }
  }

  /**
   * 工具证据对账：把事件流证据与 opencode 本地库的调用记录合并。
   *
   * 三种结论：
   * - ok：有调用记录；
   * - empty：本地库确认本轮没有工具调用（不会再被误报成「采集失败」）；
   * - unavailable：远端执行/库缺失/查询失败，无法判断（不扣证据分）。
   */
  private async reconcileEvidence(
    goal: GoalRecord,
    decision: RouteDecision,
    streamed: GoalToolEvidence[],
    sinceMs: number,
    untilMs: number,
  ): Promise<{ events: GoalToolEvidence[]; status: GoalEvidenceStatus }> {
    const fallbackStatus: GoalEvidenceStatus = streamed.length > 0 ? 'ok' : 'unavailable';
    if (!this.evidenceReconcile.enabled) return { events: streamed, status: fallbackStatus };
    // 远端 worker 的工具记录不落本地库，只能依赖事件流。
    if (decision.kind !== 'local') return { events: streamed, status: fallbackStatus };

    const reconciled = await reconcileToolEvidence({
      dbPath: this.evidenceReconcile.dbPath,
      sessionId: goal.sessionId,
      sinceMs,
      untilMs,
      logger: this.log,
    });
    if (!reconciled.available) {
      this.log.info('tool evidence reconcile unavailable', {
        goalId: goal.id,
        reason: reconciled.reason,
        streamed: streamed.length,
      });
      return { events: streamed, status: fallbackStatus };
    }

    const merged = mergeEvidence(reconciled.events, streamed).slice(0, MAX_EVIDENCE_EVENTS);
    return { events: merged, status: merged.length > 0 ? 'ok' : 'empty' };
  }

  private async finish(
    record: GoalRecord,
    status: 'passed' | 'exhausted' | 'failed',
    best: { score: number; round: number; text: string },
    verdict: GoalVerdict | undefined,
    round: number,
    stopReason?: string,
    messageOverride?: string,
  ): Promise<void> {
    const fresh = this.dao.get(record.id);
    // 已进入终态（含用户跳过/取消）时不再覆盖，避免异步收尾互相打架。
    if (!fresh || isTerminalGoalStatus(fresh.status)) return;
    const config = record.configSnapshot;
    let finalText = best.text;
    if (status === 'passed' && verdict) finalText = best.text;
    const updated = this.dao.update(record.id, {
      status,
      bestScore: best.score,
      bestRound: best.round,
      bestText: finalText || undefined,
      lastVerdict: verdict,
      finishedAt: this.now(),
      error: status === 'failed' ? (stopReason || 'failed') : undefined,
    });
    const goal = updated ?? record;
    const subgoals = this.dao.subgoalViews(goal.id);
    const computedMessage = goal.mode === 'subgoals'
      ? status === 'passed'
        ? `✅ 目标达成 · 全部 ${subgoals.length} 个子目标通过（最佳 ${best.score}/${record.threshold}）`
        : status === 'exhausted'
          ? `⚠️ 子目标未全部通过，目标已暂停（最佳 ${best.score}/${record.threshold}）`
          : goalFinalMessage({
              status,
              bestScore: best.score,
              bestRound: best.round,
              round,
              maxRounds: config.maxRounds,
              threshold: record.threshold,
              reason: stopReason,
            })
      : goalFinalMessage({
          status,
          bestScore: best.score,
          bestRound: best.round,
          round,
          maxRounds: config.maxRounds,
          threshold: record.threshold,
          reason: stopReason,
        });
    const finalMessage = messageOverride ?? computedMessage;
    this.appendSystemMessage(goal, finalMessage);
    this.emit('done', goal, { round, verdict, reason: stopReason });
    this.log.info('goal finished', {
      goalId: goal.id,
      status,
      round,
      bestScore: best.score,
      stopReason,
    });
  }

  private markCancelledBySession(goal: GoalRecord, reason: string): void {
    const updated = this.dao.update(goal.id, {
      status: 'cancelled',
      error: reason,
      finishedAt: this.now(),
    });
    if (updated) {
      this.appendSystemMessage(updated, `⏹ 目标已停止：${reason}`);
      this.emit('cancelled', updated, { reason });
    }
    this.runs.delete(goal.id);
  }

  private async failRun(goalId: string, reason: string): Promise<void> {
    const record = this.dao.get(goalId);
    if (!record || isTerminalGoalStatus(record.status)) return;
    const updated = this.dao.update(goalId, {
      status: 'failed',
      error: reason,
      finishedAt: this.now(),
    });
    if (updated) {
      this.appendSystemMessage(updated, `❌ 目标执行失败：${reason}`);
      this.emit('done', updated, { reason });
    }
    this.runs.delete(goalId);
  }

  // ==================== 工具方法 ====================

  private activeCount(): number {
    return this.dao.list({ activeOnly: true, limit: 200 }).length;
  }

  private requireGoal(goalId: string): GoalRecord {
    const record = this.dao.get(String(goalId ?? ''));
    if (!record) throw new Error('GOAL_NOT_FOUND');
    return record;
  }

  private subgoalViews(goalId: string): GoalSubgoalView[] {
    return this.dao.subgoalViews(goalId);
  }

  private toView(record: GoalRecord): GoalView {
    const subgoals = this.dao.subgoalViews(record.id);
    return {
      id: record.id,
      sessionId: record.sessionId,
      goal: record.goal,
      supplement: record.supplement,
      mode: record.mode,
      status: record.status,
      round: record.round,
      maxRounds: record.maxRounds,
      strictness: record.strictness as GoalStrictness,
      strictnessLabel: strictnessLabel(record.strictness),
      threshold: record.threshold,
      workerTarget: record.workerTarget,
      bestScore: record.bestScore,
      bestRound: record.bestRound,
      lastVerdict: record.lastVerdict,
      currentSubgoalId: record.currentSubgoalId,
      currentSubgoalSeq: record.currentSubgoalSeq,
      subgoalTotal: subgoals.length,
      subgoalPassed: subgoals.filter((subgoal) => subgoal.status === 'passed' || subgoal.status === 'skipped').length,
      // 历史目标（创建于 subgoals 配置引入之前）的 configSnapshot 没有 subgoals 字段，必须容错
      allowSkip: record.configSnapshot.subgoals?.allowSkip ?? false,
      inspectionMemberCount: record.configSnapshot.inspection?.memberIds?.length ?? 0,
      subgoals,
      error: record.error,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      finishedAt: record.finishedAt,
    };
  }

  private appendSystemMessage(goal: GoalRecord, content: string, turnId?: string): GoalSystemMessage | undefined {
    // 会话已删除时不再写入消息，避免产生孤儿记录。
    if (!this.sessions.getSession(goal.sessionId)) return undefined;
    try {
      const message = this.store.messages.append({
        sessionId: goal.sessionId,
        role: 'system',
        content,
        traceId: `goal:${goal.id}`,
        turnId,
      });
      const view: GoalSystemMessage = {
        id: message.id,
        role: message.role,
        content: message.content,
        turnId: message.turnId,
        createdAt: message.createdAt,
      };
      this.emit('message', goal, { message: view });
      return view;
    } catch (error) {
      this.log.warn('append goal system message failed', { ...errorFields(error), goalId: goal.id });
      return undefined;
    }
  }

  private emit(
    event: GoalEventName,
    record: GoalRecord,
    extra: {
      round?: number;
      verdict?: GoalVerdict;
      message?: GoalSystemMessage;
      reason?: string;
      subgoals?: GoalSubgoalView[];
      memberCount?: number;
      partial?: boolean;
      degraded?: boolean;
      checks?: Array<{ inspectorId: string; role: string; status: string; issueCount: number; error?: string }>;
    } = {},
  ): void {
    const payload: GoalEvent = {
      type: 'goal',
      event,
      goalId: record.id,
      sessionId: record.sessionId,
      at: this.now(),
      data: {
        goal: this.toView(this.dao.get(record.id) ?? record),
        ...extra,
      },
    };
    for (const listener of this.listeners) {
      try {
        listener(payload);
      } catch (error) {
        this.log.warn('goal listener failed', errorFields(error));
      }
    }
  }
}

function targetOfDecision(decision: RouteDecision): string | undefined {
  if (decision.kind === 'local' && decision.agentId) return localTarget(decision.agentId);
  if (decision.kind === 'peer' && decision.peerId) return peerTarget(decision.peerId, decision.agentId);
  return undefined;
}

/** 证据去重键：同一 toolId 视为同一次调用；无 toolId 时按工具名+入参指纹退化匹配。 */
function evidenceKey(event: GoalToolEvidence): string {
  if (event.toolId) return `id:${event.toolId}`;
  let fingerprint = '';
  try {
    fingerprint = JSON.stringify(event.input ?? null);
  } catch {
    fingerprint = '';
  }
  return `call:${event.name}:${fingerprint.slice(0, 120)}`;
}

/** 以对账结果为主（含 output），事件流补上对账未覆盖的部分。 */
function mergeEvidence(primary: GoalToolEvidence[], secondary: GoalToolEvidence[]): GoalToolEvidence[] {
  const merged = new Map<string, GoalToolEvidence>();
  for (const event of primary) merged.set(evidenceKey(event), event);
  for (const event of secondary) {
    const key = evidenceKey(event);
    if (!merged.has(key)) merged.set(key, event);
  }
  return [...merged.values()];
}

function normalizeEvidence(payload: GoalToolEvidence): GoalToolEvidence {
  return {
    toolId: payload.toolId ? String(payload.toolId).slice(0, 200) : undefined,
    name: String(payload.name).slice(0, 100),
    state: payload.state === 'running' || payload.state === 'error' ? payload.state : 'done',
    input: truncateValue(payload.input, 4000),
    output: truncateValue(payload.output, 2000),
  };
}

function truncateValue(value: unknown, maxChars: number): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.length > maxChars ? `${value.slice(0, maxChars)}...` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  try {
    const text = JSON.stringify(value);
    if (text.length <= maxChars) return value;
    return `${text.slice(0, maxChars)}...`;
  } catch {
    return undefined;
  }
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/** 检查记录的前端摘要（隐藏完整 findings，减少事件体积）。 */
function summarizeCheck(check: GoalCheckRecord): {
  inspectorId: string;
  role: string;
  status: string;
  issueCount: number;
  error?: string;
} {
  return {
    inspectorId: check.inspectorId,
    role: check.role,
    status: check.status,
    issueCount: check.findings?.issues.length ?? 0,
    error: check.error,
  };
}

/** 统计各严重度的问题数（只看成功的成员检查）。 */
function sumIssues(checks: GoalCheckRecord[]): { blocker: number; major: number; minor: number } {
  const total = { blocker: 0, major: 0, minor: 0 };
  for (const check of checks) {
    if (check.role !== 'member' || check.status !== 'ok') continue;
    for (const issue of check.findings?.issues ?? []) {
      if (issue.severity === 'blocker') total.blocker += 1;
      else if (issue.severity === 'major') total.major += 1;
      else total.minor += 1;
    }
  }
  return total;
}
