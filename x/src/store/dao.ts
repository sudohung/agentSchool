import { randomUUID } from 'node:crypto';
import type { CapabilityEntry } from '../protocol/types';
import type { Database } from './db';
import { TurnOutputStore } from './turnOutputStore';
import { GoalDao } from './goalDao';
import type { AgentIdentity } from '../agent/identity';
import type { Binding, BindingState, ExecutorProviderType } from '../executor/types';

export type SessionChannel = 'web' | 'feishu' | 'peer' | 'api';
export type SessionStatus =
  | 'opening'
  | 'routing'
  | 'queued'
  | 'running'
  | 'waiting'
  | 'cancelling'
  | 'done'
  | 'error'
  | 'cancelled'
  | 'frozen'
  | 'interrupted';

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
  remoteAgentId?: string;
  remoteInstanceId?: string;
  remoteProfileId?: string;
  title?: string;
  tags?: string[];
  status: SessionStatus;
  contextState?: string;
  channel: SessionChannel;
  externalRef?: string;
  target?: string;
  profileId?: string;
  provider?: string;
  agentSessionId?: string;
  queueState: 'idle' | 'queued' | 'running';
  turnId?: string;
  origin?: string;
  depth: number;
  createdAt: number;
  updatedAt: number;
}

export interface TurnRecord {
  id: string;
  sessionId: string;
  promptId?: string;
  bindingId?: string;
  target?: string;
  agentId?: string;
  agentKey?: string;
  agentScope?: 'local' | 'peer';
  agentInstanceId?: string;
  agentPeerId?: string;
  agentPeerName?: string;
  anchorMessageId?: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  errorCode?: string;
}

