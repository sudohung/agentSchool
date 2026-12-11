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
  source TEXT NOT NULL,
  peer_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  endpoint_id TEXT,
  node_id TEXT,
  tags TEXT NOT NULL,
  model TEXT,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (source, peer_id, agent_id)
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
  updated_at INTEGER NOT NULL,
  channel TEXT NOT NULL DEFAULT 'web',
  external_ref TEXT,
  profile_id TEXT,
  agent_session_id TEXT,
  queue_state TEXT NOT NULL DEFAULT 'idle',
  turn_id TEXT,
  origin TEXT,
  depth INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_external ON sessions (channel, external_ref);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);
CREATE INDEX IF NOT EXISTS idx_sessions_peer_remote ON sessions (peer_id, remote_session_id);

CREATE TABLE IF NOT EXISTS session_bindings (
  id             TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL,
  executor_key   TEXT NOT NULL,
  provider       TEXT NOT NULL,
  node_id        TEXT,
  agent_id       TEXT NOT NULL,
  state          TEXT NOT NULL,
  generation     INTEGER NOT NULL DEFAULT 1,
  remote_ref     TEXT,
  resume_token   TEXT,
  profile_id     TEXT,
  replay_cursor  INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT,
  last_used_at   INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (session_id, executor_key)
);
CREATE INDEX IF NOT EXISTS idx_bindings_session_state ON session_bindings (session_id, state);
CREATE INDEX IF NOT EXISTS idx_bindings_state_lru ON session_bindings (state, last_used_at);
CREATE INDEX IF NOT EXISTS idx_bindings_peer ON session_bindings (provider, node_id, state);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  prompt_id TEXT,
  anchor_message_id TEXT,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns (session_id, started_at);

CREATE TABLE IF NOT EXISTS turn_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_events_turn ON turn_events (session_id, turn_id, seq);

