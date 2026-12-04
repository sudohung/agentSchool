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
  type GoalListFilter,
  type GoalRecord,
  type GoalStartInput,
  type GoalStatus,
  type GoalStrictness,
  type GoalSystemMessage,
  type GoalToolEvidence,
  type GoalVerdict,
  type GoalView,
} from './goalTypes';

const MAX_GOAL_CHARS = 4000;
const MAX_SUPPLEMENT_CHARS = 4000;
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_EVIDENCE_EVENTS = 50;

interface GoalRun {
  goalId: string;
  cancelled: boolean;
  stopReason?: string;
}

export interface GoalManagerOptions {
  nodeId: string;
  sessions: SessionManager;
  pool: AgentPool;
  store: Store;
  configStore: GoalConfigStore;
  logger?: Logger;
  judge?: GoalJudgeLike;
  now?: () => number;
  duplicateWindowMs?: number;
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
  private readonly now: () => number;
  private readonly duplicateWindowMs: number;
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
    this.log = (options.logger ?? silentLogger).child({ component: 'goal', nodeId: options.nodeId });
    this.judge = options.judge ?? new GoalJudge({ pool: options.pool, logger: this.log, now: this.now });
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

    const strictness = normalizeStrictness(input.strictness ?? config.strictness);
    const maxRounds = clampInt(input.maxRounds ?? config.maxRounds, 1, 10, config.maxRounds);
    const snapshot: GoalConfig = {
      ...config,
      judge: { ...config.judge },
      strictness,
      maxRounds,
    };
    const threshold = resolveThreshold(snapshot);

    const record = this.dao.create({
      sessionId,
      goal: goalText,
      status: 'pending',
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
      strictness,
      threshold,
      maxRounds,
    });

    this.trackRun(record.id, this.run(record, run));

