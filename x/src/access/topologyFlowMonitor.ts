import type { SessionEvent } from '../session/sessionManager';
import type { SessionRecord, TurnRecord } from '../store/dao';

export interface TopologyFlowEvent {
  id: number;
  at: number;
  source: string;
  target: string;
  kind: 'web-x' | 'x-agent' | 'agent-x' | 'x-peer' | 'peer-x' | 'peer-agent' | 'agent-peer';
  count: number;
  bytes: number;
}

export interface TopologyFlowSnapshot {
  events: TopologyFlowEvent[];
  latestId: number;
}

interface FlowMonitorSessionSource {
  subscribe(listener: (event: SessionEvent) => void): () => void;
  getSession(id: string): SessionRecord | undefined;
}

interface FlowMonitorTurnSource {
  turns: {
    get(id: string): TurnRecord | undefined;
  };
}

interface PendingFlow {
  source: string;
  target: string;
  kind: TopologyFlowEvent['kind'];
  count: number;
  bytes: number;
  firstAt: number;
}

const FLUSH_MS = 220;
const MAX_EVENTS = 400;
const MIN_RETAINED_ON_STALE = 30;
const IDLE_STOP_MS = 12_000;

function safeNode(value: string | undefined): string {
  return String(value ?? '').replace(/[^a-zA-Z0-9_]/g, '_');
}

function instanceNode(instanceId: string | undefined): string | undefined {
  return instanceId ? `instance_${safeNode(instanceId)}` : undefined;
}

function localAgentNode(agentId: string | undefined): string | undefined {
  return agentId ? `local_${safeNode(agentId)}` : undefined;
}

function peerNode(peerId: string | undefined): string | undefined {
  return peerId ? `peer_${safeNode(peerId)}` : undefined;
}

function remoteAgentNode(peerId: string | undefined, agentId: string | undefined): string | undefined {
  return peerId && agentId ? `remote_${safeNode(peerId)}_${safeNode(agentId)}` : undefined;
}

function textBytes(value: unknown): number {
  if (typeof value !== 'string' || value.length === 0) return 0;
  return Buffer.byteLength(value);
}

/**
 * Admin-only telemetry adapter. It observes public SessionManager events and
 * read-only store projections; it never changes routing, execution or delivery.
 */
export class TopologyFlowMonitor {
  private readonly pending = new Map<string, PendingFlow>();
  private readonly events: TopologyFlowEvent[] = [];
  private latestId = 0;
  private lastAccessAt = 0;
  private flushTimer?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private unsubscribe?: () => void;

  constructor(private readonly options: {
    sessions: FlowMonitorSessionSource;
    store: FlowMonitorTurnSource;
  }) {}

  snapshot(since?: number, limit = 200): TopologyFlowSnapshot {
    this.touch();
    if (since === undefined) return { events: [], latestId: this.latestId };
    const cursor = Math.max(0, since);
    const oldest = this.events[0]?.id ?? this.latestId + 1;
    const floor = cursor >= oldest ? cursor : Math.max(0, this.latestId - MIN_RETAINED_ON_STALE);
    const events = this.events
      .filter((event) => event.id > floor)
      .slice(-Math.max(1, Math.min(400, limit)));
    return { events, latestId: this.latestId };
  }

  dispose(): void {
    this.stop();
  }