CREATE TABLE IF NOT EXISTS peer_outbox (
  id TEXT PRIMARY KEY,
  peer_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  acked_at INTEGER,
  UNIQUE (peer_id, session_id, turn_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_peer_outbox_pending ON peer_outbox (peer_id, status, seq);

CREATE TABLE IF NOT EXISTS peer_inbox (
  peer_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  result TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (peer_id, kind, key)
);

CREATE TABLE IF NOT EXISTS peer_descriptors (
  peer_id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  hash TEXT NOT NULL,
  descriptor TEXT NOT NULL,
  status TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_ack_watermark (
  peer_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  last_acked_seq INTEGER NOT NULL,
  PRIMARY KEY (peer_id, session_id, turn_id)
);

CREATE INDEX IF NOT EXISTS idx_peer_outbox_ack ON peer_outbox (peer_id, session_id, turn_id, seq);
CREATE INDEX IF NOT EXISTS idx_peer_outbox_pending_seq ON peer_outbox (peer_id, seq) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_peer_outbox_acked ON peer_outbox (status, acked_at);

CREATE TABLE IF NOT EXISTS peer_inbound_seq (
  peer_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (peer_id, session_id, turn_id)
);

CREATE TABLE IF NOT EXISTS pending_interactions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  peer_id TEXT,
  turn_id TEXT,
  channel TEXT NOT NULL,
  kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'local',
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  resolved_at INTEGER,
  UNIQUE (session_id, kind, external_id)
);
CREATE INDEX IF NOT EXISTS idx_pending_interactions_session ON pending_interactions (session_id, status);
CREATE INDEX IF NOT EXISTS idx_pending_interactions_active ON pending_interactions (status, created_at);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'done',
  turn_id TEXT,
  source_message_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages (session_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_session_turn ON messages (session_id, turn_id, seq);

CREATE TABLE IF NOT EXISTS turn_output_parts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  part_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  text TEXT,
  text_hash TEXT,
  status TEXT NOT NULL DEFAULT 'streaming',
  text_cleared_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(session_id, turn_id, message_id, part_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_turn_output_parts_turn ON turn_output_parts(session_id, turn_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_turn_output_parts_cleanup ON turn_output_parts(turn_id, text_cleared_at);

CREATE TABLE IF NOT EXISTS turn_outputs (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  reasoning TEXT,
  text_hash TEXT,
  part_count INTEGER NOT NULL DEFAULT 0,
  final_message_id TEXT,
  source_message_ids TEXT,
  finalized_at INTEGER,
  parts_cleared_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_outputs_session ON turn_outputs(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_turn_outputs_cleanup ON turn_outputs(status, finalized_at);
CREATE TABLE IF NOT EXISTS pending_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_session ON pending_events (session_id, delivered, seq);

CREATE TABLE IF NOT EXISTS goal_tasks (
  id                 TEXT PRIMARY KEY,
  session_id         TEXT NOT NULL,
  goal               TEXT NOT NULL,
  supplement         TEXT NOT NULL DEFAULT '',
  mode               TEXT NOT NULL DEFAULT 'direct',
  status             TEXT NOT NULL,
  round              INTEGER NOT NULL DEFAULT 0,
  max_rounds         INTEGER NOT NULL,
  strictness         INTEGER NOT NULL,
  threshold          INTEGER NOT NULL,
  worker_target      TEXT,
  best_score         INTEGER NOT NULL DEFAULT -1,
  best_round         INTEGER NOT NULL DEFAULT 0,
  best_text          TEXT,
  last_verdict       TEXT,
  config_snapshot    TEXT NOT NULL,
  current_subgoal_id  TEXT,
  current_subgoal_seq INTEGER NOT NULL DEFAULT 0,
  plan_meta          TEXT,
  consecutive_errors INTEGER NOT NULL DEFAULT 0,
  error              TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  finished_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_goal_session ON goal_tasks (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_goal_status ON goal_tasks (status, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_goal_active_session
  ON goal_tasks (session_id) WHERE status IN ('pending', 'running', 'waiting_input', 'judging');

CREATE TABLE IF NOT EXISTS goal_rounds (
  id           TEXT PRIMARY KEY,
  goal_id      TEXT NOT NULL,
  round        INTEGER NOT NULL,
  subgoal_id   TEXT,
  subgoal_seq  INTEGER,
  turn_id      TEXT,
  prompt       TEXT,
  result       TEXT,
  evidence     TEXT,
  score        INTEGER,
  passed       INTEGER,
  dimensions   TEXT,
  verdict      TEXT,
  error        TEXT,
  started_at   INTEGER,
  finished_at  INTEGER,
  UNIQUE (goal_id, round)
);
CREATE INDEX IF NOT EXISTS idx_goal_round ON goal_rounds (goal_id, round);

CREATE TABLE IF NOT EXISTS goal_subgoals (
  id           TEXT PRIMARY KEY,
  goal_id      TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  title        TEXT NOT NULL,
  description  TEXT NOT NULL,
  acceptance   TEXT NOT NULL,
  questions    TEXT NOT NULL,
  answers      TEXT NOT NULL DEFAULT '{}',
  notes        TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL,
  rounds       INTEGER NOT NULL DEFAULT 0,
  max_rounds   INTEGER NOT NULL DEFAULT 3,
  best_score   INTEGER NOT NULL DEFAULT -1,
  best_text    TEXT,
  last_verdict TEXT,
  started_at   INTEGER,
  confirmed_at INTEGER,
  finished_at  INTEGER,
  UNIQUE (goal_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_goal_subgoals ON goal_subgoals (goal_id, seq);

CREATE TABLE IF NOT EXISTS goal_checks (
  id           TEXT PRIMARY KEY,
  goal_id      TEXT NOT NULL,
  round        INTEGER NOT NULL,
  subgoal_id   TEXT,
  subgoal_seq  INTEGER,
  inspector_id TEXT NOT NULL,
  role         TEXT NOT NULL,
  status       TEXT NOT NULL,
  summary      TEXT,
  findings     TEXT,
  score        INTEGER,
  dimensions   TEXT,
  error        TEXT,
  started_at   INTEGER,
  finished_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_goal_checks ON goal_checks (goal_id, round, subgoal_seq);
`;

export function openDatabase(path: string): Database {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  ensureCapabilitiesSchema(db);
  ensureCapabilityEndpointColumns(db);
  ensureColumns(db);
  ensureInteractionSchema(db);
  ensureMessageSchema(db);
  ensureTurnSchema(db);
  ensureOutboxSchema(db);
  ensureBindingBackfill(db);
  ensureGoalSchema(db);
  return db;
}

function ensureGoalSchema(db: Database): void {
  const taskColumns = new Set(
    (db.prepare('PRAGMA table_info(goal_tasks)').all() as Record<string, unknown>[]).map((row) => String(row.name)),
  );
  for (const [name, definition] of [
    ['mode', "TEXT NOT NULL DEFAULT 'direct'"],
    ['current_subgoal_id', 'TEXT'],
    ['current_subgoal_seq', 'INTEGER NOT NULL DEFAULT 0'],
    ['plan_meta', 'TEXT'],
  ] as [string, string][]) {
    if (!taskColumns.has(name)) db.exec(`ALTER TABLE goal_tasks ADD COLUMN ${name} ${definition}`);
  }
  const roundColumns = new Set(
    (db.prepare('PRAGMA table_info(goal_rounds)').all() as Record<string, unknown>[]).map((row) => String(row.name)),
  );
  for (const [name, definition] of [
    ['subgoal_id', 'TEXT'],
    ['subgoal_seq', 'INTEGER'],
  ] as [string, string][]) {
    if (!roundColumns.has(name)) db.exec(`ALTER TABLE goal_rounds ADD COLUMN ${name} ${definition}`);
  }
}

function ensureBindingBackfill(db: Database): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
INSERT OR IGNORE INTO session_bindings
  (id, session_id, executor_key, provider, node_id, agent_id, state, generation,
   remote_ref, resume_token, profile_id, replay_cursor, last_used_at, created_at, updated_at)
SELECT
  lower(hex(randomblob(16))),
  s.id,
  'opencode|' || s.owner_node || '|' || s.profile_id,
  'opencode',
  s.owner_node,
  s.profile_id,
  CASE WHEN s.status IN ('done','error','cancelled','interrupted','frozen') THEN 'idle' ELSE 'active' END,
  1,
  s.agent_session_id,
  NULL,
  s.profile_id,
  COALESCE((SELECT MAX(m.seq) FROM messages m WHERE m.session_id = s.id), 0),
  s.updated_at,
  s.created_at,
  s.updated_at
FROM sessions s
WHERE s.channel <> 'peer'
  AND s.peer_id IS NULL
  AND s.profile_id IS NOT NULL;
`);

    db.exec(`
INSERT OR IGNORE INTO session_bindings
  (id, session_id, executor_key, provider, node_id, agent_id, state, generation,
   remote_ref, resume_token, profile_id, replay_cursor, last_used_at, created_at, updated_at)
SELECT
  lower(hex(randomblob(16))),
  s.id,
  'xpeer|' || s.peer_id || '|' || COALESCE(s.remote_agent_id, s.remote_profile_id, 'unknown'),
  'xpeer',
  s.peer_id,
  COALESCE(s.remote_agent_id, s.remote_profile_id, 'unknown'),
  'parked',
  1,
  s.remote_session_id,
  '{"peerId":"' || s.peer_id || '"}',
  s.remote_profile_id,
  COALESCE((SELECT MAX(m.seq) FROM messages m WHERE m.session_id = s.id), 0),
  s.updated_at,
  s.created_at,
  s.updated_at
FROM sessions s
WHERE s.channel <> 'peer'
  AND s.peer_id IS NOT NULL
  AND s.remote_session_id IS NOT NULL;
`);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failures
    }
    throw error;
  }
}

function ensureCapabilitiesSchema(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(capabilities)').all() as Record<string, unknown>[];
  const primary = columns.filter((column) => Number(column.pk) > 0).map((column) => String(column.name));
  if (primary.length === 3 && primary.includes('source') && primary.includes('peer_id') && primary.includes('agent_id')) {
    return;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
CREATE TABLE capabilities_migrate (
  source TEXT NOT NULL,
  peer_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  tags TEXT NOT NULL,
  model TEXT,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (source, peer_id, agent_id)
);`);
    db.exec(`
INSERT OR REPLACE INTO capabilities_migrate
  (source, peer_id, agent_id, instance_id, tags, model, max_concurrency, status, version)
SELECT source, COALESCE(peer_id, ''), agent_id, instance_id, tags, model, max_concurrency, status, version
FROM capabilities;`);
    db.exec('DROP TABLE capabilities');
    db.exec('ALTER TABLE capabilities_migrate RENAME TO capabilities');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

function ensureCapabilityEndpointColumns(db: Database): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(capabilities)').all() as Record<string, unknown>[]).map((row) => String(row.name)),
  );
  const additions: [string, string][] = [
    ['endpoint_id', 'TEXT'],
    ['node_id', 'TEXT'],
  ];
  for (const [name, definition] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE capabilities ADD COLUMN ${name} ${definition}`);
    }
  }
}

function ensureInteractionSchema(db: Database): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(pending_interactions)').all() as Record<string, unknown>[]).map((row) => String(row.name)),
  );
  const additions: [string, string][] = [
    ['peer_id', 'TEXT'],
    ['turn_id', 'TEXT'],
    ['binding_id', 'TEXT'],
    ['source', "TEXT NOT NULL DEFAULT 'local'"],
    ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_error', 'TEXT'],
    ['resolved_at', 'INTEGER'],
  ];
  for (const [name, definition] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE pending_interactions ADD COLUMN ${name} ${definition}`);
    }
  }
  db.prepare(
    `DELETE FROM pending_interactions
     WHERE rowid NOT IN (
       SELECT MIN(rowid) FROM pending_interactions GROUP BY session_id, kind, external_id
     )`,
  ).run();
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_interactions_unique ON pending_interactions (session_id, kind, external_id)');
}

function ensureMessageSchema(db: Database): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(messages)').all() as Record<string, unknown>[]).map((row) => String(row.name)),
  );
  const additions: [string, string][] = [
    ['status', "TEXT NOT NULL DEFAULT 'done'"],
    ['turn_id', 'TEXT'],
    ['source_message_id', 'TEXT'],
    ['updated_at', 'INTEGER'],
  ];
  for (const [name, definition] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${definition}`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_turn ON messages (session_id, turn_id)');
}

function ensureTurnSchema(db: Database): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(turns)').all() as Record<string, unknown>[]).map((row) => String(row.name)),
  );
  if (!columns.has('anchor_message_id')) {
    db.exec('ALTER TABLE turns ADD COLUMN anchor_message_id TEXT');
  }
  if (!columns.has('agent_id')) {
    db.exec('ALTER TABLE turns ADD COLUMN agent_id TEXT');
  }
  for (const [name, definition] of [
    ['agent_key', 'TEXT'],
    ['agent_scope', 'TEXT'],
    ['agent_instance_id', 'TEXT'],
    ['agent_peer_id', 'TEXT'],
    ['agent_peer_name', 'TEXT'],
    ['binding_id', 'TEXT'],
    ['target', 'TEXT'],
  ]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE turns ADD COLUMN ${name} ${definition}`);
  }
}

function ensureOutboxSchema(db: Database): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(peer_outbox)').all() as Record<string, unknown>[]).map((row) => String(row.name)),
  );
  if (!columns.has('binding_id')) {
    db.exec('ALTER TABLE peer_outbox ADD COLUMN binding_id TEXT');
  }
}

function ensureColumns(db: Database): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(sessions)').all() as Record<string, unknown>[]).map((row) => String(row.name)),
  );
  const additions: [string, string][] = [
    ['channel', "TEXT NOT NULL DEFAULT 'web'"],
    ['external_ref', 'TEXT'],
    ['target', 'TEXT'],
    ['remote_agent_id', 'TEXT'],
    ['remote_instance_id', 'TEXT'],
    ['remote_profile_id', 'TEXT'],
    ['profile_id', 'TEXT'],
    ['provider', 'TEXT'],
    ['agent_session_id', 'TEXT'],
    ['queue_state', "TEXT NOT NULL DEFAULT 'idle'"],
    ['turn_id', 'TEXT'],
    ['origin', 'TEXT'],
    ['depth', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [name, definition] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${definition}`);
    }
  }
}

export function closeDatabase(db: Database): void {
  try {
    db.close();
  } catch {
    // already closed
  }
}
