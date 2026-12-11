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
  type GoalSubgoalQuestion,
  type GoalSubgoalRecord,
  type GoalSubgoalView,
  type GoalCheckRecord,
  type GoalToolEvidence,
  type GoalVerdict,
  type SubgoalStatus,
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


function mapSubgoal(row: Record<string, unknown>): GoalSubgoalRecord {
  return {
    id: String(row.id),
    goalId: String(row.goal_id),
    seq: Number(row.seq),
    title: String(row.title ?? ''),
    description: String(row.description ?? ''),
    acceptance: parseJson<string[]>(row.acceptance) ?? [],
    questions: parseJson<GoalSubgoalQuestion[]>(row.questions) ?? [],
    answers: parseJson<Record<string, string>>(row.answers) ?? {},
    notes: String(row.notes ?? ''),
    status: String(row.status) as SubgoalStatus,
    rounds: Number(row.rounds ?? 0),
    maxRounds: Number(row.max_rounds ?? 3),
    bestScore: Number(row.best_score ?? -1),
    bestText: row.best_text ? String(row.best_text) : undefined,
    lastVerdict: parseJson<GoalVerdict>(row.last_verdict),
    startedAt: row.started_at ? Number(row.started_at) : undefined,
    confirmedAt: row.confirmed_at ? Number(row.confirmed_at) : undefined,
    finishedAt: row.finished_at ? Number(row.finished_at) : undefined,
  };
}

function mapGoal(row: Record<string, unknown>): GoalRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    goal: String(row.goal),
    supplement: String(row.supplement ?? ''),
    mode: (row.mode === 'subgoals' ? 'subgoals' : 'direct') as GoalRecord['mode'],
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
    currentSubgoalId: row.current_subgoal_id ? String(row.current_subgoal_id) : undefined,
    currentSubgoalSeq: Number(row.current_subgoal_seq ?? 0),
    planMeta: row.plan_meta ? String(row.plan_meta) : undefined,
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
    subgoalId: row.subgoal_id ? String(row.subgoal_id) : undefined,
    subgoalSeq: row.subgoal_seq === null || row.subgoal_seq === undefined ? undefined : Number(row.subgoal_seq),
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