    return this.toView(record);
  }

  /** 用户中途补充内容：不打断当前轮，下一轮注入。 */
  supplement(goalId: string, text: string): GoalView {
    const record = this.requireGoal(goalId);
    if (isTerminalGoalStatus(record.status)) throw new Error('GOAL_FINISHED');
    const addition = String(text ?? '').trim();
    if (!addition) throw new Error('GOAL_SUPPLEMENT_EMPTY');
    const merged = record.supplement
      ? `${record.supplement}\n${addition}`.slice(0, MAX_SUPPLEMENT_CHARS)
      : addition.slice(0, MAX_SUPPLEMENT_CHARS);
    const updated = this.dao.update(record.id, { supplement: merged });
    if (!updated) throw new Error('GOAL_NOT_FOUND');
    this.appendSystemMessage(updated, `📝 已记录补充（将在下一轮纳入）：${addition.slice(0, 600)}`);
    this.emit('supplement', updated, { reason: addition.slice(0, 600) });
    return this.toView(updated);
  }

  async cancel(goalId: string, reason = 'cancelled by user'): Promise<GoalView> {
    const record = this.dao.get(goalId);
    if (!record) throw new Error('GOAL_NOT_FOUND');
    if (isTerminalGoalStatus(record.status)) return this.toView(record);

    const run = this.runs.get(goalId);
    if (run) run.cancelled = true;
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
    const updated = this.dao.update(goalId, {
      status: 'pending',
      error: undefined,
      finishedAt: undefined,
      consecutiveErrors: 0,
      maxRounds: nextMax,
      configSnapshot: { ...record.configSnapshot, maxRounds: nextMax },
    });
    if (!updated) throw new Error('GOAL_NOT_FOUND');
    const run: GoalRun = { goalId, cancelled: false };
    this.runs.set(goalId, run);
    this.appendSystemMessage(updated, `▶️ 目标继续执行（从第 ${updated.round + 1} 轮开始）。`);
    this.emit('started', updated);
    this.trackRun(goalId, this.run(updated, run));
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

    try {
      while (current.round < current.maxRounds) {
        if (run.cancelled || this.stopped) return;
        const config = current.configSnapshot;
        if (this.now() - startedAt > config.maxDurationMs) {
          stopReason = 'max_duration';
          break;
        }

        const round = current.round + 1;
        current = this.dao.update(current.id, { status: 'running', round, error: undefined }) ?? current;
        this.emit('round', current, { round });
        this.log.info('goal round started', { goalId: current.id, round, maxRounds: current.maxRounds });

        const prompt = buildWorkerPrompt({
          goal: current.goal,
          supplement: current.supplement,
          round,
          threshold: current.threshold,
          lastVerdict,
        });

        const roundRecord = this.dao.addRound({
          goalId: current.id,
          round,
          prompt,
          startedAt: this.now(),
        });

        let text = '';
        let evidence: GoalToolEvidence[] = [];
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
          if (!current.workerTarget && current.configSnapshot.pinWorker) {
            const target = targetOfDecision(result.decision);
            if (target) {
              current = this.dao.update(current.id, { workerTarget: target }) ?? current;
            }
          }
          current = this.dao.update(current.id, { consecutiveErrors: 0 }) ?? current;
          this.dao.updateRound(roundRecord.id, {
            turnId: result.turnId,
            result: text,
            evidence,
            finishedAt: this.now(),
          });
        } catch (error) {
          const message = (error as Error).message || 'round failed';
          this.dao.updateRound(roundRecord.id, {
            error: message,
            finishedAt: this.now(),
          });
          current = this.dao.update(current.id, {
            consecutiveErrors: current.consecutiveErrors + 1,
            error: message,
          }) ?? current;
          this.log.warn('goal round failed', {
            ...errorFields(error),
            goalId: current.id,
            round,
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
          continue;
        }

        if (!text.trim()) {
          this.appendSystemMessage(current, `⚠️ 第 ${round} 轮没有产生有效文本结果。`);
        }

        current = this.dao.update(current.id, { status: 'judging' }) ?? current;
        this.emit('judging', current, { round });

        let verdict: GoalVerdict;
        try {
          const judged = await this.judge.evaluate({
            goalId: current.id,
            round,
            goal: current.goal,
            supplement: current.supplement,
            result: text,
            evidence,
            executor: current.workerTarget,
            lastVerdict,
            strictness: current.strictness,
            threshold: current.threshold,
            config: current.configSnapshot.judge,
          });
          verdict = { ...judged.verdict, passed: judged.verdict.score >= current.threshold };
          this.log.info('goal round judged', {
            goalId: current.id,
            round,
            score: verdict.score,
            threshold: current.threshold,
            passed: verdict.passed,
            attempts: judged.attempts,
          });
        } catch (error) {
          verdict = judgeFailureVerdict((error as Error).message || 'judge failed');
          this.log.warn('goal judge failed', { ...errorFields(error), goalId: current.id, round });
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
          if (current.configSnapshot.onJudgeError === 'fail') {
            stopReason = 'judge_error';
            break;
          }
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

      const judgeFailed = stopReason === 'judge_error' && current.configSnapshot.onJudgeError === 'fail';
      const finalStatus: GoalStatus = judgeFailed
        || (current.configSnapshot.onExhausted === 'fail' && best.score < current.threshold)
        ? 'failed'
        : 'exhausted';
      await this.finish(current, finalStatus, best, lastVerdict, current.round, stopReason);
    } finally {
      this.runs.delete(record.id);
    }
  }

  private async executeRound(
    goal: GoalRecord,
    prompt: string,
  ): Promise<{ text: string; evidence: GoalToolEvidence[]; decision: RouteDecision; turnId: string }> {
    const config = goal.configSnapshot;
    const turnId = randomUUID();
    const evidence: GoalToolEvidence[] = [];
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
      });
      if (decision.kind === 'user') {
        throw new Error(`NO_ROUTE: ${decision.reason || 'no agent available'}`);
      }
      const text = await this.sessions.waitForCompletion(goal.sessionId, config.roundTimeoutMs);
      return { text, evidence, decision, turnId };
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

  private async finish(
    record: GoalRecord,
    status: 'passed' | 'exhausted' | 'failed',
    best: { score: number; round: number; text: string },
    verdict: GoalVerdict | undefined,
    round: number,
    stopReason?: string,
  ): Promise<void> {
    const fresh = this.dao.get(record.id);
    if (!fresh || fresh.status === 'cancelled' || fresh.status === 'interrupted') return;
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
    this.appendSystemMessage(goal, goalFinalMessage({
      status,
      bestScore: best.score,
      bestRound: best.round,
      round,
      maxRounds: config.maxRounds,
      threshold: record.threshold,
      reason: stopReason,
    }));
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

  private toView(record: GoalRecord): GoalView {
    return {
      id: record.id,
      sessionId: record.sessionId,
      goal: record.goal,
      supplement: record.supplement,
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
    extra: { round?: number; verdict?: GoalVerdict; message?: GoalSystemMessage; reason?: string } = {},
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
