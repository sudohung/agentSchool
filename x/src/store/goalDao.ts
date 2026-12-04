import { randomUUID } from 'node:crypto';
import type { Database } from './db';
import {
  GOAL_ACTIVE_STATUSES,
  type GoalDimension,
  type GoalConfig,
  type GoalListFilter,
  type GoalRecord,
  type GoalRoundRecord,
  type GoalStatus,
  type GoalStrictness,
  type GoalToolEvidence,
  type GoalVerdict,
} from '../goal/goalTypes';

const ACTIVE_SQL = GOAL_ACTIVE_STATUSES.map((status) => `'${status}'`).join(',');

function parseJson<T>(value: unknown): T | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

function toJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function mapGoal(row: Record<string, unknown>): GoalRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    goal: String(row.goal),
    supplement: String(row.supplement ?? ''),
    status: String(row.status) as GoalStatus,
    round: Number(row.round ?? 0),
    maxRounds: Number(row.max_rounds ?? 1),
    strictness: Number(row.strictness ?? 3) as GoalStrictness,
    threshold: Number(row.threshold ?? 80),
    workerTarget: row.worker_target ? String(row.worker_target) : undefined,
    bestScore: Number(row.best_score ?? -1),
    bestRound: Number(row.best_round ?? 0),
    bestText: row.best_text ? String(row.best_text) : undefined,
    lastVerdict: parseJson<GoalVerdict>(row.last_verdict),
    configSnapshot: parseJson<GoalConfig>(row.config_snapshot) as GoalConfig,
    consecutiveErrors: Number(row.consecutive_errors ?? 0),
    error: row.error ? String(row.error) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt: row.finished_at ? Number(row.finished_at) : undefined,
  };
}

function mapRound(row: Record<string, unknown>): GoalRoundRecord {
  return {
    id: String(row.id),
    goalId: String(row.goal_id),
    round: Number(row.round),
    turnId: row.turn_id ? String(row.turn_id) : undefined,
    prompt: row.prompt ? String(row.prompt) : undefined,
    result: row.result ? String(row.result) : undefined,
    evidence: parseJson<GoalToolEvidence[]>(row.evidence),
    score: row.score === null || row.score === undefined ? undefined : Number(row.score),
    passed: row.passed === null || row.passed === undefined ? undefined : Boolean(row.passed),
    dimensions: parseJson<Record<GoalDimension, number>>(row.dimensions),
    verdict: parseJson<GoalVerdict>(row.verdict),
    error: row.error ? String(row.error) : undefined,
    startedAt: row.started_at ? Number(row.started_at) : undefined,
    finishedAt: row.finished_at ? Number(row.finished_at) : undefined,
  };
}

/** 目标与轮次的持久层（x.db）。 */
export class GoalDao {
  constructor(private readonly db: Database) {}

  create(input: {
    id?: string;
    sessionId: string;
    goal: string;
    status: GoalStatus;
    maxRounds: number;
    strictness: GoalStrictness;
    threshold: number;
    configSnapshot: GoalConfig;
    createdAt?: number;
  }): GoalRecord {
    const now = input.createdAt ?? Date.now();
    const record: GoalRecord = {
      id: input.id ?? `g_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      sessionId: input.sessionId,
      goal: input.goal,
      supplement: '',
      status: input.status,
      round: 0,
      maxRounds: input.maxRounds,
      strictness: input.strictness,
      threshold: input.threshold,
      bestScore: -1,
      bestRound: 0,
      configSnapshot: input.configSnapshot,
      consecutiveErrors: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO goal_tasks
          (id, session_id, goal, supplement, status, round, max_rounds, strictness, threshold,
           worker_target, best_score, best_round, best_text, last_verdict, config_snapshot,
           consecutive_errors, error, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.sessionId,
        record.goal,
        record.supplement,
        record.status,
        record.round,
        record.maxRounds,
        record.strictness,
        record.threshold,
        null,
        record.bestScore,
        record.bestRound,
        null,
        null,
        JSON.stringify(record.configSnapshot),
        record.consecutiveErrors,
        null,
        record.createdAt,
        record.updatedAt,
        null,
      );
    return record;
  }

  get(id: string): GoalRecord | undefined {
    const row = this.db.prepare('SELECT * FROM goal_tasks WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? mapGoal(row) : undefined;
  }

  /** 指定会话当前的活跃目标（同会话最多一个，由部分唯一索引保证）。 */
  getActiveBySession(sessionId: string): GoalRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM goal_tasks WHERE session_id=? AND status IN (${ACTIVE_SQL}) ORDER BY created_at DESC LIMIT 1`)
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? mapGoal(row) : undefined;
  }

