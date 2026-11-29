import { createHash, randomUUID } from 'node:crypto';
import type { Database } from './db';

export interface TurnOutputPartInput {
  sessionId: string;
  turnId: string;
  messageId: string;
  partId: string;
  kind: 'text' | 'reasoning' | string;
  ordinal: number;
  text: string;
  status?: 'streaming' | 'done' | 'error' | 'cancelled';
}

export interface TurnOutputPartRecord {
  id: string;
  sessionId: string;
  turnId: string;
  messageId: string;
  partId: string;
  kind: string;
  ordinal: number;
  text?: string;
  textHash?: string;
  status: string;
  textClearedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface TurnOutputRecord {
  turnId: string;
  sessionId: string;
  status: string;
  text: string;
  reasoning?: string;
  textHash?: string;
  partCount: number;
  finalMessageId?: string;
  sourceMessageIds?: string[];
  finalizedAt?: number;
  partsClearedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface TurnOutputFinalizeInput {
  sessionId: string;
  turnId: string;
  text: string;
  status: string;
  reasoning?: string;
  finalMessageId?: string;
  sourceMessageIds?: string[];
}

export class TurnOutputStore {
  constructor(private readonly db: Database) {}

  upsertPart(input: TurnOutputPartInput): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO turn_output_parts
          (id, session_id, turn_id, message_id, part_id, kind, ordinal, text, text_hash, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, turn_id, message_id, part_id, kind) DO UPDATE SET
           text=excluded.text,
           text_hash=excluded.text_hash,
           status=excluded.status,
           updated_at=excluded.updated_at`,
      )
      .run(
        randomUUID(),
        input.sessionId,
        input.turnId,
        input.messageId,
        input.partId,
        input.kind,
        input.ordinal,
        input.text,
        sha256Hex(input.text),
        input.status ?? 'streaming',
        now,
        now,
      );
  }

  finalize(input: TurnOutputFinalizeInput): TurnOutputRecord {
    const now = Date.now();
    const current = this.get(input.turnId);
    const currentText = current?.text ?? '';
    const nextText = input.text.length >= currentText.length ? input.text : currentText;
    const sourceMessageIds = unique([
      ...(current?.sourceMessageIds ?? []),
      ...(input.sourceMessageIds ?? []),
    ]);
    const partCount = this.countTextParts(input.turnId);
    const record: TurnOutputRecord = {
      turnId: input.turnId,
      sessionId: input.sessionId,
      status: input.status,
      text: nextText,
      reasoning: input.reasoning ?? current?.reasoning,
      textHash: sha256Hex(nextText),
      partCount,
      finalMessageId: input.finalMessageId ?? current?.finalMessageId,
      sourceMessageIds,
      finalizedAt: now,
      partsClearedAt: current?.partsClearedAt,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    };
    this.db.prepare('UPDATE turn_output_parts SET status=?, updated_at=? WHERE turn_id=?').run(input.status, now, input.turnId);
    this.db
      .prepare(
        `INSERT INTO turn_outputs
          (turn_id, session_id, status, text, reasoning, text_hash, part_count, final_message_id, source_message_ids, finalized_at, parts_cleared_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(turn_id) DO UPDATE SET
           status=excluded.status,
           text=CASE WHEN length(excluded.text) >= length(turn_outputs.text) THEN excluded.text ELSE turn_outputs.text END,
           reasoning=COALESCE(excluded.reasoning, turn_outputs.reasoning),
           text_hash=CASE WHEN length(excluded.text) >= length(turn_outputs.text) THEN excluded.text_hash ELSE turn_outputs.text_hash END,
           part_count=excluded.part_count,
           final_message_id=COALESCE(excluded.final_message_id, turn_outputs.final_message_id),
           source_message_ids=excluded.source_message_ids,
           finalized_at=excluded.finalized_at,
           updated_at=excluded.updated_at`,
      )
      .run(
        record.turnId,
        record.sessionId,
        record.status,
        record.text,
        record.reasoning ?? null,
        record.textHash ?? null,
        record.partCount,
        record.finalMessageId ?? null,
        record.sourceMessageIds?.length ? JSON.stringify(record.sourceMessageIds) : null,
        record.finalizedAt ?? null,
        record.partsClearedAt ?? null,
        record.createdAt,
        record.updatedAt,
      );
    return this.get(input.turnId) ?? record;
  }

  get(turnId: string): TurnOutputRecord | undefined {
    const row = this.db.prepare('SELECT * FROM turn_outputs WHERE turn_id = ?').get(turnId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapOutput(row) : undefined;
  }

  listParts(turnId: string): TurnOutputPartRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM turn_output_parts WHERE turn_id = ? ORDER BY ordinal ASC, created_at ASC')
      .all(turnId) as Record<string, unknown>[];
    return rows.map(mapPart);
  }

  listCleanupCandidates(now: number, delayMs: number, limit: number): TurnOutputRecord[] {
    const rows = this.db
      .prepare(
        `SELECT o.*
         FROM turn_outputs o
         WHERE o.status IN ('done','error','cancelled','interrupted')
           AND o.finalized_at IS NOT NULL
           AND o.finalized_at <= ?
           AND o.parts_cleared_at IS NULL
           AND EXISTS (
             SELECT 1 FROM turn_output_parts p
             WHERE p.turn_id = o.turn_id AND p.text IS NOT NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM turn_output_parts p
             WHERE p.turn_id = o.turn_id AND p.status = 'streaming'
           )
         ORDER BY o.finalized_at ASC
         LIMIT ?`,
      )
      .all(now - delayMs, limit) as Record<string, unknown>[];
    return rows.map(mapOutput);
  }

  clearParts(turnId: string, now = Date.now()): number {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db
        .prepare(
          `UPDATE turn_output_parts
           SET text = NULL, text_cleared_at = ?, updated_at = ?
           WHERE turn_id = ? AND text IS NOT NULL`,
        )
        .run(now, now, turnId);
      this.db
        .prepare('UPDATE turn_outputs SET parts_cleared_at = ?, updated_at = ? WHERE turn_id = ?')
        .run(now, now, turnId);
      this.db.exec('COMMIT');
      return Number(result.changes ?? 0);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  deleteBySession(sessionId: string): void {
    this.db.prepare('DELETE FROM turn_output_parts WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM turn_outputs WHERE session_id = ?').run(sessionId);
  }

  hasTextParts(turnId: string): boolean {
    return this.countTextParts(turnId) > 0;
  }

  private countTextParts(turnId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM turn_output_parts WHERE turn_id = ? AND kind = 'text'")
      .get(turnId) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function mapPart(row: Record<string, unknown>): TurnOutputPartRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    turnId: String(row.turn_id),
    messageId: String(row.message_id),
    partId: String(row.part_id),
    kind: String(row.kind),
    ordinal: Number(row.ordinal ?? 0),
    text: row.text === null || row.text === undefined ? undefined : String(row.text),
    textHash: row.text_hash ? String(row.text_hash) : undefined,
    status: String(row.status ?? 'streaming'),
    textClearedAt: row.text_cleared_at ? Number(row.text_cleared_at) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapOutput(row: Record<string, unknown>): TurnOutputRecord {
  return {
    turnId: String(row.turn_id),
    sessionId: String(row.session_id),
    status: String(row.status ?? 'streaming'),
    text: String(row.text ?? ''),
    reasoning: row.reasoning ? String(row.reasoning) : undefined,
    textHash: row.text_hash ? String(row.text_hash) : undefined,
    partCount: Number(row.part_count ?? 0),
    finalMessageId: row.final_message_id ? String(row.final_message_id) : undefined,
    sourceMessageIds: row.source_message_ids
      ? (JSON.parse(String(row.source_message_ids)) as string[])
      : undefined,
    finalizedAt: row.finalized_at ? Number(row.finalized_at) : undefined,
    partsClearedAt: row.parts_cleared_at ? Number(row.parts_cleared_at) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
