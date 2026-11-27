import { randomUUID } from 'node:crypto';
import type { XConfig } from '../config/config';
import { silentLogger, type Logger } from '../logger';
import type { AgentPool, Lease } from '../pool/pool';
import type { OpencodeEvent } from '../pool/opencodeClient';
import type { CapabilityRegistry } from '../decision/registry';
import type { RouteDecision, Router } from '../decision/router';
import { applyContextBudget } from '../decision/contextBudget';
import type {
  ChatMessage,
  Envelope,
  MessageType,
  PayloadByType,
} from '../protocol/types';
import type { SendMeta } from '../connection/peerLink';
import type { Store } from '../store/dao';

export interface SessionEvent {
  type:
    | 'session'
    | 'route'
    | 'message'
    | 'chunk'
    | 'tool'
    | 'question'
    | 'permission'
    | 'done'
    | 'error'
    | 'status';
  sessionId?: string;
  at: number;
  data: unknown;
}

export interface PeerTransport {
  isActive(peerId: string): boolean;
  sendTo<T extends MessageType>(peerId: string, type: T, payload: PayloadByType[T], meta?: SendMeta): void;
  getActivePeerIds(): string[];
}

export interface SessionManagerOptions {
  nodeId: string;
  store: Store;
  pool: AgentPool;
  registry: CapabilityRegistry;
  router: Router;
  peers: PeerTransport;
  contextBudgetTokens: number;
  logger?: Logger;
  executionTimeoutMs?: number;
  openTimeoutMs?: number;
  sessionIdleTtlMs?: number;
}

interface ExecutionSink {
  chunk(kind: 'text' | 'reasoning', text: string, partId?: string): void;
  tool(payload: { name: string; state: 'running' | 'done' | 'error'; input?: unknown; output?: unknown }): void;
  question(payload: { questionId: string; text: string; options?: string[] }): void;
  permission(payload: { permissionId: string; title: string; type?: string }): void;
  done(text: string): void;
  error(message: string): void;
}

interface Execution {
  executionId: string;
  kind: 'local' | 'inbound';
  xSessionId: string;
  peerId?: string;
  ocSessionId: string;
  instanceId: string;
  lease: Lease;
  sink: ExecutionSink;
  seq: number;
  partTexts: Map<string, string>;
  finalText: string;
  pendingContext?: string;
  startedAt: number;
  timer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  finished: boolean;
}