  /** 会话最近更新的目标（用于刷新后展示刚继续/刚结束的目标）。 */
  getLatestUpdatedBySession(sessionId: string): GoalRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM goal_tasks WHERE session_id=? ORDER BY updated_at DESC, created_at DESC LIMIT 1')
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? mapGoal(row) : undefined;
  }

  /** 同一会话内短时间重复提交相同目标时复用已有记录。 */
  findRecentDuplicate(sessionId: string, goal: string, since: number): GoalRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM goal_tasks
         WHERE session_id=? AND goal=? AND created_at>=? AND status IN (${ACTIVE_SQL})
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId, goal, since) as Record<string, unknown> | undefined;
    return row ? mapGoal(row) : undefined;
  }

  list(filter: GoalListFilter = {}): GoalRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.sessionId) {
      where.push('session_id=?');
      params.push(filter.sessionId);
    }
    if (filter.status) {
      where.push('status=?');
      params.push(filter.status);
    }
    if (filter.activeOnly) {
      where.push(`status IN (${ACTIVE_SQL})`);
    }
    const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
    const sql = `SELECT * FROM goal_tasks${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(mapGoal);
  }

  update(id: string, patch: Partial<Omit<GoalRecord, 'id' | 'sessionId' | 'createdAt'>>): GoalRecord | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const next: GoalRecord = {
      ...current,
      ...patch,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.db
      .prepare(
        `UPDATE goal_tasks SET
           goal=?, supplement=?, status=?, round=?, max_rounds=?, strictness=?, threshold=?,
           worker_target=?, best_score=?, best_round=?, best_text=?, last_verdict=?, config_snapshot=?,
           consecutive_errors=?, error=?, updated_at=?, finished_at=?
         WHERE id=?`,
      )
      .run(
        next.goal,
        next.supplement,
        next.status,
        next.round,
        next.maxRounds,
        next.strictness,
        next.threshold,
        next.workerTarget ?? null,
        next.bestScore,
        next.bestRound,
        next.bestText ?? null,
        toJson(next.lastVerdict),
        JSON.stringify(next.configSnapshot),
        next.consecutiveErrors,
        next.error ?? null,
        next.updatedAt,
        next.finishedAt ?? null,
        id,
      );
    return next;
  }

  /** 节点重启：把所有活跃目标标记为 interrupted，返回被标记的记录。 */
  markActiveInterrupted(now = Date.now(), reason = 'X node restarted'): GoalRecord[] {
    const active = this.db
      .prepare(`SELECT * FROM goal_tasks WHERE status IN (${ACTIVE_SQL})`)
      .all() as Record<string, unknown>[];
    if (active.length === 0) return [];
    const update = this.db.prepare(
      `UPDATE goal_tasks SET status='interrupted', error=?, updated_at=?, finished_at=? WHERE id=?`,
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of active) update.run(reason, now, now, String(row.id));
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    return active.map((row) => mapGoal({ ...row, status: 'interrupted', error: reason, updated_at: now, finished_at: now }));
  }

  /** 会话删除时级联删除目标与轮次。 */
  deleteBySession(sessionId: string): number {
    const result = this.db
      .prepare('DELETE FROM goal_tasks WHERE session_id=?')
      .run(sessionId);
    this.db
      .prepare('DELETE FROM goal_rounds WHERE goal_id NOT IN (SELECT id FROM goal_tasks)')
      .run();
    return Number(result.changes ?? 0);
  }

  addRound(input: {
    goalId: string;
    round: number;
    turnId?: string;
    prompt?: string;
    startedAt?: number;
  }): GoalRoundRecord {
    const record: GoalRoundRecord = {
      id: `gr_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      goalId: input.goalId,
      round: input.round,
      turnId: input.turnId,
      prompt: input.prompt,
      startedAt: input.startedAt ?? Date.now(),
    };
    this.db
      .prepare(
        `INSERT OR REPLACE INTO goal_rounds
          (id, goal_id, round, turn_id, prompt, result, evidence, score, passed, dimensions, verdict, error, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.goalId,
        record.round,
        record.turnId ?? null,
        record.prompt ?? null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        record.startedAt ?? Date.now(),
        null,
      );
    return record;
  }

  updateRound(id: string, patch: Partial<Omit<GoalRoundRecord, 'id' | 'goalId' | 'round'>>): GoalRoundRecord | undefined {
    const row = this.db.prepare('SELECT * FROM goal_rounds WHERE id=?').get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const current = mapRound(row);
    const next: GoalRoundRecord = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE goal_rounds SET
           turn_id=?, prompt=?, result=?, evidence=?, score=?, passed=?, dimensions=?, verdict=?, error=?,
           started_at=?, finished_at=?
         WHERE id=?`,
      )
      .run(
        next.turnId ?? null,
        next.prompt ?? null,
        next.result ?? null,
        toJson(next.evidence),
        next.score ?? null,
        next.passed === undefined ? null : (next.passed ? 1 : 0),
        toJson(next.dimensions),
        toJson(next.verdict),
        next.error ?? null,
        next.startedAt ?? null,
        next.finishedAt ?? null,
        id,
      );
    return next;
  }

  listRounds(goalId: string): GoalRoundRecord[] {
    return (this.db
      .prepare('SELECT * FROM goal_rounds WHERE goal_id=? ORDER BY round ASC')
      .all(goalId) as Record<string, unknown>[]).map(mapRound);
  }

  getRound(goalId: string, round: number): GoalRoundRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM goal_rounds WHERE goal_id=? AND round=?')
      .get(goalId, round) as Record<string, unknown> | undefined;
    return row ? mapRound(row) : undefined;
  }
}
