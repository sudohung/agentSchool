import { randomUUID } from 'node:crypto';
import type { CapabilityEntry } from '../protocol/types';
import type { Database } from './db';

export interface PeerRecord {
  id: string;
  baseUrl: string;
  publicKeyFp: string;
  status: 'unknown' | 'active' | 'closed';
  lastSeen: number;
}

export interface SessionRecord {
  id: string;
  ownerNode: string;
  peerId?: string;
  remoteSessionId?: string;
  title?: string;
  tags?: string[];
  status: 'routing' | 'running' | 'waiting' | 'done' | 'error' | 'cancelled';
  contextState?: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoredMessage {
  id: string;
  sessionId: string;
  seq: number;
  role: string;
  content: string;
  traceId: string;
  createdAt: number;
}

export interface PendingEventRecord {
  id: string;
  sessionId: string;
  seq: number;
  payload: string;
  delivered: boolean;
  createdAt: number;
}

export class PeerStore {
  constructor(private readonly db: Database) {}

  upsert(peer: PeerRecord): void {
    this.db
      .prepare(
        `INSERT INTO peers (id, base_url, public_key_fp, status, last_seen)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url, public_key_fp=excluded.public_key_fp,
           status=excluded.status, last_seen=excluded.last_seen`,
      )
      .run(peer.id, peer.baseUrl, peer.publicKeyFp, peer.status, peer.lastSeen);
  }

  setStatus(id: string, status: PeerRecord['status'], lastSeen = Date.now()): void {
    this.db.prepare('UPDATE peers SET status = ?, last_seen = ? WHERE id = ?').run(status, lastSeen, id);
  }

  get(id: string): PeerRecord | undefined {
    const row = this.db.prepare('SELECT * FROM peers WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapPeer(row) : undefined;
  }

  list(): PeerRecord[] {
    return (this.db.prepare('SELECT * FROM peers ORDER BY id').all() as Record<string, unknown>[]).map(mapPeer);
  }
}

function mapPeer(row: Record<string, unknown>): PeerRecord {
  return {
    id: String(row.id),
    baseUrl: String(row.base_url),
    publicKeyFp: String(row.public_key_fp),
    status: row.status as PeerRecord['status'],
    lastSeen: Number(row.last_seen),
  };
}

export class CapabilityStore {
  constructor(private readonly db: Database) {}