export interface StoredMessage {
  id: string;
  sessionId: string;
  seq: number;
  role: string;
  content: string;
  traceId: string;
  status: 'streaming' | 'done' | 'error' | 'cancelled';
  turnId?: string;
  agentId?: string;
  agent?: AgentIdentity;
  sourceMessageId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface TurnEventRecord {
  id: string;
  sessionId: string;
  turnId: string;
  seq: number;
  type: string;
  payload: unknown;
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

export interface OutboxRecord {
  id: string;
  peerId: string;
  sessionId: string;
  bindingId?: string;
  turnId: string;
  seq: number;
  type: string;
  payload: string;
  status: 'pending' | 'acked' | 'failed';
  attempts: number;
  createdAt: number;
}

export type InteractionKind = 'question' | 'permission';
export type InteractionStatus = 'pending' | 'submitting' | 'resolved' | 'failed' | 'expired';
export type InteractionSource = 'local' | 'peer';

export interface PendingInteractionRecord {
  id: string;
  sessionId: string;
  peerId?: string;
  turnId?: string;
  bindingId?: string;
  channel: SessionChannel;
  kind: InteractionKind;
  externalId: string;
  source: InteractionSource;
  payload: string;
  status: InteractionStatus;
  attempts: number;
  lastError?: string;
  createdAt: number;
  expiresAt?: number;
  resolvedAt?: number;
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
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (source === 'local') {
        this.db.prepare('DELETE FROM capabilities WHERE source = ?').run('local');
      } else {
        this.db.prepare('DELETE FROM capabilities WHERE source = ? AND peer_id = ?').run('peer', peerId ?? '');
      }
      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO capabilities (source, peer_id, agent_id, instance_id, endpoint_id, node_id, tags, model, max_concurrency, status, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const entry of entries) {
        insert.run(
          entry.source,
          entry.peerId ?? '',
          entry.agentId,
          entry.instanceId,
          entry.endpointId ?? null,
          entry.nodeId ?? null,
          JSON.stringify(entry.tags),
          entry.model ?? null,
          entry.maxConcurrency,
          entry.status,
          entry.version,
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  removePeer(peerId: string): void {
    this.db.prepare('DELETE FROM capabilities WHERE source = ? AND peer_id = ?').run('peer', peerId);
  }

  list(): CapabilityEntry[] {
    return (this.db.prepare('SELECT * FROM capabilities').all() as Record<string, unknown>[]).map((row) => ({
      agentId: String(row.agent_id),
      instanceId: String(row.instance_id),
      endpointId: row.endpoint_id ? String(row.endpoint_id) : undefined,
      nodeId: row.node_id ? String(row.node_id) : undefined,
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

export interface CreateSessionInput {
  id?: string;
  ownerNode: string;
  peerId?: string;
  remoteSessionId?: string;
  remoteAgentId?: string;
  remoteInstanceId?: string;
  remoteProfileId?: string;
  title?: string;
  tags?: string[];
  status?: SessionStatus;
  contextState?: string;
  channel?: SessionChannel;
  externalRef?: string;
  target?: string;
  profileId?: string;
  provider?: string;
  agentSessionId?: string;
  queueState?: SessionRecord['queueState'];
  turnId?: string;
  origin?: string;
  depth?: number;
}

export class SessionStore {
  constructor(private readonly db: Database) {}

  create(input: CreateSessionInput): SessionRecord {
    const now = Date.now();
    const record: SessionRecord = {
      id: input.id ?? randomUUID(),
      ownerNode: input.ownerNode,
      peerId: input.peerId,
      remoteSessionId: input.remoteSessionId,
      remoteAgentId: input.remoteAgentId,
      remoteInstanceId: input.remoteInstanceId,
      remoteProfileId: input.remoteProfileId,
      title: input.title,
      tags: input.tags,
      status: input.status ?? 'routing',
      contextState: input.contextState,
      channel: input.channel ?? 'web',
      externalRef: input.externalRef,
      target: input.target,
      profileId: input.profileId,
      provider: input.provider,
      agentSessionId: input.agentSessionId,
      queueState: input.queueState ?? 'idle',
      turnId: input.turnId,
      origin: input.origin,
      depth: input.depth ?? 0,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, owner_node, peer_id, remote_session_id, remote_agent_id, remote_instance_id, remote_profile_id, title, tags, status, context_state,
          created_at, updated_at, channel, external_ref, target, profile_id, provider, agent_session_id,
          queue_state, turn_id, origin, depth
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.ownerNode,
        record.peerId ?? null,
        record.remoteSessionId ?? null,
        record.remoteAgentId ?? null,
        record.remoteInstanceId ?? null,
        record.remoteProfileId ?? null,
        record.title ?? null,
        record.tags ? JSON.stringify(record.tags) : null,
        record.status,
        record.contextState ?? null,
        record.createdAt,
        record.updatedAt,
        record.channel,
        record.externalRef ?? null,
        record.target ?? null,
        record.profileId ?? null,
        record.provider ?? null,
        record.agentSessionId ?? null,
        record.queueState,
        record.turnId ?? null,
        record.origin ?? null,
        record.depth,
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
        `UPDATE sessions SET peer_id=?, remote_session_id=?, remote_agent_id=?, remote_instance_id=?, remote_profile_id=?, title=?, tags=?, status=?, context_state=?,
          channel=?, external_ref=?, target=?, profile_id=?, provider=?, agent_session_id=?, queue_state=?, turn_id=?, origin=?, depth=?, updated_at=?
         WHERE id = ?`,
      )
      .run(
        next.peerId ?? null,
        next.remoteSessionId ?? null,
        next.remoteAgentId ?? null,
        next.remoteInstanceId ?? null,
        next.remoteProfileId ?? null,
        next.title ?? null,
        next.tags ? JSON.stringify(next.tags) : null,
        next.status,
        next.contextState ?? null,
        next.channel,
        next.externalRef ?? null,
        next.target ?? null,
        next.profileId ?? null,
        next.provider ?? null,
        next.agentSessionId ?? null,
        next.queueState,
        next.turnId ?? null,
        next.origin ?? null,
        next.depth,
        next.updatedAt,
        id,
      );
  }

  get(id: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapSession(row) : undefined;
  }

  findByExternalRef(channel: SessionChannel, externalRef: string): SessionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE channel = ? AND external_ref = ? ORDER BY updated_at DESC LIMIT 1')
      .get(channel, externalRef) as Record<string, unknown> | undefined;
    return row ? mapSession(row) : undefined;
  }

  findByRemoteSession(peerId: string, remoteSessionId: string): SessionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE channel = 'peer' AND peer_id = ? AND remote_session_id = ? LIMIT 1")
      .get(peerId, remoteSessionId) as Record<string, unknown> | undefined;
    return row ? mapSession(row) : undefined;
  }

  list(limit = 50): SessionRecord[] {
    return (this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map(mapSession);
  }

  listByChannel(channel: SessionChannel, limit = 50): SessionRecord[] {
    return (
      this.db
        .prepare('SELECT * FROM sessions WHERE channel = ? ORDER BY updated_at DESC LIMIT ?')
        .all(channel, limit) as Record<string, unknown>[]
    ).map(mapSession);
  }

  markRunningAsInterrupted(): number {
    const result = this.db
      .prepare(
        `UPDATE sessions SET status='interrupted', queue_state='idle', updated_at=?
         WHERE status IN ('running','waiting','opening','queued','routing')`,
      )
      .run(Date.now());
    return Number(result.changes ?? 0);
  }
}

function mapSession(row: Record<string, unknown>): SessionRecord {
  return {
    id: String(row.id),
    ownerNode: String(row.owner_node),
    peerId: row.peer_id ? String(row.peer_id) : undefined,
    remoteSessionId: row.remote_session_id ? String(row.remote_session_id) : undefined,
    remoteAgentId: row.remote_agent_id ? String(row.remote_agent_id) : undefined,
    remoteInstanceId: row.remote_instance_id ? String(row.remote_instance_id) : undefined,
    remoteProfileId: row.remote_profile_id ? String(row.remote_profile_id) : undefined,
    title: row.title ? String(row.title) : undefined,
    tags: row.tags ? (JSON.parse(String(row.tags)) as string[]) : undefined,
    status: row.status as SessionStatus,
    contextState: row.context_state ? String(row.context_state) : undefined,
    channel: (row.channel as SessionChannel) ?? 'web',
    externalRef: row.external_ref ? String(row.external_ref) : undefined,
    target: row.target === null || row.target === undefined ? undefined : String(row.target),
    profileId: row.profile_id ? String(row.profile_id) : undefined,
    provider: row.provider ? String(row.provider) : undefined,
    agentSessionId: row.agent_session_id ? String(row.agent_session_id) : undefined,
    queueState: (row.queue_state as SessionRecord['queueState']) ?? 'idle',
    turnId: row.turn_id ? String(row.turn_id) : undefined,
    origin: row.origin ? String(row.origin) : undefined,
    depth: Number(row.depth ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class TurnStore {
  constructor(private readonly db: Database) {}

  create(input: {
    id: string;
    sessionId: string;
    promptId?: string;
    bindingId?: string;
    target?: string;
    agentId?: string;
    agentKey?: string;
    agentScope?: 'local' | 'peer';
    agentInstanceId?: string;
    agentPeerId?: string;
    agentPeerName?: string;
    status?: string;
    anchorMessageId?: string;
  }): TurnRecord {
    const record: TurnRecord = {
      id: input.id,
      sessionId: input.sessionId,
      promptId: input.promptId,
      bindingId: input.bindingId,
      target: input.target,
      agentId: input.agentId,
      agentKey: input.agentKey,
      agentScope: input.agentScope,
      agentInstanceId: input.agentInstanceId,
      agentPeerId: input.agentPeerId,
      agentPeerName: input.agentPeerName,
      anchorMessageId: input.anchorMessageId,
      status: input.status ?? 'queued',
      startedAt: Date.now(),
    };
    this.db
      .prepare('INSERT INTO turns (id, session_id, prompt_id, binding_id, target, agent_id, agent_key, agent_scope, agent_instance_id, agent_peer_id, agent_peer_name, anchor_message_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(record.id, record.sessionId, record.promptId ?? null, record.bindingId ?? null, record.target ?? null, record.agentId ?? null, record.agentKey ?? null, record.agentScope ?? null, record.agentInstanceId ?? null, record.agentPeerId ?? null, record.agentPeerName ?? null, record.anchorMessageId ?? null, record.status, record.startedAt);
    return record;
  }

  update(
    id: string,
    patch: Partial<Pick<TurnRecord, 'status' | 'errorCode' | 'finishedAt' | 'anchorMessageId' | 'bindingId' | 'target' | 'agentId' | 'agentKey' | 'agentScope' | 'agentInstanceId' | 'agentPeerId' | 'agentPeerName'>>,
  ): void {
    const current = this.get(id);
    if (!current) {
      return;
    }
    const next = { ...current, ...patch };
    this.db
      .prepare('UPDATE turns SET status=?, finished_at=?, error_code=?, anchor_message_id=?, binding_id=?, target=?, agent_id=?, agent_key=?, agent_scope=?, agent_instance_id=?, agent_peer_id=?, agent_peer_name=? WHERE id = ?')
      .run(next.status, next.finishedAt ?? null, next.errorCode ?? null, next.anchorMessageId ?? null, next.bindingId ?? null, next.target ?? null, next.agentId ?? null, next.agentKey ?? null, next.agentScope ?? null, next.agentInstanceId ?? null, next.agentPeerId ?? null, next.agentPeerName ?? null, id);
  }

  get(id: string): TurnRecord | undefined {
    const row = this.db.prepare('SELECT * FROM turns WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapTurn(row) : undefined;
  }

  listBySession(sessionId: string, limit = 50): TurnRecord[] {
    return (
      this.db
        .prepare('SELECT * FROM turns WHERE session_id = ? ORDER BY started_at DESC LIMIT ?')
        .all(sessionId, limit) as Record<string, unknown>[]
    ).map(mapTurn);
  }
}

function mapTurn(row: Record<string, unknown>): TurnRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    promptId: row.prompt_id ? String(row.prompt_id) : undefined,
    bindingId: row.binding_id ? String(row.binding_id) : undefined,
    target: row.target ? String(row.target) : undefined,
    agentId: row.agent_id ? String(row.agent_id) : undefined,
    agentKey: row.agent_key ? String(row.agent_key) : undefined,
    agentScope: row.agent_scope === 'peer' ? 'peer' : row.agent_scope === 'local' ? 'local' : undefined,
    agentInstanceId: row.agent_instance_id ? String(row.agent_instance_id) : undefined,
    agentPeerId: row.agent_peer_id ? String(row.agent_peer_id) : undefined,
    agentPeerName: row.agent_peer_name ? String(row.agent_peer_name) : undefined,
    anchorMessageId: row.anchor_message_id ? String(row.anchor_message_id) : undefined,
    status: String(row.status),
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at ? Number(row.finished_at) : undefined,
    errorCode: row.error_code ? String(row.error_code) : undefined,
  };
}

export class MessageStore {
  constructor(private readonly db: Database) {}

  append(input: {
    sessionId: string;
    role: string;
    content: string;
    traceId: string;
    seq?: number;
    status?: StoredMessage['status'];
    turnId?: string;
    sourceMessageId?: string;
  }): StoredMessage {
    const now = Date.now();
    const record: StoredMessage = {
      id: randomUUID(),
      sessionId: input.sessionId,
      seq: input.seq ?? this.nextSeq(input.sessionId),
      role: input.role,
      content: input.content,
      traceId: input.traceId,
      status: input.status ?? 'done',
      turnId: input.turnId,
      sourceMessageId: input.sourceMessageId,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO messages
          (id, session_id, seq, role, content, trace_id, status, turn_id, source_message_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.sessionId,
        record.seq,
        record.role,
        record.content,
        record.traceId,
        record.status,
        record.turnId ?? null,
        record.sourceMessageId ?? null,
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  updateContent(
    id: string,
    patch: { content?: string; status?: StoredMessage['status']; sourceMessageId?: string },
  ): void {
    const current = this.get(id);
    if (!current) return;
    this.db
      .prepare('UPDATE messages SET content=?, status=?, source_message_id=?, updated_at=? WHERE id=?')
      .run(
        patch.content ?? current.content,
        patch.status ?? current.status,
        patch.sourceMessageId ?? current.sourceMessageId ?? null,
        Date.now(),
        id,
      );
  }

  get(id: string): StoredMessage | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? mapMessage(row) : undefined;
  }

  markStreamingAsInterrupted(): number {
    const result = this.db
      .prepare("UPDATE messages SET status='error', updated_at=? WHERE status='streaming'")
      .run(Date.now());
    return Number(result.changes ?? 0);
  }

  findAssistantByTurn(sessionId: string, turnId: string): StoredMessage | undefined {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE session_id=? AND turn_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1")
      .get(sessionId, turnId) as Record<string, unknown> | undefined;
    return row ? mapMessage(row) : undefined;
  }

  nextSeq(sessionId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE session_id = ?').get(sessionId) as { seq: number };
    return Number(row.seq) + 1;
  }

  listRecent(sessionId: string, limit = 5): StoredMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?')
      .all(sessionId, limit) as Record<string, unknown>[];
    return rows.reverse().map(mapMessage);
  }

  list(sessionId: string, limit = 200): StoredMessage[] {
    return (
      this.db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC LIMIT ?').all(sessionId, limit) as Record<string, unknown>[]
    ).map(mapMessage);
  }

  listPage(sessionId: string, limit = 50, beforeSeq?: number): {
    messages: StoredMessage[];
    hasMore: boolean;
    oldestSeq?: number;
    newestSeq?: number;
  } {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const where = beforeSeq === undefined ? '' : 'AND m.seq < ?';
    const params: (string | number)[] = beforeSeq === undefined
      ? [sessionId, safeLimit]
      : [sessionId, beforeSeq, safeLimit];
    const columns = `m.*, t.agent_id AS turn_agent_id, t.agent_key AS turn_agent_key,
                  t.agent_scope AS turn_agent_scope, t.agent_instance_id AS turn_agent_instance_id,
                  t.agent_peer_id AS turn_agent_peer_id, t.agent_peer_name AS turn_agent_peer_name,
                  t.started_at AS turn_started_at, COALESCE(t.id, m.turn_id, '') AS turn_order_key`;
    const displayOrder = `ORDER BY
           COALESCE(turn_started_at, created_at) ASC,
           turn_order_key ASC,
           CASE WHEN role = 'assistant' THEN 1 ELSE 0 END ASC,
           COALESCE(updated_at, created_at) ASC,
           seq ASC`;

    // 先按 seq 取最新一页，再把这些消息所属的整个 turn 一起取出。
    // 原因：同一 turn 内 assistant 消息的 seq 可能小于后续被追加的 user 消息，
    // 但展示顺序要求 assistant 在本 turn 的用户消息之后。按 seq 截断会把
    // assistant 与同 turn 的用户消息拆到两页，导致上拉历史后顺序错乱。
    const selected = this.db
      .prepare(
        `SELECT * FROM (
           SELECT ${columns}
           FROM messages m
           LEFT JOIN turns t ON t.id = m.turn_id
           WHERE m.session_id = ? ${where}
           ORDER BY m.seq DESC
           LIMIT ?
         )
         ${displayOrder}`,
      )
      .all(...params) as Record<string, unknown>[];

    const selectedIds = selected.map((row) => String(row.id));
    const turnIds = [...new Set(selected
      .map((row) => (row.turn_id ? String(row.turn_id) : ''))
      .filter(Boolean))];

    let rows = selected;
    if (turnIds.length > 0 && selectedIds.length > 0) {
      const idPlaceholders = selectedIds.map(() => '?').join(',');
      const turnPlaceholders = turnIds.map(() => '?').join(',');
      rows = this.db
        .prepare(
          `SELECT ${columns}
           FROM messages m
           LEFT JOIN turns t ON t.id = m.turn_id
           WHERE m.session_id = ?
             AND (m.id IN (${idPlaceholders}) OR m.turn_id IN (${turnPlaceholders}))
           ${displayOrder}`,
        )
        .all(sessionId, ...selectedIds, ...turnIds) as Record<string, unknown>[];
    }

    // 分页游标仍使用「原始最新一页」的最小 seq，避免 expanded turn 的较小 seq
    // 造成页与页之间漏消息；重复消息由前端按 id 去重。
    const oldestSeq = selected.reduce<number | undefined>((min, row) => {
      const seq = Number(row.seq);
      return min === undefined || seq < min ? seq : min;
    }, undefined);
    const newestSeq = rows.reduce<number | undefined>((max, row) => {
      const seq = Number(row.seq);
      return max === undefined || seq > max ? seq : max;
    }, undefined);

    let hasMore = false;
    if (oldestSeq !== undefined) {
      if (turnIds.length === 0) {
        hasMore = Boolean(
          this.db.prepare('SELECT 1 FROM messages WHERE session_id=? AND seq<? LIMIT 1').get(sessionId, oldestSeq),
        );
      } else {
        const turnPlaceholders = turnIds.map(() => '?').join(',');
        hasMore = Boolean(
          this.db
            .prepare(
              `SELECT 1 FROM messages
               WHERE session_id=? AND seq<?
                 AND (turn_id IS NULL OR turn_id NOT IN (${turnPlaceholders}))
               LIMIT 1`,
            )
            .get(sessionId, oldestSeq, ...turnIds),
        );
      }
    }

    return { messages: rows.map(mapMessage), hasMore, oldestSeq, newestSeq };
  }

  listAgentSummaries(sessionId: string): { agent: AgentIdentity; count: number }[] {
    const rows = this.db
      .prepare(
        `SELECT t.agent_id AS turn_agent_id, t.agent_key AS turn_agent_key,
                t.agent_scope AS turn_agent_scope, t.agent_instance_id AS turn_agent_instance_id,
                t.agent_peer_id AS turn_agent_peer_id, t.agent_peer_name AS turn_agent_peer_name,
                COUNT(*) AS message_count
         FROM messages m
         JOIN turns t ON t.id = m.turn_id
         WHERE m.session_id = ? AND m.role = 'assistant' AND t.agent_key IS NOT NULL
         GROUP BY t.agent_key, t.agent_id, t.agent_scope, t.agent_instance_id, t.agent_peer_id, t.agent_peer_name
         ORDER BY MAX(t.started_at) DESC`,
      )
      .all(sessionId) as Record<string, unknown>[];
    return rows.flatMap((row) => {
      const agent = messageAgent(row);
      return agent ? [{ agent, count: Number(row.message_count) }] : [];
    });
  }

  listAgentMessages(sessionId: string, agentKey: string, limit = 100): StoredMessage[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT m.*, t.agent_id AS turn_agent_id, t.agent_key AS turn_agent_key,
                  t.agent_scope AS turn_agent_scope, t.agent_instance_id AS turn_agent_instance_id,
                  t.agent_peer_id AS turn_agent_peer_id, t.agent_peer_name AS turn_agent_peer_name
           FROM messages m
           JOIN turns t ON t.id = m.turn_id
           WHERE m.session_id = ? AND m.role = 'assistant' AND t.agent_key = ?
           ORDER BY m.seq DESC
           LIMIT ?
         )
         ORDER BY seq ASC`,
      )
      .all(sessionId, agentKey, safeLimit) as Record<string, unknown>[];
    return rows.map(mapMessage);
  }

  listForDisplay(sessionId: string, limit = 200): StoredMessage[] {
    return (
      this.db
        .prepare(
          `SELECT m.*, t.agent_id AS turn_agent_id, t.agent_key AS turn_agent_key, t.agent_scope AS turn_agent_scope,
                  t.agent_instance_id AS turn_agent_instance_id, t.agent_peer_id AS turn_agent_peer_id,
                  t.agent_peer_name AS turn_agent_peer_name
           FROM messages m
           LEFT JOIN turns t ON t.id = m.turn_id
           WHERE m.session_id = ?
           ORDER BY
             COALESCE(t.started_at, m.created_at) ASC,
             COALESCE(t.id, m.turn_id, '') ASC,
             CASE WHEN m.role = 'assistant' THEN 1 ELSE 0 END ASC,
             COALESCE(m.updated_at, m.created_at) ASC,
             m.seq ASC
           LIMIT ?`,
        )
        .all(sessionId, limit) as Record<string, unknown>[]
    ).map(mapMessage);
  }
}

function messageAgent(row: Record<string, unknown>): AgentIdentity | undefined {
  const agentId = row.turn_agent_id ? String(row.turn_agent_id) : undefined;
  if (!agentId) return undefined;
  const scope = row.turn_agent_scope === 'peer' ? 'peer' : 'local';
  const instanceId = row.turn_agent_instance_id ? String(row.turn_agent_instance_id) : agentId;
  const peerId = row.turn_agent_peer_id ? String(row.turn_agent_peer_id) : undefined;
  const peerName = row.turn_agent_peer_name ? String(row.turn_agent_peer_name) : peerId;
  const key = row.turn_agent_key
    ? String(row.turn_agent_key)
    : scope === 'peer' && peerId
      ? `peer:${encodeURIComponent(peerId)}/${encodeURIComponent(instanceId)}/${encodeURIComponent(agentId)}`
      : `local:${encodeURIComponent(instanceId)}/${encodeURIComponent(agentId)}`;
  return { key, scope, agentId, instanceId, peerId, peerName };
}

function mapMessage(row: Record<string, unknown>): StoredMessage {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    seq: Number(row.seq),
    role: String(row.role),
    content: String(row.content),
    traceId: String(row.trace_id),
    status: (row.status as StoredMessage['status'] | undefined) ?? 'done',
    turnId: row.turn_id ? String(row.turn_id) : undefined,
    agentId: row.turn_agent_id ? String(row.turn_agent_id) : undefined,
    agent: messageAgent(row),
    sourceMessageId: row.source_message_id ? String(row.source_message_id) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at ?? row.created_at),
  };
}

export class TurnEventStore {
  constructor(private readonly db: Database) {}

  add(input: { sessionId: string; turnId: string; seq: number; type: string; payload?: unknown }): TurnEventRecord {
    const record: TurnEventRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      seq: input.seq,
      type: input.type,
      payload: input.payload ?? null,
      createdAt: Date.now(),
    };
    this.db
      .prepare('INSERT INTO turn_events (id, session_id, turn_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(record.id, record.sessionId, record.turnId, record.seq, record.type, JSON.stringify(record.payload), record.createdAt);
    return record;
  }

  list(sessionId: string, turnId?: string, limit = 500): TurnEventRecord[] {
    const rows = turnId
      ? this.db
          .prepare('SELECT * FROM turn_events WHERE session_id=? AND turn_id=? ORDER BY seq ASC, created_at ASC LIMIT ?')
          .all(sessionId, turnId, limit)
      : this.db
          .prepare('SELECT * FROM turn_events WHERE session_id=? ORDER BY created_at ASC LIMIT ?')
          .all(sessionId, limit);
    return (rows as Record<string, unknown>[]).map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      seq: Number(row.seq),
      type: String(row.type),
      payload: row.payload ? JSON.parse(String(row.payload)) : null,
      createdAt: Number(row.created_at),
    }));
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

export class PeerOutboxStore {
  constructor(private readonly db: Database) {}

  add(input: {
    id?: string;
    peerId: string;
    sessionId: string;
    bindingId?: string;
    turnId: string;
    seq: number;
    type: string;
    payload: unknown;
  }): string {
    const id = input.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO peer_outbox
          (id, peer_id, session_id, binding_id, turn_id, seq, type, payload, status, attempts, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
      )
      .run(
        id,
        input.peerId,
        input.sessionId,
        input.bindingId ?? null,
        input.turnId,
        input.seq,
        input.type,
        JSON.stringify(input.payload),
        Date.now(),
      );
    return id;
  }

  listPending(peerId?: string): OutboxRecord[] {
    const sql = peerId
      ? "SELECT * FROM peer_outbox WHERE status='pending' AND peer_id = ? ORDER BY created_at ASC, seq ASC"
      : "SELECT * FROM peer_outbox WHERE status='pending' ORDER BY created_at ASC, seq ASC";
    const rows = (peerId ? this.db.prepare(sql).all(peerId) : this.db.prepare(sql).all()) as Record<string, unknown>[];
    return rows.map(mapOutbox);
  }

  markAcked(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.db
      .prepare(
        `UPDATE peer_outbox SET status='acked', acked_at=? WHERE peer_id=? AND session_id=? AND turn_id=? AND seq<=?`,
      )
      .run(Date.now(), peerId, sessionId, turnId, seq);
  }

  markAckedUpTo(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.markAcked(peerId, sessionId, turnId, seq);
  }

  markAckedExact(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.db
      .prepare(
        "UPDATE peer_outbox SET status='acked', acked_at=? WHERE peer_id=? AND session_id=? AND turn_id=? AND seq=? AND status='pending'",
      )
      .run(Date.now(), peerId, sessionId, turnId, seq);
  }

  incrementAttempt(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.db
      .prepare(
        'UPDATE peer_outbox SET attempts = attempts + 1 WHERE peer_id=? AND session_id=? AND turn_id=? AND seq=?',
      )
      .run(peerId, sessionId, turnId, seq);
  }

  markFailedExact(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.db
      .prepare(
        "UPDATE peer_outbox SET status='failed' WHERE peer_id=? AND session_id=? AND turn_id=? AND seq=? AND status='pending'",
      )
      .run(peerId, sessionId, turnId, seq);
  }

  markFailedBySession(peerId: string | undefined, sessionId: string): void {
    if (peerId) {
      this.db
        .prepare("UPDATE peer_outbox SET status='failed' WHERE peer_id=? AND session_id=? AND status='pending'")
        .run(peerId, sessionId);
      return;
    }
    this.db
      .prepare("UPDATE peer_outbox SET status='failed' WHERE session_id=? AND status='pending'")
      .run(sessionId);
  }

  pruneAcked(olderThanMs = 24 * 60 * 60 * 1000): number {
    const result = this.db
      .prepare("DELETE FROM peer_outbox WHERE status='acked' AND acked_at IS NOT NULL AND acked_at < ?")
      .run(Date.now() - olderThanMs);
    return Number(result.changes ?? 0);
  }

  listBySession(peerId: string, sessionId: string): OutboxRecord[] {
    return (
      this.db
        .prepare('SELECT * FROM peer_outbox WHERE peer_id=? AND session_id=? ORDER BY created_at ASC, seq ASC')
        .all(peerId, sessionId) as Record<string, unknown>[]
    ).map(mapOutbox);
  }
}

function mapOutbox(row: Record<string, unknown>): OutboxRecord {
  return {
    id: String(row.id),
    peerId: String(row.peer_id),
    sessionId: String(row.session_id),
    bindingId: row.binding_id ? String(row.binding_id) : undefined,
    turnId: String(row.turn_id),
    seq: Number(row.seq),
    type: String(row.type),
    payload: String(row.payload),
    status: row.status as OutboxRecord['status'],
    attempts: Number(row.attempts),
    createdAt: Number(row.created_at),
  };
}

export class PeerInboxStore {
  constructor(private readonly db: Database) {}

  get(peerId: string, kind: string, key: string): string | undefined {
    const row = this.db
      .prepare('SELECT result FROM peer_inbox WHERE peer_id=? AND kind=? AND key=?')
      .get(peerId, kind, key) as { result?: string } | undefined;
    return row?.result ?? undefined;
  }

  put(peerId: string, kind: string, key: string, result: unknown): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO peer_inbox (peer_id, kind, key, result, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(peerId, kind, key, JSON.stringify(result ?? null), Date.now());
  }

  remove(peerId: string, kind: string, key: string): void {
    this.db.prepare('DELETE FROM peer_inbox WHERE peer_id=? AND kind=? AND key=?').run(peerId, kind, key);
  }
}

export class PeerInboundSeqStore {
  constructor(private readonly db: Database) {}

  accept(peerId: string, sessionId: string, turnId: string, seq: number): boolean {
    const row = this.db
      .prepare('SELECT last_seq FROM peer_inbound_seq WHERE peer_id=? AND session_id=? AND turn_id=?')
      .get(peerId, sessionId, turnId) as { last_seq: number } | undefined;
    const last = row ? Number(row.last_seq) : 0;
    // seq=0 is the legacy/unsequenced form. It cannot participate in
    // monotonic deduplication; envelope-level idempotency still applies.
    if (seq > 0 && seq <= last) {
      return false;
    }
    this.db
      .prepare(
        `INSERT INTO peer_inbound_seq (peer_id, session_id, turn_id, last_seq)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(peer_id, session_id, turn_id) DO UPDATE SET last_seq=excluded.last_seq`,
      )
      .run(peerId, sessionId, turnId, seq);
    return true;
  }

  lastSeq(peerId: string, sessionId: string, turnId: string): number {
    const row = this.db
      .prepare('SELECT last_seq FROM peer_inbound_seq WHERE peer_id=? AND session_id=? AND turn_id=?')
      .get(peerId, sessionId, turnId) as { last_seq: number } | undefined;
    return row ? Number(row.last_seq) : 0;
  }

  list(peerId: string): { sessionId: string; turnId: string; lastSeq: number }[] {
    return (
      this.db.prepare('SELECT * FROM peer_inbound_seq WHERE peer_id=?').all(peerId) as Record<string, unknown>[]
    ).map((row) => ({
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      lastSeq: Number(row.last_seq),
    }));
  }

  listAll(): { peerId: string; sessionId: string; turnId: string; lastSeq: number }[] {
    return (this.db.prepare('SELECT * FROM peer_inbound_seq').all() as Record<string, unknown>[]).map((row) => ({
      peerId: String(row.peer_id),
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      lastSeq: Number(row.last_seq),
    }));
  }
}

export class PendingInteractionStore {
  constructor(private readonly db: Database) {}

  add(input: {
    id?: string;
    sessionId: string;
    peerId?: string;
    turnId?: string;
    bindingId?: string;
    channel: SessionChannel;
    kind: InteractionKind;
    externalId: string;
    source?: InteractionSource;
    payload: unknown;
    expiresAt?: number;
  }): string {
    const existing = this.getByExternal(input.sessionId, input.kind, input.externalId);
    if (existing) {
      if (existing.status === 'pending') {
        this.updatePayload(existing.id, input.payload);
      }
      return existing.id;
    }
    const id = input.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO pending_interactions
          (id, session_id, peer_id, turn_id, binding_id, channel, kind, external_id, source, payload, status, attempts, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.peerId ?? null,
        input.turnId ?? null,
        input.bindingId ?? null,
        input.channel,
        input.kind,
        input.externalId,
        input.source ?? 'local',
        JSON.stringify(input.payload),
        Date.now(),
        input.expiresAt ?? null,
      );
    return id;
  }

  get(id: string): PendingInteractionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM pending_interactions WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? mapInteraction(row) : undefined;
  }

  getByExternal(sessionId: string, kind: InteractionKind, externalId: string): PendingInteractionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM pending_interactions WHERE session_id=? AND kind=? AND external_id=?')
      .get(sessionId, kind, externalId) as Record<string, unknown> | undefined;
    return row ? mapInteraction(row) : undefined;
  }

  listBySession(sessionId: string): PendingInteractionRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM pending_interactions WHERE session_id=? AND status='pending' ORDER BY created_at ASC")
        .all(sessionId) as Record<string, unknown>[]
    ).map(mapInteraction);
  }

  listActiveBySession(sessionId: string): PendingInteractionRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM pending_interactions WHERE session_id=? AND status IN ('pending','submitting','failed') ORDER BY created_at ASC")
        .all(sessionId) as Record<string, unknown>[]
    ).map(mapInteraction);
  }

  listActive(limit = 1000): PendingInteractionRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM pending_interactions WHERE status IN ('pending','submitting','failed') ORDER BY created_at ASC LIMIT ?")
        .all(limit) as Record<string, unknown>[]
    ).map(mapInteraction);
  }

  updatePayload(id: string, payload: unknown): void {
    this.db.prepare('UPDATE pending_interactions SET payload=? WHERE id=?').run(JSON.stringify(payload), id);
  }

  setStatus(id: string, status: InteractionStatus, options: { lastError?: string; resolvedAt?: number } = {}): void {
    this.db
      .prepare('UPDATE pending_interactions SET status=?, last_error=?, resolved_at=? WHERE id=?')
      .run(status, options.lastError ?? null, options.resolvedAt ?? (status === 'resolved' ? Date.now() : null), id);
  }

  incrementAttempts(id: string): void {
    this.db.prepare('UPDATE pending_interactions SET attempts=attempts+1 WHERE id=?').run(id);
  }

  resolve(sessionId: string, kind: InteractionKind, externalId: string): void {
    this.db
      .prepare("UPDATE pending_interactions SET status='resolved', resolved_at=? WHERE session_id=? AND kind=? AND external_id=?")
      .run(Date.now(), sessionId, kind, externalId);
  }

  resolveAll(sessionId: string): void {
    this.db
      .prepare("UPDATE pending_interactions SET status='resolved', resolved_at=? WHERE session_id=? AND status IN ('pending','submitting','failed')")
      .run(Date.now(), sessionId);
  }
}

function mapInteraction(row: Record<string, unknown>): PendingInteractionRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    peerId: row.peer_id ? String(row.peer_id) : undefined,
    turnId: row.turn_id ? String(row.turn_id) : undefined,
    bindingId: row.binding_id ? String(row.binding_id) : undefined,
    channel: row.channel as SessionChannel,
    kind: row.kind as InteractionKind,
    externalId: String(row.external_id),
    source: (row.source as InteractionSource | undefined) ?? 'local',
    payload: String(row.payload),
    status: row.status as InteractionStatus,
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error ? String(row.last_error) : undefined,
    createdAt: Number(row.created_at),
    expiresAt: row.expires_at ? Number(row.expires_at) : undefined,
    resolvedAt: row.resolved_at ? Number(row.resolved_at) : undefined,
  };
}

export interface PeerDescriptorRecord {
  peerId: string;
  version: string;
  hash: string;
  descriptor: string;
  status: string;
  receivedAt: number;
  updatedAt: number;
}

export class PeerDescriptorStore {
  constructor(private readonly db: Database) {}

  upsert(input: {
    peerId: string;
    version: string;
    hash: string;
    descriptor: string;
    status?: string;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO peer_descriptors (peer_id, version, hash, descriptor, status, received_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(peer_id) DO UPDATE SET version=excluded.version, hash=excluded.hash,
           descriptor=excluded.descriptor, status=excluded.status, updated_at=excluded.updated_at`,
      )
      .run(input.peerId, input.version, input.hash, input.descriptor, input.status ?? 'ready', now, now);
  }

  get(peerId: string): PeerDescriptorRecord | undefined {
    const row = this.db.prepare('SELECT * FROM peer_descriptors WHERE peer_id=?').get(peerId) as Record<string, unknown> | undefined;
    return row ? mapPeerDescriptor(row) : undefined;
  }

  list(): PeerDescriptorRecord[] {
    return (this.db.prepare('SELECT * FROM peer_descriptors ORDER BY peer_id').all() as Record<string, unknown>[]).map(
      mapPeerDescriptor,
    );
  }

  remove(peerId: string): void {
    this.db.prepare('DELETE FROM peer_descriptors WHERE peer_id=?').run(peerId);
  }
}

function mapPeerDescriptor(row: Record<string, unknown>): PeerDescriptorRecord {
  return {
    peerId: String(row.peer_id),
    version: String(row.version),
    hash: String(row.hash),
    descriptor: String(row.descriptor),
    status: String(row.status),
    receivedAt: Number(row.received_at),
    updatedAt: Number(row.updated_at),
  };
}

export class PeerAckWatermarkStore {
  constructor(private readonly db: Database) {}

  set(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.db
      .prepare(
        `INSERT INTO peer_ack_watermark (peer_id, session_id, turn_id, last_acked_seq)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(peer_id, session_id, turn_id) DO UPDATE SET last_acked_seq =
           MAX(peer_ack_watermark.last_acked_seq, excluded.last_acked_seq)`,
      )
      .run(peerId, sessionId, turnId, seq);
  }

  get(peerId: string, sessionId: string, turnId: string): number {
    const row = this.db
      .prepare('SELECT last_acked_seq FROM peer_ack_watermark WHERE peer_id=? AND session_id=? AND turn_id=?')
      .get(peerId, sessionId, turnId) as { last_acked_seq: number } | undefined;
    return row ? Number(row.last_acked_seq) : 0;
  }

  list(peerId?: string): { peerId: string; sessionId: string; turnId: string; lastAckedSeq: number }[] {
    const rows = peerId
      ? this.db.prepare('SELECT * FROM peer_ack_watermark WHERE peer_id=?').all(peerId)
      : this.db.prepare('SELECT * FROM peer_ack_watermark').all();
    return (rows as Record<string, unknown>[]).map((row) => ({
      peerId: String(row.peer_id),
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      lastAckedSeq: Number(row.last_acked_seq),
    }));
  }

  pruneAcked(olderThanMs = 24 * 60 * 60 * 1000): number {
    const result = this.db
      .prepare("DELETE FROM peer_outbox WHERE status='acked' AND acked_at IS NOT NULL AND acked_at < ?")
      .run(Date.now() - olderThanMs);
    return Number(result.changes ?? 0);
  }
}

export class BindingStore {
  constructor(private readonly db: Database) {}

  create(input: {
    id?: string;
    sessionId: string;
    executorKey: string;
    executor: Binding['executor'];
    state?: BindingState;
    generation?: number;
    remoteRef?: string;
    resumeToken?: string;
    profileId?: string;
    replayCursor?: number;
  }): Binding {
    const now = Date.now();
    const id = input.id ?? randomUUID();
    const record: Binding = {
      id,
      sessionId: input.sessionId,
      executorKey: input.executorKey,
      executor: input.executor,
      state: input.state ?? 'provisioning',
      generation: input.generation ?? 1,
      remoteRef: input.remoteRef,
      resumeToken: input.resumeToken,
      profileId: input.profileId,
      replayCursor: input.replayCursor ?? 0,
      lastUsedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT OR IGNORE INTO session_bindings
          (id, session_id, executor_key, provider, node_id, agent_id, state, generation,
           remote_ref, resume_token, profile_id, replay_cursor, last_error, last_used_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.sessionId,
        record.executorKey,
        record.executor.provider,
        record.executor.nodeId ?? null,
        record.executor.agentId,
        record.state,
        record.generation,
        record.remoteRef ?? null,
        record.resumeToken ?? null,
        record.profileId ?? null,
        record.replayCursor,
        record.lastUsedAt,
        record.createdAt,
        record.updatedAt,
      );
    return this.get(record.id) ?? this.find(record.sessionId, record.executorKey) ?? record;
  }

  get(id: string): Binding | undefined {
    const row = this.db.prepare('SELECT * FROM session_bindings WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapBinding(row) : undefined;
  }

  find(sessionId: string, executorKey: string): Binding | undefined {
    const row = this.db
      .prepare('SELECT * FROM session_bindings WHERE session_id = ? AND executor_key = ?')
      .get(sessionId, executorKey) as Record<string, unknown> | undefined;
    return row ? mapBinding(row) : undefined;
  }

  listBySession(sessionId: string): Binding[] {
    return (
      this.db
        .prepare('SELECT * FROM session_bindings WHERE session_id = ? ORDER BY last_used_at DESC')
        .all(sessionId) as Record<string, unknown>[]
    ).map(mapBinding);
  }

  listByState(states: BindingState[], limit = 500): Binding[] {
    if (states.length === 0) return [];
    const placeholders = states.map(() => '?').join(',');
    return (
      this.db
        .prepare(`SELECT * FROM session_bindings WHERE state IN (${placeholders}) ORDER BY last_used_at ASC LIMIT ?`)
        .all(...states, limit) as Record<string, unknown>[]
    ).map(mapBinding);
  }

  listByPeer(provider: ExecutorProviderType, nodeId: string): Binding[] {
    return (
      this.db
        .prepare('SELECT * FROM session_bindings WHERE provider = ? AND node_id = ?')
        .all(provider, nodeId) as Record<string, unknown>[]
    ).map(mapBinding);
  }

  update(id: string, patch: Partial<Omit<Binding, 'id' | 'createdAt'>>): Binding | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const next: Binding = {
      ...current,
      ...patch,
      id,
      createdAt: current.createdAt,
      updatedAt: Date.now(),
    };
    this.db
      .prepare(
        `UPDATE session_bindings SET
           session_id=?, executor_key=?, provider=?, node_id=?, agent_id=?, state=?, generation=?,
           remote_ref=?, resume_token=?, profile_id=?, replay_cursor=?, last_error=?, last_used_at=?, updated_at=?
         WHERE id=?`,
      )
      .run(
        next.sessionId,
        next.executorKey,
        next.executor.provider,
        next.executor.nodeId ?? null,
        next.executor.agentId,
        next.state,
        next.generation,
        next.remoteRef ?? null,
        next.resumeToken ?? null,
        next.profileId ?? null,
        next.replayCursor,
        next.lastError ?? null,
        next.lastUsedAt,
        next.updatedAt,
        id,
      );
    return this.get(id);
  }

  touch(id: string, at = Date.now()): void {
    this.db.prepare('UPDATE session_bindings SET last_used_at=?, updated_at=? WHERE id=?').run(at, at, id);
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM session_bindings WHERE id=?').run(id);
  }

  removeBySession(sessionId: string): void {
    this.db.prepare('DELETE FROM session_bindings WHERE session_id=?').run(sessionId);
  }

  countByState(state: BindingState): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM session_bindings WHERE state=?').get(state) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  summary(): {
    total: number;
    byState: Record<string, number>;
    byProvider: Record<string, number>;
    byStateProvider: Record<string, number>;
    active: number;
    parked: number;
    stale: number;
    oldestParkedAt?: number;
  } {
    const rows = this.db
      .prepare('SELECT state, provider, COUNT(*) AS n, MIN(last_used_at) AS oldest FROM session_bindings GROUP BY state, provider')
      .all() as { state?: string; provider?: string; n?: number; oldest?: number }[];
    const byState: Record<string, number> = {};
    const byProvider: Record<string, number> = {};
    const byStateProvider: Record<string, number> = {};
    let total = 0;
    let oldestParkedAt: number | undefined;
    for (const row of rows) {
      const state = String(row.state ?? 'unknown');
      const provider = String(row.provider ?? 'unknown');
      const count = Number(row.n ?? 0);
      total += count;
      byState[state] = (byState[state] ?? 0) + count;
      byProvider[provider] = (byProvider[provider] ?? 0) + count;
      byStateProvider[`${state}|${provider}`] = count;
      if (state === 'parked' && row.oldest !== undefined && row.oldest !== null) {
        const oldest = Number(row.oldest);
        if (oldestParkedAt === undefined || oldest < oldestParkedAt) oldestParkedAt = oldest;
      }
    }
    return {
      total,
      byState,
      byProvider,
      byStateProvider,
      active: byState.active ?? 0,
      parked: byState.parked ?? 0,
      stale: byState.stale ?? 0,
      oldestParkedAt,
    };
  }
}

function mapBinding(row: Record<string, unknown>): Binding {
  const provider = String(row.provider) as ExecutorProviderType;
  const nodeId = row.node_id ? String(row.node_id) : undefined;
  const agentId = String(row.agent_id);
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    executorKey: String(row.executor_key),
    executor: {
      provider,
      nodeId,
      agentId,
      uri: bindingUri(provider, nodeId, agentId),
    },
    state: String(row.state) as BindingState,
    generation: Number(row.generation ?? 1),
    remoteRef: row.remote_ref ? String(row.remote_ref) : undefined,
    resumeToken: row.resume_token ? String(row.resume_token) : undefined,
    profileId: row.profile_id ? String(row.profile_id) : undefined,
    replayCursor: Number(row.replay_cursor ?? 0),
    lastError: row.last_error ? String(row.last_error) : undefined,
    lastUsedAt: Number(row.last_used_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function bindingUri(provider: ExecutorProviderType, nodeId: string | undefined, agentId: string): string {
  if (!nodeId) return `${provider}:///${encodeURIComponent(agentId)}`;
  if (!agentId) return `${provider}://${encodeURIComponent(nodeId)}`;
  return `${provider}://${encodeURIComponent(nodeId)}/${encodeURIComponent(agentId)}`;
}

export class Store {
  readonly peers: PeerStore;
  readonly capabilities: CapabilityStore;
  readonly sessions: SessionStore;
  readonly turns: TurnStore;
  readonly turnEvents: TurnEventStore;
  readonly turnOutputs: TurnOutputStore;
  readonly messages: MessageStore;
  readonly pending: PendingEventStore;
  readonly outbox: PeerOutboxStore;
  readonly inbox: PeerInboxStore;
  readonly inboundSeq: PeerInboundSeqStore;
  readonly ackWatermark: PeerAckWatermarkStore;
  readonly descriptors: PeerDescriptorStore;
  readonly interactions: PendingInteractionStore;
  readonly bindings: BindingStore;
  readonly goals: GoalDao;

  deleteSession(id: string, peerId?: string, remoteSessionId?: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const outbox = peerId && remoteSessionId
        ? this.db.prepare('DELETE FROM peer_outbox WHERE session_id=? OR (peer_id=? AND session_id=?)').run(id, peerId, remoteSessionId)
        : this.db.prepare('DELETE FROM peer_outbox WHERE session_id=?').run(id);
      const ack = peerId && remoteSessionId
        ? this.db.prepare('DELETE FROM peer_ack_watermark WHERE session_id=? OR (peer_id=? AND session_id=?)').run(id, peerId, remoteSessionId)
        : this.db.prepare('DELETE FROM peer_ack_watermark WHERE session_id=?').run(id);
      const inbound = peerId && remoteSessionId
        ? this.db.prepare('DELETE FROM peer_inbound_seq WHERE session_id=? OR (peer_id=? AND session_id=?)').run(id, peerId, remoteSessionId)
        : this.db.prepare('DELETE FROM peer_inbound_seq WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM messages WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM turns WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM turn_events WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM turn_output_parts WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM turn_outputs WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM pending_events WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM pending_interactions WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM session_bindings WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM goal_rounds WHERE goal_id IN (SELECT id FROM goal_tasks WHERE session_id=?)').run(id);
      this.db.prepare('DELETE FROM goal_subgoals WHERE goal_id IN (SELECT id FROM goal_tasks WHERE session_id=?)').run(id);
      this.db.prepare('DELETE FROM goal_tasks WHERE session_id=?').run(id);
      const result = this.db.prepare('DELETE FROM sessions WHERE id=?').run(id);
      this.db.exec('COMMIT');
      void outbox;
      void ack;
      void inbound;
      return Number(result.changes ?? 0) > 0;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  constructor(readonly db: Database) {
    this.peers = new PeerStore(db);
    this.capabilities = new CapabilityStore(db);
    this.sessions = new SessionStore(db);
    this.turns = new TurnStore(db);
    this.turnEvents = new TurnEventStore(db);
    this.turnOutputs = new TurnOutputStore(db);
    this.messages = new MessageStore(db);
    this.pending = new PendingEventStore(db);
    this.outbox = new PeerOutboxStore(db);
    this.inbox = new PeerInboxStore(db);
    this.inboundSeq = new PeerInboundSeqStore(db);
    this.ackWatermark = new PeerAckWatermarkStore(db);
    this.descriptors = new PeerDescriptorStore(db);
    this.interactions = new PendingInteractionStore(db);
    this.bindings = new BindingStore(db);
    this.goals = new GoalDao(db);
  }
}