  private touch(): void {
    this.lastAccessAt = Date.now();
    if (!this.unsubscribe) {
      this.unsubscribe = this.options.sessions.subscribe((event) => this.observe(event));
    }
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (Date.now() - this.lastAccessAt >= IDLE_STOP_MS) this.stop();
    }, IDLE_STOP_MS);
    this.idleTimer.unref?.();
  }

  private stop(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.pending.clear();
    this.events.splice(0, this.events.length);
  }

  private observe(event: SessionEvent): void {
    const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>;
    const session = event.sessionId ? this.options.sessions.getSession(event.sessionId) : undefined;
    const turn = event.turnId ? this.options.store.turns.get(event.turnId) : undefined;

    if (event.type === 'message') {
      this.observeMessage(data, session, turn);
      return;
    }
    if (event.type === 'route') {
      this.observeRoute(data);
      return;
    }
    if (event.type === 'status') {
      if (data.status === 'running' && session?.channel === 'peer' && session.peerId) {
        this.pulse(peerNode(session.peerId), 'X', 'peer-x', 1, 0);
        this.pulse('X', 'POOL', 'x-agent', 1, 0);
        this.pulse('POOL', instanceNode(turn?.agentInstanceId) ?? localAgentNode(turn?.agentId), 'x-agent', 1, 0);
      }
      return;
    }
    if (['chunk', 'tool', 'question', 'permission', 'done', 'error'].includes(event.type)) {
      this.observeAgentResult(event, data, session, turn);
    }
  }

  private observeMessage(data: Record<string, unknown>, session: SessionRecord | undefined, _turn: TurnRecord | undefined): void {
    const bytes = textBytes(data.content) + textBytes(data.text);
    const direction = typeof data.direction === 'string' ? data.direction : '';
    if (direction === 'inbound' && session?.peerId) {
      this.pulse(peerNode(session.peerId), 'X', 'peer-x', 1, bytes);
      this.pulse('X', 'WEB', 'web-x', 1, bytes);
      return;
    }
    if (direction === 'outbound' && session?.channel === 'peer' && session.peerId) {
      this.pulse('X', peerNode(session.peerId), 'x-peer', 1, bytes);
      return;
    }
    this.pulse('WEB', 'X', 'web-x', 1, bytes);
  }

  private observeRoute(data: Record<string, unknown>): void {
    const kind = typeof data.kind === 'string' ? data.kind : '';
    const peerId = typeof data.peerId === 'string' ? data.peerId : undefined;
    const agentId = typeof data.agentId === 'string' ? data.agentId : undefined;
    const instanceId = typeof data.instanceId === 'string' ? data.instanceId : undefined;
    if (kind === 'peer' && peerId) {
      this.pulse('X', peerNode(peerId), 'x-peer', 1, 0);
      this.pulse(peerNode(peerId), remoteAgentNode(peerId, agentId), 'peer-agent', 1, 0);
      return;
    }
    if (kind === 'local') {
      this.pulse('X', 'POOL', 'x-agent', 1, 0);
      this.pulse('POOL', instanceNode(instanceId) ?? localAgentNode(agentId), 'x-agent', 1, 0);
    }
  }

  private observeAgentResult(
    event: SessionEvent,
    data: Record<string, unknown>,
    session: SessionRecord | undefined,
    turn: TurnRecord | undefined,
  ): void {
    if (!session || !turn) return;
    const bytes = textBytes(data.text) + textBytes(data.message) + textBytes(data.output);
    const remotePeer = turn.agentPeerId ?? (session.channel === 'peer' ? session.peerId : undefined);
    const remoteAgent = turn.agentScope === 'peer' || turn.agentPeerId
      ? remoteAgentNode(remotePeer, turn.agentId)
      : undefined;

    if (remoteAgent && remotePeer) {
      this.pulse(remoteAgent, peerNode(remotePeer), 'agent-peer', 1, bytes);
      this.pulse(peerNode(remotePeer), 'X', 'peer-x', 1, bytes);
    } else if (turn.agentId) {
      this.pulse(instanceNode(turn.agentInstanceId) ?? localAgentNode(turn.agentId), 'POOL', 'agent-x', 1, bytes);
      this.pulse('POOL', 'X', 'agent-x', 1, bytes);
    }

    if (session.channel === 'web') {
      this.pulse('X', 'WEB', 'web-x', 1, bytes);
    } else if (session.channel === 'peer' && session.peerId) {
      this.pulse('X', peerNode(session.peerId), 'x-peer', 1, bytes);
    }
  }

  private pulse(source: string | undefined, target: string | undefined, kind: TopologyFlowEvent['kind'], count: number, bytes: number): void {
    if (!source || !target || source === target) return;
    const key = `${source}->${target}`;
    const current = this.pending.get(key);
    const now = Date.now();
    if (current) {
      current.count += count;
      current.bytes += bytes;
      return;
    }
    this.pending.set(key, { source, target, kind, count, bytes, firstAt: now });
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), FLUSH_MS);
      this.flushTimer.unref?.();
    }
  }

  private flush(): void {
    this.flushTimer = undefined;
    if (this.pending.size === 0) return;
    for (const item of this.pending.values()) {
      this.latestId += 1;
      this.events.push({
        id: this.latestId,
        at: item.firstAt,
        source: item.source,
        target: item.target,
        kind: item.kind,
        count: item.count,
        bytes: item.bytes,
      });
    }
    this.pending.clear();
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }
}