function mapCheck(row: Record<string, unknown>): GoalCheckRecord {
  return {
    id: String(row.id),
    goalId: String(row.goal_id),
    round: Number(row.round),
    subgoalId: row.subgoal_id ? String(row.subgoal_id) : undefined,
    subgoalSeq: row.subgoal_seq === null || row.subgoal_seq === undefined ? undefined : Number(row.subgoal_seq),
    inspectorId: String(row.inspector_id),
    role: row.role === 'lead' ? 'lead' : 'member',
    status: (row.status === 'ok' || row.status === 'error' ? row.status : 'skipped') as GoalCheckRecord['status'],
    summary: row.summary ? String(row.summary) : undefined,
    findings: parseJson<GoalCheckRecord['findings']>(row.findings),
    score: row.score === null || row.score === undefined ? undefined : Number(row.score),
    dimensions: parseJson<Record<GoalDimension, number>>(row.dimensions),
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
    mode?: GoalRecord['mode'];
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
      mode: input.mode ?? 'direct',
      status: input.status,
      round: 0,
      maxRounds: input.maxRounds,
      strictness: input.strictness,
      threshold: input.threshold,
      bestScore: -1,
      bestRound: 0,
      configSnapshot: input.configSnapshot,
      currentSubgoalSeq: 0,
      consecutiveErrors: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO goal_tasks
          (id, session_id, goal, supplement, mode, status, round, max_rounds, strictness, threshold,
           worker_target, best_score, best_round, best_text, last_verdict, config_snapshot,
           current_subgoal_id, current_subgoal_seq, plan_meta,
           consecutive_errors, error, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.sessionId,
        record.goal,
        record.supplement,
        record.mode,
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
        null,
        record.currentSubgoalSeq,
        null,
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
           goal=?, supplement=?, mode=?, status=?, round=?, max_rounds=?, strictness=?, threshold=?,
           worker_target=?, best_score=?, best_round=?, best_text=?, last_verdict=?, config_snapshot=?,
           current_subgoal_id=?, current_subgoal_seq=?, plan_meta=?,
           consecutive_errors=?, error=?, updated_at=?, finished_at=?
         WHERE id=?`,
      )
      .run(
        next.goal,
        next.supplement,
        next.mode,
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
        next.currentSubgoalId ?? null,
        next.currentSubgoalSeq,
        next.planMeta ?? null,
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
    subgoalId?: string;
    subgoalSeq?: number;
    turnId?: string;
    prompt?: string;
    startedAt?: number;
  }): GoalRoundRecord {
    const record: GoalRoundRecord = {
      id: `gr_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      goalId: input.goalId,
      round: input.round,
      subgoalId: input.subgoalId,
      subgoalSeq: input.subgoalSeq,
      turnId: input.turnId,
      prompt: input.prompt,
      startedAt: input.startedAt ?? Date.now(),
    };
    this.db
      .prepare(
        `INSERT OR REPLACE INTO goal_rounds
          (id, goal_id, round, subgoal_id, subgoal_seq, turn_id, prompt, result, evidence, score, passed, dimensions, verdict, error, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.goalId,
        record.round,
        record.subgoalId ?? null,
        record.subgoalSeq ?? null,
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
           subgoal_id=?, subgoal_seq=?, turn_id=?, prompt=?, result=?, evidence=?, score=?, passed=?, dimensions=?, verdict=?, error=?,
           started_at=?, finished_at=?
         WHERE id=?`,
      )
      .run(
        next.subgoalId ?? null,
        next.subgoalSeq ?? null,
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

  // ==================== 检查记录 ====================

  insertCheck(input: GoalCheckRecord): GoalCheckRecord {
    this.db
      .prepare(
        `INSERT INTO goal_checks
           (id, goal_id, round, subgoal_id, subgoal_seq, inspector_id, role, status, summary, findings, score, dimensions, error, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status=excluded.status, summary=excluded.summary, findings=excluded.findings,
           score=excluded.score, dimensions=excluded.dimensions, error=excluded.error,
           finished_at=excluded.finished_at`,
      )
      .run(
        input.id,
        input.goalId,
        input.round,
        input.subgoalId ?? null,
        input.subgoalSeq ?? null,
        input.inspectorId,
        input.role,
        input.status,
        input.summary ?? null,
        input.findings ? JSON.stringify(input.findings) : null,
        input.score ?? null,
        input.dimensions ? JSON.stringify(input.dimensions) : null,
        input.error ?? null,
        input.startedAt ?? null,
        input.finishedAt ?? null,
      );
    return input;
  }

  listChecks(goalId: string, round?: number): GoalCheckRecord[] {
    const rows = (round === undefined
      ? this.db.prepare('SELECT * FROM goal_checks WHERE goal_id=? ORDER BY round ASC, role ASC, inspector_id ASC').all(goalId)
      : this.db.prepare('SELECT * FROM goal_checks WHERE goal_id=? AND round=? ORDER BY role ASC, inspector_id ASC').all(goalId, round)) as Record<string, unknown>[];
    return rows.map(mapCheck);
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

  // ==================== 子目标 ====================

  listSubgoals(goalId: string): GoalSubgoalRecord[] {
    return (this.db
      .prepare('SELECT * FROM goal_subgoals WHERE goal_id=? ORDER BY seq ASC')
      .all(goalId) as Record<string, unknown>[]).map(mapSubgoal);
  }

  getSubgoal(id: string): GoalSubgoalRecord | undefined {
    const row = this.db.prepare('SELECT * FROM goal_subgoals WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? mapSubgoal(row) : undefined;
  }

  replaceSubgoals(goalId: string, subgoals: Array<{
    id?: string;
    seq: number;
    title: string;
    description: string;
    acceptance: string[];
    questions: GoalSubgoalQuestion[];
    maxRounds: number;
    status?: SubgoalStatus;
  }>): GoalSubgoalRecord[] {
    this.db.prepare('DELETE FROM goal_subgoals WHERE goal_id=?').run(goalId);
    const insert = this.db.prepare(
      `INSERT INTO goal_subgoals
        (id, goal_id, seq, title, description, acceptance, questions, answers, notes, status,
         rounds, max_rounds, best_score, best_text, last_verdict, started_at, confirmed_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '{}', '', ?, 0, ?, -1, NULL, NULL, NULL, NULL, NULL)`,
    );
    for (const subgoal of subgoals) {
      insert.run(
        subgoal.id ?? `sg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        goalId,
        subgoal.seq,
        subgoal.title,
        subgoal.description,
        JSON.stringify(subgoal.acceptance ?? []),
        JSON.stringify(subgoal.questions ?? []),
        subgoal.status ?? 'draft',
        subgoal.maxRounds,
      );
    }
    return this.listSubgoals(goalId);
  }

  updateSubgoal(id: string, patch: Partial<Omit<GoalSubgoalRecord, 'id' | 'goalId' | 'seq'>>): GoalSubgoalRecord | undefined {
    const current = this.getSubgoal(id);
    if (!current) return undefined;
    const next: GoalSubgoalRecord = { ...current, ...patch };
    this.db.prepare(
      `UPDATE goal_subgoals SET
         title=?, description=?, acceptance=?, questions=?, answers=?, notes=?, status=?,
         rounds=?, max_rounds=?, best_score=?, best_text=?, last_verdict=?,
         started_at=?, confirmed_at=?, finished_at=?
       WHERE id=?`,
    ).run(
      next.title,
      next.description,
      JSON.stringify(next.acceptance),
      JSON.stringify(next.questions),
      JSON.stringify(next.answers),
      next.notes,
      next.status,
      next.rounds,
      next.maxRounds,
      next.bestScore,
      next.bestText ?? null,
      toJson(next.lastVerdict),
      next.startedAt ?? null,
      next.confirmedAt ?? null,
      next.finishedAt ?? null,
      id,
    );
    return next;
  }

  getFirstSubgoalByStatus(goalId: string, statuses: SubgoalStatus[]): GoalSubgoalRecord | undefined {
    if (statuses.length === 0) return undefined;
    const placeholders = statuses.map(() => '?').join(',');
    const row = this.db
      .prepare(`SELECT * FROM goal_subgoals WHERE goal_id=? AND status IN (${placeholders}) ORDER BY seq ASC LIMIT 1`)
      .get(goalId, ...statuses) as Record<string, unknown> | undefined;
    return row ? mapSubgoal(row) : undefined;
  }

  subgoalViews(goalId: string): GoalSubgoalView[] {
    return this.listSubgoals(goalId).map((subgoal) => ({
      ...subgoal,
      roundBudgetLeft: Math.max(0, subgoal.maxRounds - subgoal.rounds),
    }));
  }

  deleteSubgoalsByGoal(goalId: string): void {
    this.db.prepare('DELETE FROM goal_subgoals WHERE goal_id=?').run(goalId);
  }
}
