import { createRequire } from 'node:module';

const requireSqlite = createRequire(process.cwd() + '/');
const { DatabaseSync } = requireSqlite('node:sqlite') as typeof import('node:sqlite');

export type Database = import('node:sqlite').DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS peers (
  id TEXT PRIMARY KEY,
  base_url TEXT NOT NULL,
  public_key_fp TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  last_seen INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS capabilities (
  agent_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  tags TEXT NOT NULL,
  model TEXT,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  peer_id TEXT,
  version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  owner_node TEXT NOT NULL,
  peer_id TEXT,
  remote_session_id TEXT,
  title TEXT,
  tags TEXT,
  status TEXT NOT NULL,
  context_state TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages (session_id, seq);
CREATE TABLE IF NOT EXISTS pending_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_session ON pending_events (session_id, delivered, seq);
`;

export function openDatabase(path: string): Database {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

export function closeDatabase(db: Database): void {
  try {
    db.close();
  } catch {
    // already closed
  }
}