interface PendingRemoteOpen {
  resolve: (remoteSessionId: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface RemoteOutbound {
  peerId: string;
  remoteSessionId: string;
  text: string;
  startedAt: number;
}

interface Completion {
  promise: Promise<string>;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

export class SessionManager {
  private readonly log: Logger;
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  private readonly executions = new Map<string, Execution>(); // key: ocSessionId
  private readonly executionsByXSession = new Map<string, Execution>();
  private readonly pendingOpens = new Map<string, PendingRemoteOpen>(); // key peer:session
  private readonly remoteOutbound = new Map<string, RemoteOutbound>(); // key sessionId
  private readonly completions = new Map<string, Completion>();
  private readonly localSessions = new Map<string, { instanceId: string; ocSessionId: string }>();
  private readonly executionTimeoutMs: number;
  private readonly openTimeoutMs: number;
  private readonly sessionIdleTtlMs: number;
  private unsubscribePool?: () => void;

  constructor(private readonly options: SessionManagerOptions) {
    this.log = (options.logger ?? silentLogger).child({ component: 'sessionManager' });
    this.executionTimeoutMs = options.executionTimeoutMs ?? 10 * 60 * 1000;
    this.openTimeoutMs = options.openTimeoutMs ?? 20000;
    this.sessionIdleTtlMs = options.sessionIdleTtlMs ?? 10 * 60 * 1000;
  }

  start(): void {
    this.unsubscribePool = this.options.pool.onEvent((event) => this.handleOpencodeEvent(event));
  }

  stop(): void {
    this.unsubscribePool?.();
    for (const execution of this.executions.values()) {
      this.finishExecution(execution, new Error('shutting down'));
    }
    this.executions.clear();
    this.executionsByXSession.clear();
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  listSessions(limit = 50) {
    return this.options.store.sessions.list(limit);
  }

  getSession(id: string) {
    return this.options.store.sessions.get(id);
  }

  getMessages(id: string) {
    return this.options.store.messages.list(id);
  }

  createSession(input: { title?: string; tags?: string[] } = {}) {
    const session = this.options.store.sessions.create({
      ownerNode: this.options.nodeId,
      title: input.title ?? 'untitled',
      tags: input.tags,
      status: 'routing',
    });
    this.emit({ type: 'session', sessionId: session.id, at: Date.now(), data: session });
    return session;
  }

  async sendMessage(sessionId: string, text: string, options: { target?: string; tags?: string[]; traceId?: string } = {}): Promise<RouteDecision> {
    const session = this.options.store.sessions.get(sessionId);
    if (!session) {
      throw new Error(`session ${sessionId} not found`);
    }
    const traceId = options.traceId ?? randomUUID();
    if (options.tags) {
      this.options.store.sessions.update(sessionId, { tags: options.tags });
    }
    this.options.store.messages.append({ sessionId, role: 'user', content: text, traceId });
    this.emit({ type: 'message', sessionId, at: Date.now(), data: { role: 'user', content: text } });

    const decision = await this.options.router.route({
      text,
      traceId,
      tags: options.tags ?? session.tags,
      target: options.target,
    });
    this.emit({ type: 'route', sessionId, at: Date.now(), data: decision });
    this.options.store.sessions.update(sessionId, { status: decision.kind === 'user' ? 'waiting' : 'running' });
    this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: decision.kind === 'user' ? 'waiting' : 'running' } });

    if (decision.kind === 'user') {
      this.emit({ type: 'question', sessionId, at: Date.now(), data: { questionId: 'route', text: decision.reason } });
      return decision;
    }

    if (decision.kind === 'local') {
      await this.runLocal(sessionId, text, {
        instanceId: decision.instanceId,
        agentId: decision.agentId,
        traceId,
      });
      return decision;
    }

    if (!decision.peerId) {
      this.emit({ type: 'error', sessionId, at: Date.now(), data: { message: 'route selected peer without peerId' } });
      return decision;
    }

    await this.runRemote(sessionId, decision.peerId, text, { traceId });
    return decision;
  }

  async cancel(sessionId: string): Promise<void> {
    const execution = this.executionsByXSession.get(sessionId);
    if (execution) {
      try {
        await this.options.pool.getClient(execution.instanceId)?.abort(execution.ocSessionId);
      } catch (error) {
        this.log.warn('abort failed', { error: (error as Error).message });
      }
      this.finishExecution(execution, new Error('cancelled'));
    }
    const remote = this.remoteOutbound.get(sessionId);
    if (remote && this.options.peers.isActive(remote.peerId)) {
      this.options.peers.sendTo(remote.peerId, 'cancel', { sessionId }, { corrId: sessionId });
      this.remoteOutbound.delete(sessionId);
    }
    this.options.store.sessions.update(sessionId, { status: 'cancelled' });
    this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: 'cancelled' } });
    this.resolveCompletion(sessionId, '');
  }

  async approve(sessionId: string, permissionId: string, response: 'once' | 'always' | 'reject'): Promise<void> {
    const execution = this.executionsByXSession.get(sessionId);
    if (execution && execution.kind === 'local') {
      const client = this.options.pool.getClient(execution.instanceId);
      await client?.replyPermission(execution.ocSessionId, permissionId, response);
      return;
    }
    const remote = this.remoteOutbound.get(sessionId);
    if (remote) {
      this.options.peers.sendTo(
        remote.peerId,
        'permission_reply',
        { sessionId, permissionId, response },
        { corrId: sessionId },
      );
    }
  }

  async answerQuestion(sessionId: string, questionId: string, text: string): Promise<void> {
    const execution = this.executionsByXSession.get(sessionId);
    if (execution && execution.kind === 'local') {
      const client = this.options.pool.getClient(execution.instanceId);
      await client?.answerQuestion(execution.ocSessionId, questionId, text);
      return;
    }
    const remote = this.remoteOutbound.get(sessionId);
    if (remote) {
      this.options.peers.sendTo(remote.peerId, 'answer', { sessionId, questionId, text }, { corrId: sessionId });
    }
  }

  waitForCompletion(sessionId: string, timeoutMs = this.executionTimeoutMs): Promise<string> {
    const existing = this.completions.get(sessionId);
    if (existing) {
      return existing.promise;
    }
    let resolve!: (text: string) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const timer = setTimeout(() => reject(new Error('session completion timeout')), timeoutMs);
    timer.unref?.();
    const wrapped: Completion = {
      promise: promise.finally(() => {
        clearTimeout(timer);
        this.completions.delete(sessionId);
      }),
      resolve,
      reject,
    };
    this.completions.set(sessionId, wrapped);
    return wrapped.promise;
  }

  async handlePeerEnvelope(envelope: Envelope, peerId: string): Promise<void> {
    switch (envelope.type) {
      case 'session.open':
        await this.handleSessionOpen(envelope, peerId);
        return;
      case 'session.accept': {
        const key = `${peerId}:${envelope.corrId ?? ''}`;
        const pending = this.pendingOpens.get(key);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingOpens.delete(key);
          const remoteSessionId = (envelope.payload as { remoteSessionId: string }).remoteSessionId;
          const localSessionId = envelope.corrId;
          if (localSessionId) {
            this.options.store.sessions.update(localSessionId, { peerId, remoteSessionId, status: 'running' });
          }
          pending.resolve(remoteSessionId);
        }
        return;
      }
      case 'session.reject': {
        const key = `${peerId}:${envelope.corrId ?? ''}`;
        const pending = this.pendingOpens.get(key);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingOpens.delete(key);
          pending.reject(new Error((envelope.payload as { reason: string }).reason));
        }
        return;
      }
      case 'prompt': {
        const payload = envelope.payload as PayloadByType['prompt'];
        await this.runInboundPrompt(payload.sessionId, payload.text, peerId);
        return;
      }
      case 'chunk': {
        const payload = envelope.payload as PayloadByType['chunk'];
        this.onRemoteChunk(payload.sessionId, payload);
        return;
      }
      case 'tool': {
        const payload = envelope.payload as PayloadByType['tool'];
        this.emit({ type: 'tool', sessionId: payload.sessionId, at: Date.now(), data: payload });
        return;
      }
      case 'question': {
        const payload = envelope.payload as PayloadByType['question'];
        this.emit({ type: 'question', sessionId: payload.sessionId, at: Date.now(), data: payload });
        return;
      }
      case 'permission': {
        const payload = envelope.payload as PayloadByType['permission'];
        this.emit({ type: 'permission', sessionId: payload.sessionId, at: Date.now(), data: payload });
        return;
      }
      case 'done': {
        const payload = envelope.payload as PayloadByType['done'];
        this.onRemoteDone(payload.sessionId, payload.text);
        return;
      }
      case 'error': {
        const payload = envelope.payload as PayloadByType['error'];
        if (payload.sessionId) {
          this.onRemoteError(payload.sessionId, payload.message);
        }
        return;
      }
      case 'cancel': {
        const payload = envelope.payload as PayloadByType['cancel'];
        const inbound = this.executionsByXSession.get(`${peerId}~${payload.sessionId}`);
        if (inbound) {
          this.options.store.sessions.update(`${peerId}~${payload.sessionId}`, { status: 'cancelled' });
          this.finishExecution(inbound, new Error('cancelled by peer'));
        } else {
          await this.cancel(payload.sessionId);
        }
        return;
      }
      case 'answer': {
        const payload = envelope.payload as PayloadByType['answer'];
        const inbound = this.executionsByXSession.get(`${peerId}~${payload.sessionId}`);
        if (inbound) {
          await this.options.pool
            .getClient(inbound.instanceId)
            ?.answerQuestion(inbound.ocSessionId, payload.questionId, payload.text);
        } else {
          await this.answerQuestion(payload.sessionId, payload.questionId, payload.text);
        }
        return;
      }
      case 'permission_reply': {
        const payload = envelope.payload as PayloadByType['permission_reply'];
        const inbound = this.executionsByXSession.get(`${peerId}~${payload.sessionId}`);
        if (inbound) {
          await this.options.pool
            .getClient(inbound.instanceId)
            ?.replyPermission(inbound.ocSessionId, payload.permissionId, payload.response);
        } else {
          await this.approve(payload.sessionId, payload.permissionId, payload.response);
        }
        return;
      }
      default:
        this.log.debug('unhandled peer envelope', { type: envelope.type, peerId });
    }
  }

  // ----- local execution -----

  private async runLocal(
    sessionId: string,
    text: string,
    options: { instanceId?: string; agentId?: string; traceId: string },
  ): Promise<void> {
    const cached = this.localSessions.get(sessionId);
    const targetInstance = cached?.instanceId ?? options.instanceId;
    let lease: Lease;
    try {
      lease = await this.options.pool.acquire({ instanceId: targetInstance, sessionId });
    } catch (error) {
      this.fail(sessionId, (error as Error).message);
      return;
    }
    const client = lease.client;
    let ocSessionId: string;
    try {
      if (cached && cached.instanceId === lease.instanceId) {
        ocSessionId = cached.ocSessionId;
      } else {
        const created = await client.createSession({ title: sessionId });
        ocSessionId = created.id;
        this.localSessions.set(sessionId, { instanceId: lease.instanceId, ocSessionId });
      }
    } catch (error) {
      lease.release();
      this.fail(sessionId, (error as Error).message);
      return;
    }
    this.options.pool.bindSession(sessionId, lease.instanceId);

    const execution = this.createExecution({
      kind: 'local',
      xSessionId: sessionId,
      ocSessionId,
      instanceId: lease.instanceId,
      lease,
      sink: this.localSink(sessionId),
      traceId: options.traceId,
    });

    try {
      await client.prompt(ocSessionId, text);
    } catch (error) {
      this.options.pool.recordFailure(lease.instanceId);
      this.finishExecution(execution, error as Error);
    }
  }

  private localSink(sessionId: string): ExecutionSink {
    return {
      chunk: (kind, text) => {
        this.emit({ type: 'chunk', sessionId, at: Date.now(), data: { kind, text } });
      },
      tool: (payload) => this.emit({ type: 'tool', sessionId, at: Date.now(), data: payload }),
      question: (payload) => {
        this.options.store.sessions.update(sessionId, { status: 'waiting' });
        this.emit({ type: 'question', sessionId, at: Date.now(), data: payload });
        this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: 'waiting' } });
      },
      permission: (payload) => {
        this.options.store.sessions.update(sessionId, { status: 'waiting' });
        this.emit({ type: 'permission', sessionId, at: Date.now(), data: payload });
        this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: 'waiting' } });
      },
      done: (finalText) => {
        this.options.store.sessions.update(sessionId, { status: 'done' });
        this.options.store.messages.append({ sessionId, role: 'assistant', content: finalText, traceId: randomUUID() });
        this.emit({ type: 'done', sessionId, at: Date.now(), data: { text: finalText } });
        this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: 'done' } });
        this.resolveCompletion(sessionId, finalText);
      },
      error: (message) => {
        this.options.store.sessions.update(sessionId, { status: 'error' });
        this.emit({ type: 'error', sessionId, at: Date.now(), data: { message } });
        this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: 'error' } });
        this.rejectCompletion(sessionId, new Error(message));
      },
    };
  }

  // ----- remote execution (this node forwards to a peer) -----

  private async runRemote(sessionId: string, peerId: string, text: string, options: { traceId: string }): Promise<void> {
    if (!this.options.peers.isActive(peerId)) {
      this.fail(sessionId, `peer ${peerId} is not connected`);
      return;
    }
    let remoteSessionId = this.remoteOutbound.get(sessionId)?.remoteSessionId;
    if (!remoteSessionId) {
      const history = this.options.store.messages.list(sessionId).map<ChatMessage>((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content,
      }));
      const last = history[history.length - 1];
      if (last && last.role === 'user' && last.content === text) {
        history.pop();
      }
      const budgeted = applyContextBudget(history, this.options.contextBudgetTokens);
      try {
        remoteSessionId = await this.openRemoteSession(peerId, sessionId, budgeted.messages, options.traceId);
      } catch (error) {
        this.fail(sessionId, (error as Error).message);
        return;
      }
      this.remoteOutbound.set(sessionId, { peerId, remoteSessionId, text, startedAt: Date.now() });
    }
    this.options.peers.sendTo(
      peerId,
      'prompt',
      { sessionId, text },
      { corrId: sessionId, traceId: options.traceId },
    );
  }

  private openRemoteSession(peerId: string, sessionId: string, context: ChatMessage[], traceId: string): Promise<string> {
    const key = `${peerId}:${sessionId}`;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOpens.delete(key);
        reject(new Error(`peer ${peerId} did not accept the session in time`));
      }, this.openTimeoutMs);
      timer.unref?.();
      this.pendingOpens.set(key, { resolve, reject, timer });
      try {
        this.options.peers.sendTo(
          peerId,
          'session.open',
          {
            sessionId,
            title: sessionId,
            context,
            budgetTokens: this.options.contextBudgetTokens,
            tags: this.options.store.sessions.get(sessionId)?.tags,
          },
          { corrId: sessionId, traceId },
        );
      } catch (error) {
        clearTimeout(timer);
        this.pendingOpens.delete(key);
        reject(error as Error);
      }
    });
  }

  private onRemoteChunk(sessionId: string, payload: PayloadByType['chunk']): void {
    this.emit({ type: 'chunk', sessionId, at: Date.now(), data: payload });
  }

  private onRemoteDone(sessionId: string, text: string): void {
    const remote = this.remoteOutbound.get(sessionId);
    this.options.store.sessions.update(sessionId, {
      status: 'done',
      ...(remote ? { peerId: remote.peerId, remoteSessionId: remote.remoteSessionId } : {}),
    });
    this.options.store.messages.append({ sessionId, role: 'assistant', content: text, traceId: randomUUID() });
    if (remote) {
      remote.startedAt = Date.now();
    }
    this.emit({ type: 'done', sessionId, at: Date.now(), data: { text } });
    this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: 'done' } });
    this.resolveCompletion(sessionId, text);
  }

  private onRemoteError(sessionId: string, message: string): void {
    this.options.store.sessions.update(sessionId, { status: 'error' });
    this.remoteOutbound.delete(sessionId);
    this.emit({ type: 'error', sessionId, at: Date.now(), data: { message } });
    this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: 'error' } });
    this.rejectCompletion(sessionId, new Error(message));
  }

  // ----- inbound execution (a peer asked this node) -----

  private async handleSessionOpen(envelope: Envelope, peerId: string): Promise<void> {
    const payload = envelope.payload as PayloadByType['session.open'];
    const remoteId = payload.sessionId;
    const localId = `${peerId}~${remoteId}`;
    this.options.store.sessions.create({
      id: localId,
      ownerNode: peerId,
      peerId,
      remoteSessionId: remoteId,
      title: payload.title,
      status: 'running',
    });

    const entry = this.pickInboundAgent(payload.tags);
    if (!entry) {
      this.options.peers.sendTo(
        peerId,
        'session.reject',
        { reason: 'no local agent available' },
        { corrId: remoteId, traceId: envelope.traceId },
      );
      return;
    }

    let lease: Lease;
    try {
      lease = await this.options.pool.acquire({ instanceId: entry.instanceId, sessionId: localId });
    } catch (error) {
      this.options.peers.sendTo(
        peerId,
        'session.reject',
        { reason: (error as Error).message },
        { corrId: remoteId, traceId: envelope.traceId },
      );
      return;
    }

    let ocSessionId: string;
    try {
      const created = await lease.client.createSession({ title: remoteId });
      ocSessionId = created.id;
    } catch (error) {
      lease.release();
      this.options.peers.sendTo(
        peerId,
        'session.reject',
        { reason: (error as Error).message },
        { corrId: remoteId, traceId: envelope.traceId },
      );
      return;
    }

    this.options.pool.bindSession(localId, lease.instanceId);

    const sink = this.peerSink(peerId, remoteId);
    const execution = this.createExecution({
      kind: 'inbound',
      xSessionId: localId,
      peerId,
      ocSessionId,
      instanceId: lease.instanceId,
      lease,
      sink,
      traceId: envelope.traceId,
      upstreamSessionId: remoteId,
    });
    const context = payload.context ?? [];
    if (context.length > 0) {
      execution.pendingContext = context.map((m) => `${m.role}: ${m.content}`).join('\n');
    }

    this.options.peers.sendTo(
      peerId,
      'session.accept',
      { remoteSessionId: ocSessionId },
      { corrId: remoteId, traceId: envelope.traceId },
    );
  }

  private async runInboundPrompt(remoteSessionId: string, text: string, peerId: string): Promise<void> {
    const localId = `${peerId}~${remoteSessionId}`;
    const execution = this.executionsByXSession.get(localId);
    if (!execution) {
      this.options.peers.sendTo(peerId, 'error', { sessionId: remoteSessionId, message: 'unknown session' }, { corrId: remoteSessionId });
      return;
    }
    this.options.store.messages.append({
      sessionId: localId,
      role: 'user',
      content: text,
      traceId: randomUUID(),
    });
    if (execution.idleTimer) {
      clearTimeout(execution.idleTimer);
      execution.idleTimer = undefined;
    }
    execution.finalText = '';
    execution.partTexts.clear();
    const promptText = execution.pendingContext ? `${execution.pendingContext}\n\n${text}` : text;
    execution.pendingContext = undefined;
    try {
      await this.options.pool.getClient(execution.instanceId)?.prompt(execution.ocSessionId, promptText);
    } catch (error) {
      this.finishExecution(execution, error as Error);
    }
  }

  private peerSink(peerId: string, upstreamSessionId: string): ExecutionSink {
    const send = <T extends MessageType>(type: T, payload: PayloadByType[T]) => {
      if (this.options.peers.isActive(peerId)) {
        this.options.peers.sendTo(peerId, type, payload, { corrId: upstreamSessionId });
      }
    };
    return {
      chunk: (kind, text, partId) => {
        const execution = this.executionsByXSession.get(`${peerId}~${upstreamSessionId}`);
        const seq = execution ? ++execution.seq : 0;
        send('chunk', { sessionId: upstreamSessionId, seq, kind, text, partId });
      },
      tool: (payload) => {
        const execution = this.executionsByXSession.get(`${peerId}~${upstreamSessionId}`);
        const seq = execution ? ++execution.seq : 0;
        send('tool', { sessionId: upstreamSessionId, seq, ...payload });
      },
      question: (payload) => send('question', { sessionId: upstreamSessionId, ...payload }),
      permission: (payload) => send('permission', { sessionId: upstreamSessionId, ...payload }),
      done: (text) => {
        send('done', { sessionId: upstreamSessionId, text });
        this.options.store.messages.append({
          sessionId: `${peerId}~${upstreamSessionId}`,
          role: 'assistant',
          content: text,
          traceId: randomUUID(),
        });
        this.options.store.sessions.update(`${peerId}~${upstreamSessionId}`, { status: 'done' });
      },
      error: (message) => {
        this.options.store.sessions.update(`${peerId}~${upstreamSessionId}`, { status: 'error' });
        send('error', { sessionId: upstreamSessionId, message });
      },
    };
  }

  private pickInboundAgent(tags?: string[]): { instanceId: string; agentId: string } | undefined {
    let local = this.options.registry.local().filter((e) => e.status !== 'down');
    if (tags && tags.length > 0) {
      const matched = local.filter((e) => tags.every((tag) => e.tags.includes(tag)));
      if (matched.length > 0) {
        local = matched;
      }
    }
    if (local.length === 0) {
      return undefined;
    }
    const best = [...local].sort((a, b) => a.instanceId.localeCompare(b.instanceId))[0];
    return { instanceId: best.instanceId, agentId: best.agentId };
  }

  // ----- opencode event dispatch -----

  private createExecution(input: {
    kind: 'local' | 'inbound';
    xSessionId: string;
    peerId?: string;
    ocSessionId: string;
    instanceId: string;
    lease: Lease;
    sink: ExecutionSink;
    traceId: string;
    upstreamSessionId?: string;
  }): Execution {
    const execution: Execution = {
      executionId: randomUUID(),
      kind: input.kind,
      xSessionId: input.xSessionId,
      peerId: input.peerId,
      ocSessionId: input.ocSessionId,
      instanceId: input.instanceId,
      lease: input.lease,
      sink: input.sink,
      seq: 0,
      partTexts: new Map(),
      finalText: '',
      startedAt: Date.now(),
      finished: false,
    };
    if (input.kind === 'inbound') {
      execution.idleTimer = setTimeout(() => {
        this.finishExecution(execution, new Error('session idle timeout'));
      }, this.sessionIdleTtlMs);
      execution.idleTimer.unref?.();
    } else {
      execution.timer = setTimeout(() => {
        this.finishExecution(execution, new Error('execution timeout'));
      }, this.executionTimeoutMs);
      execution.timer.unref?.();
    }
    this.executions.set(input.ocSessionId, execution);
    this.executionsByXSession.set(input.xSessionId, execution);
    return execution;
  }

  private handleOpencodeEvent(event: OpencodeEvent): void {
    const props = event.properties ?? {};
    const ocSessionId = extractSessionId(props);
    if (!ocSessionId) {
      return;
    }
    const execution = this.executions.get(ocSessionId);
    if (!execution) {
      return;
    }
    switch (event.type) {
      case 'message.part.updated': {
        const part = (props.part ?? {}) as {
          id?: string;
          type?: string;
          text?: string;
          tool?: string;
          state?: { status?: string; input?: unknown; output?: unknown };
        };
        const partId = part.id ?? 'default';
        if (part.type === 'text' || part.type === 'reasoning') {
          const full = part.text ?? '';
          const previous = execution.partTexts.get(partId) ?? '';
          const delta = full.startsWith(previous) ? full.slice(previous.length) : full;
          if (delta) {
            execution.partTexts.set(partId, full);
            if (part.type === 'text') {
              execution.finalText += delta;
            }
            execution.sink.chunk(part.type === 'text' ? 'text' : 'reasoning', delta, partId);
          }
        } else if (part.type === 'tool') {
          const status = part.state?.status;
          execution.sink.tool({
            name: part.tool ?? 'tool',
            state: status === 'completed' || status === 'done' ? 'done' : status === 'error' ? 'error' : 'running',
            input: part.state?.input,
            output: part.state?.output,
          });
        }
        return;
      }
      case 'permission.asked': {
        execution.sink.permission({
          permissionId: String(props.id ?? props.permissionID ?? ''),
          title: String(props.title ?? props.permission ?? 'permission requested'),
          type: props.type ? String(props.type) : undefined,
        });
        return;
      }
      case 'question.asked': {
        execution.sink.question({
          questionId: String(props.id ?? props.questionID ?? ''),
          text: String(props.text ?? props.question ?? ''),
          options: Array.isArray(props.options) ? (props.options as string[]) : undefined,
        });
        return;
      }
      case 'session.error': {
        const message = extractErrorMessage(props) ?? 'opencode session error';
        this.finishExecution(execution, new Error(message));
        return;
      }
      case 'session.idle': {
        if (execution.kind === 'inbound') {
          this.completeInboundTurn(execution);
        } else {
          this.completeExecution(execution);
        }
        return;
      }
      default:
        return;
    }
  }

  private completeInboundTurn(execution: Execution): void {
    if (execution.finished) {
      return;
    }
    if (execution.timer) {
      clearTimeout(execution.timer);
    }
    if (execution.idleTimer) {
      clearTimeout(execution.idleTimer);
    }
    execution.sink.done(execution.finalText);
    execution.finalText = '';
    execution.partTexts.clear();
    execution.idleTimer = setTimeout(() => {
      this.finishExecution(execution, new Error('session idle timeout'));
    }, this.sessionIdleTtlMs);
    execution.idleTimer.unref?.();
  }

  private completeExecution(execution: Execution): void {
    if (execution.finished) {
      return;
    }
    execution.finished = true;
    if (execution.timer) {
      clearTimeout(execution.timer);
    }
    if (execution.idleTimer) {
      clearTimeout(execution.idleTimer);
    }
    this.executions.delete(execution.ocSessionId);
    this.executionsByXSession.delete(execution.xSessionId);
    execution.lease.release();
    execution.sink.done(execution.finalText);
  }

  private finishExecution(execution: Execution, error: Error): void {
    if (execution.finished) {
      return;
    }
    execution.finished = true;
    if (execution.timer) {
      clearTimeout(execution.timer);
    }
    if (execution.idleTimer) {
      clearTimeout(execution.idleTimer);
    }
    if (execution.kind === 'local') {
      this.localSessions.delete(execution.xSessionId);
    }
    this.executions.delete(execution.ocSessionId);
    this.executionsByXSession.delete(execution.xSessionId);
    execution.lease.release();
    execution.sink.error(error.message);
  }

  private fail(sessionId: string, message: string): void {
    this.options.store.sessions.update(sessionId, { status: 'error' });
    this.emit({ type: 'error', sessionId, at: Date.now(), data: { message } });
    this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: 'error' } });
    this.rejectCompletion(sessionId, new Error(message));
  }

  private emit(event: SessionEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.log.warn('session listener failed', { error: (error as Error).message });
      }
    }
  }

  private resolveCompletion(sessionId: string, text: string): void {
    const completion = this.completions.get(sessionId);
    if (completion) {
      completion.resolve(text);
      this.completions.delete(sessionId);
    }
  }

  private rejectCompletion(sessionId: string, error: Error): void {
    const completion = this.completions.get(sessionId);
    if (completion) {
      completion.reject(error);
      this.completions.delete(sessionId);
    }
  }
}

function extractSessionId(props: Record<string, unknown>): string | undefined {
  const direct = props.sessionID ?? props.sessionId;
  if (typeof direct === 'string') {
    return direct;
  }
  const part = props.part as { sessionID?: string; sessionId?: string } | undefined;
  if (part && typeof part.sessionID === 'string') {
    return part.sessionID;
  }
  if (part && typeof part.sessionId === 'string') {
    return part.sessionId;
  }
  return undefined;
}

function extractErrorMessage(props: Record<string, unknown>): string | undefined {
  const error = props.error as { message?: string; data?: { message?: string } } | undefined;
  if (error) {
    return error.message ?? error.data?.message;
  }
  return typeof props.message === 'string' ? props.message : undefined;
}

