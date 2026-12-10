import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { reconcileToolEvidence } from '../src/goal/evidenceReconcile';

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (path: string) => SqliteDb;
}

const sqlite = (process as unknown as { getBuiltinModule: (id: string) => SqliteModule }).getBuiltinModule('node:sqlite');
const opened: SqliteDb[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

function createDb(): { dbPath: string; db: SqliteDb } {
  const dir = mkdtempSync(join(tmpdir(), 'x-evidence-'));
  const dbPath = join(dir, 'opencode.db');
  const db = new sqlite.DatabaseSync(dbPath);
  opened.push(db);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY);
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO session (id) VALUES (?)').run('ses_1');
  return { dbPath, db };
}

function insertPart(
  db: SqliteDb,
  id: string,
  createdAt: number,
  data: unknown,
): void {
  db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, 'msg_1', 'ses_1', createdAt, createdAt, JSON.stringify(data));
}

describe('reconcileToolEvidence', () => {
  it('按时间窗读取工具调用并映射状态', async () => {
    const { dbPath, db } = createDb();
    insertPart(db, 'p1', 1500, { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls' }, output: 'a.txt' } });
    insertPart(db, 'p2', 1600, { type: 'tool', tool: 'edit', state: { status: 'error', input: { filePath: 'a.ts' } } });
    insertPart(db, 'p3', 2600, { type: 'tool', tool: 'read', state: { status: 'completed' } });
    insertPart(db, 'p4', 1550, { type: 'text', text: '普通文本' });

    const result = await reconcileToolEvidence({ dbPath, sessionId: 'ses_1', sinceMs: 1000, untilMs: 2000 });

    expect(result.available).toBe(true);
    expect(result.events.map((event) => event.name)).toEqual(['bash', 'edit']);
    expect(result.events[0]).toMatchObject({ toolId: 'p1', state: 'done' });
    expect(result.events[1]).toMatchObject({ toolId: 'p2', state: 'error' });
  });

  it('时间窗内没有调用时返回空数组且 available=true（代表确实没调）', async () => {
    const { dbPath } = createDb();
    const result = await reconcileToolEvidence({ dbPath, sessionId: 'ses_1', sinceMs: 1000, untilMs: 2000 });
    expect(result).toEqual({ available: true, events: [] });
  });

  it('会话不在本地库时判定为不可用', async () => {
    const { dbPath } = createDb();
    const result = await reconcileToolEvidence({ dbPath, sessionId: 'ses_remote', sinceMs: 1000, untilMs: 2000 });
    expect(result.available).toBe(false);
    expect(result.reason).toBe('session-not-local');
  });

  it('库文件缺失时判定为不可用', async () => {
    const result = await reconcileToolEvidence({ dbPath: '/nonexistent/opencode.db', sessionId: 'ses_1' , sinceMs: 0, untilMs: 1 });
    expect(result).toEqual({ available: false, events: [], reason: 'db-not-found' });
  });
});