  replaceSource(source: 'local' | 'peer', entries: CapabilityEntry[], peerId?: string): void {
    const tx = this.db.prepare(
      source === 'local'
        ? 'DELETE FROM capabilities WHERE source = ?'
        : 'DELETE FROM capabilities WHERE source = ? AND peer_id = ?',
    );
    if (source === 'local') {
      tx.run('local');
    } else {
      tx.run('peer', peerId ?? '');
    }
    const insert = this.db.prepare(
      `INSERT INTO capabilities (agent_id, instance_id, tags, model, max_concurrency, status, source, peer_id, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of entries) {
      insert.run(
        entry.agentId,
        entry.instanceId,
        JSON.stringify(entry.tags),
        entry.model ?? null,
        entry.maxConcurrency,
        entry.status,
        entry.source,
        entry.peerId ?? null,
        entry.version,
      );
    }
  }

  removePeer(peerId: string): void {
    this.db.prepare('DELETE FROM capabilities WHERE source = ? AND peer_id = ?').run('peer', peerId);
  }

  list(): CapabilityEntry[] {
    return (this.db.prepare('SELECT * FROM capabilities').all() as Record<string, unknown>[]).map((row) => ({
      agentId: String(row.agent_id),
      instanceId: String(row.instance_id),
      tags: JSON.parse(String(row.tags)) as string[],
      model: row.model ? String(row.model) : undefined,
      maxConcurrency: Number(row.max_concurrency),
      status: row.status as CapabilityEntry['status'],
      source: row.source as CapabilityEntry['source'],
      peerId: row.peer_id ? String(row.peer_id) : undefined,
      version: Number(row.version),
    }));
  }
}

export class SessionStore {
  constructor(private readonly db: Database) {}

  create(input: {
    id?: string;
    ownerNode: string;
    peerId?: string;
    remoteSessionId?: string;
    title?: string;
    tags?: string[];
    status?: SessionRecord['status'];
    contextState?: string;
  }): SessionRecord {
    const now = Date.now();
    const record: SessionRecord = {
      id: input.id ?? randomUUID(),
      ownerNode: input.ownerNode,
      peerId: input.peerId,
      remoteSessionId: input.remoteSessionId,
      title: input.title,
      tags: input.tags,
      status: input.status ?? 'routing',
      contextState: input.contextState,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO sessions (id, owner_node, peer_id, remote_session_id, title, tags, status, context_state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.ownerNode,
        record.peerId ?? null,
        record.remoteSessionId ?? null,
        record.title ?? null,
        record.tags ? JSON.stringify(record.tags) : null,
        record.status,
        record.contextState ?? null,
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  update(id: string, patch: Partial<Omit<SessionRecord, 'id' | 'createdAt'>>): void {
    const current = this.get(id);
    if (!current) {
      throw new Error(`session ${id} not found`);
    }
    const next: SessionRecord = { ...current, ...patch, id, createdAt: current.createdAt, updatedAt: Date.now() };
    this.db
      .prepare(
        `UPDATE sessions SET peer_id=?, remote_session_id=?, title=?, tags=?, status=?, context_state=?, updated_at=?
         WHERE id = ?`,
      )
      .run(
        next.peerId ?? null,
        next.remoteSessionId ?? null,
        next.title ?? null,
        next.tags ? JSON.stringify(next.tags) : null,
        next.status,
        next.contextState ?? null,
        next.updatedAt,
        id,
      );
  }

  get(id: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapSession(row) : undefined;
  }

  list(limit = 50): SessionRecord[] {
    return (this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map(mapSession);
  }
}

function mapSession(row: Record<string, unknown>): SessionRecord {
  return {
    id: String(row.id),
    ownerNode: String(row.owner_node),
    peerId: row.peer_id ? String(row.peer_id) : undefined,
    remoteSessionId: row.remote_session_id ? String(row.remote_session_id) : undefined,
    title: row.title ? String(row.title) : undefined,
    tags: row.tags ? (JSON.parse(String(row.tags)) as string[]) : undefined,
    status: row.status as SessionRecord['status'],
    contextState: row.context_state ? String(row.context_state) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class MessageStore {
  constructor(private readonly db: Database) {}

  append(input: { sessionId: string; role: string; content: string; traceId: string; seq?: number }): StoredMessage {
    const record: StoredMessage = {
      id: randomUUID(),
      sessionId: input.sessionId,
      seq: input.seq ?? this.nextSeq(input.sessionId),
      role: input.role,
      content: input.content,
      traceId: input.traceId,
      createdAt: Date.now(),
    };
    this.db
      .prepare('INSERT INTO messages (id, session_id, seq, role, content, trace_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(record.id, record.sessionId, record.seq, record.role, record.content, record.traceId, record.createdAt);
    return record;
  }

  nextSeq(sessionId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE session_id = ?').get(sessionId) as { seq: number };
    return Number(row.seq) + 1;
  }

  list(sessionId: string, limit = 200): StoredMessage[] {
    return (this.db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC LIMIT ?').all(sessionId, limit) as Record<string, unknown>[]).map(
      (row) => ({
        id: String(row.id),
        sessionId: String(row.session_id),
        seq: Number(row.seq),
        role: String(row.role),
        content: String(row.content),
        traceId: String(row.trace_id),
        createdAt: Number(row.created_at),
      }),
    );
  }
}

export class PendingEventStore {
  constructor(private readonly db: Database) {}

  add(input: { sessionId: string; seq: number; payload: unknown }): string {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO pending_events (id, session_id, seq, payload, delivered, created_at) VALUES (?, ?, ?, ?, 0, ?)')
      .run(id, input.sessionId, input.seq, JSON.stringify(input.payload), Date.now());
    return id;
  }

  markDelivered(id: string): void {
    this.db.prepare('UPDATE pending_events SET delivered = 1 WHERE id = ?').run(id);
  }

  listPending(sessionId: string): PendingEventRecord[] {
    return (
      this.db
        .prepare('SELECT * FROM pending_events WHERE session_id = ? AND delivered = 0 ORDER BY seq ASC')
        .all(sessionId) as Record<string, unknown>[]
    ).map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      seq: Number(row.seq),
      payload: String(row.payload),
      delivered: Number(row.delivered) === 1,
      createdAt: Number(row.created_at),
    }));
  }
}

export class Store {
  readonly peers: PeerStore;
  readonly capabilities: CapabilityStore;
  readonly sessions: SessionStore;
  readonly messages: MessageStore;
  readonly pending: PendingEventStore;

  constructor(readonly db: Database) {
    this.peers = new PeerStore(db);
    this.capabilities = new CapabilityStore(db);
    this.sessions = new SessionStore(db);
    this.messages = new MessageStore(db);
    this.pending = new PendingEventStore(db);
  }
}
