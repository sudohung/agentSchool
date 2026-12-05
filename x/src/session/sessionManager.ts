import { randomUUID } from 'node:crypto';
import { errorFields, silentLogger, type Logger } from '../logger';
import type { AgentClient, AgentPool, Lease } from '../pool/pool';
import type { AgentEvent, AgentSnapshotAnchor, PromptReceipt } from '../agent/types';
import { agentIdentity, type AgentIdentity } from '../agent/identity';
import type { CapabilityRegistry } from '../decision/registry';
import type { RouteDecision, Router } from '../decision/router';
import { applyContextBudget } from '../decision/contextBudget';
import { classifyPeerMessage } from '../decision/peerMessagePolicy';
import { localTarget, parseTarget, peerTarget } from '../decision/target';
import type { ChatMessage, Envelope, MessageType, PayloadByType, QuestionField } from '../protocol/types';
import type { SendMeta } from '../connection/peerLink';
import type { SessionChannel, SessionRecord, SessionStatus, StoredMessage, Store } from '../store/dao';
import type { BindingsConfig, PeerPolicy, TransportConfig } from '../config/config';
import { DEFAULT_BINDINGS, resolveTransport } from '../config/config';
import { ChunkBatcher } from './chunkBatcher';
import { chooseFinalizedText } from './finalizeText';
import { sha256Hex } from '../store/turnOutputStore';
import { InteractionManager, type InteractionView } from './interactionManager';
import { TurnRuntime, type TurnScope, type TurnSnapshotObservation } from './turnRuntime';
import { InlinePersistence } from '../persistence/inline';
import type { OutboxPersistence } from '../persistence/types';
import { BindingManager } from './bindingManager';
import { ProviderRegistry } from '../executor/registry';
import { OpencodeProvider } from '../executor/opencodeProvider';
import { XPeerProvider } from '../executor/xpeerProvider';
import {
  executorRefFromDecision,
  parseExecutorRef,
} from '../decision/executorRef';
import type {
  AnswerInput,
  Binding,
  ExecutorHost,
  ExecutorRef,
  InteractionRef,
  OpenInput,
  OpenResult,
  TurnRef,
} from '../executor/types';

export interface SessionEvent {
  type:
    | 'session'
    | 'route'
    | 'message'
    | 'chunk'
    | 'tool'
    | 'question'
    | 'permission'
    | 'interaction.created'
    | 'interaction.updated'
    | 'interaction.resolved'
    | 'interaction.expired'
    | 'done'
    | 'error'
    | 'status';
  sessionId?: string;
  bindingId?: string;
  turnId?: string;
  seq?: number;
  at: number;
  data: unknown;
}

export interface PeerTransport {
  isActive(peerId: string): boolean;
  isReady?(peerId: string): boolean;
  sendTo<T extends MessageType>(peerId: string, type: T, payload: PayloadByType[T], meta?: SendMeta): void;
  getActivePeerIds(): string[];
  supports?(peerId: string, feature: string): boolean;
  getPolicy?(peerId: string): PeerPolicy | undefined;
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
  recoveryMissingThreshold?: number;
  maxDepth?: number;
  maxQueuePerSession?: number;
  transport?: TransportConfig;
  persistence?: OutboxPersistence;
  bindings?: BindingsConfig;
}

interface ExecutionSink {
  chunk(kind: 'text' | 'reasoning', text: string, partId?: string, turn?: TurnScope): void;
  tool(payload: { toolId?: string; name: string; state: 'running' | 'done' | 'error'; input?: unknown; output?: unknown }, turn?: TurnScope): void;
  question(payload: { questionId: string; text: string; options?: string[]; fields?: QuestionField[] }, turn?: TurnScope): void;
  permission(payload: { permissionId: string; title: string; type?: string }, turn?: TurnScope): void;
  done(text: string, turn?: TurnScope): void;
  error(message: string, outcome?: 'error' | 'cancelled' | 'interrupted', turn?: TurnScope): void;
}

interface Execution {
  executionId: string;
  kind: 'local' | 'inbound';
  xSessionId: string;
  bindingId?: string;
  peerId?: string;
  upstreamSessionId?: string;
  agentSessionId: string;
  instanceId: string;
  endpointId?: string;
  profileId: string;
  client: AgentClient;
  lease: Lease;
  sink: ExecutionSink;
  turn?: TurnRuntime;
  pendingContext?: string;
  idleTtlMs: number;
  timer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  finished: boolean;
  cancelRequested?: boolean;
  reconciling?: boolean;
  missingCount?: number;
  recovering?: boolean;
}

const REMOTE_PROGRESS_EVENTS = new Set<MessageType>([
  'chunk',
  'chunk.batch',
  'tool',
  'question',
  'permission',
]);

interface PendingRemoteOpen {
  resolve: (remoteSessionId: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface RemoteOutbound {
  bindingId?: string;
  peerId: string;
  agentId?: string;
  openId: string;
  remoteSessionId: string;
  text: string;
  turnId: string;
  promptId: string;
  startedAt: number;
  lastActivityAt: number;
  state: 'running' | 'done' | 'error' | 'cancelled';
  terminalAt?: number;
  timer?: NodeJS.Timeout;
  executionTimeoutMs?: number;
}

interface Completion {
  promise: Promise<string>;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

interface AssistantDraft {
  message: StoredMessage;
  sessionId: string;
  turnId: string;
  text: string;
  lastFlushAt: number;
  timer?: NodeJS.Timeout;
}

interface QueueItem {
  kind: 'local' | 'peer' | 'inbound';
  turnId: string;
  promptId: string;
  text: string;
  decision?: RouteDecision;
  target?: string;
  tags?: string[];
  traceId: string;
  peerId?: string;
  executionTimeoutMs?: number;
  envelope?: Envelope;
}

interface QueueState {
  running: boolean;
  items: QueueItem[];
  current?: QueueItem;
}

type TurnOutcome = 'done' | 'error' | 'cancelled' | 'waiting' | 'interrupted';

export class SessionManager {
  private readonly log: Logger;
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  private readonly executions = new Map<string, Execution>();
  private readonly executionsByXSession = new Map<string, Execution>();
  private readonly pendingOpens = new Map<string, PendingRemoteOpen>();
  private readonly pendingOpenIds = new Map<string, string>();
  private readonly remoteOutbound = new Map<string, RemoteOutbound>();
  private readonly remoteByBinding = new Map<string, RemoteOutbound>();
  private readonly executionsByBinding = new Map<string, Execution>();
  private readonly activeBindingBySession = new Map<string, string>();
  private readonly pendingBindingCloses = new Map<string, () => void>();
  private readonly bindingsConfig: BindingsConfig;
  private readonly providers: ProviderRegistry;
  private readonly bindingManager: BindingManager;
  private bindingReaper?: NodeJS.Timeout;
  private readonly completions = new Map<string, Completion>();
  private readonly agentSessions = new Map<string, { profileId: string; provider: string; agentSessionId: string }>();
  private readonly queues = new Map<string, QueueState>();
  private readonly eventLog = new Map<string, SessionEvent[]>();
  private readonly lastOutcome = new Map<string, { status: SessionStatus; text?: string; error?: string }>();
  private readonly resumeTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingPrompts = new Map<
    string,
    { peerId: string; payload: PayloadByType['prompt']; meta: SendMeta; attempts: number; timer?: NodeJS.Timeout }
  >();
  private outboxTimer?: NodeJS.Timeout;
  private reconcileTimer?: NodeJS.Timeout;
  private readonly executionTimeoutMs: number;
  private readonly openTimeoutMs: number;
  private readonly sessionIdleTtlMs: number;
  private readonly recoveryMissingThreshold: number;
  private readonly maxDepth: number;
  private readonly maxQueuePerSession: number;
  private readonly transport: TransportConfig;
  private readonly batches = new Map<string, ChunkBatcher>();
  private readonly acquireAborts = new Map<string, AbortController>();
  private readonly drafts = new Map<string, AssistantDraft>();
  private localDraftDiverged = 0;
  private readonly recentTerminals = new Map<string, {
    sessionId: string;
    turnId: string;
    client: AgentClient;
    anchor: ReturnType<TurnRuntime['snapshotAnchor']>;
    text: string;
    recovered: boolean;
    recovering: boolean;
    at: number;
  }>();
  private readonly persistence: OutboxPersistence;
  private readonly interactions: InteractionManager;
  private readonly interactionAckTimers = new Map<string, NodeJS.Timeout>();
  private readonly inboundAborts = new Map<string, Promise<void>>();
  private unsubscribePool?: () => void;
  private stopping = false;

  constructor(private readonly options: SessionManagerOptions) {
    this.log = (options.logger ?? silentLogger).child({ component: 'sessionManager' });
    this.executionTimeoutMs = options.executionTimeoutMs ?? 30 * 60 * 1000;
    this.openTimeoutMs = options.openTimeoutMs ?? 20000;
    this.sessionIdleTtlMs = options.sessionIdleTtlMs ?? 10 * 60 * 1000;
    this.recoveryMissingThreshold = Math.max(1, options.recoveryMissingThreshold ?? 2);
    this.maxDepth = options.maxDepth ?? 3;
    this.maxQueuePerSession = options.maxQueuePerSession ?? 16;
    this.transport = options.transport ?? resolveTransport();
    this.persistence = options.persistence ?? new InlinePersistence(options.store);
    this.interactions = new InteractionManager(options.store, (event) => this.emit(event));
    this.bindingsConfig = options.bindings ?? DEFAULT_BINDINGS;
    const host = this.createExecutorHost();
    this.providers = new ProviderRegistry([new OpencodeProvider(host), new XPeerProvider(host)]);
    this.bindingManager = new BindingManager({
      store: options.store,
      registry: this.providers,
      host: () => host,
      config: this.bindingsConfig,
      logger: this.log,
      buildContext: (sessionId, binding) => this.buildBindingContext(sessionId, binding),
    });
    this.options.pool.onClientReconnect?.((profileId, client) => {
      for (const execution of this.executions.values()) {
        if (!execution.finished && execution.profileId === profileId && execution.client === client) {
          void this.reconcileExecution(execution);
        }
      }
    });
  }

  start(): void {
    if (this.unsubscribePool) {
      return;
    }
    this.stopping = false;
    this.bindingManager.recover();
    if (this.bindingsConfig.enabled && this.bindingsConfig.reaperIntervalMs > 0) {
      this.bindingReaper = setInterval(() => {
        void this.bindingManager.reap().catch((error) => {
          this.log.warn('binding reaper failed', { error: (error as Error).message });
        });
      }, this.bindingsConfig.reaperIntervalMs);
      this.bindingReaper.unref?.();
    }
    this.unsubscribePool = this.options.pool.onEvent((event) => this.handleAgentEvent(event));
    const interrupted = this.options.store.sessions.markRunningAsInterrupted();
    if (interrupted > 0) {
      this.log.warn('marked unfinished sessions as interrupted', { count: interrupted });
    }
    const interruptedDrafts = this.options.store.messages.markStreamingAsInterrupted();
    if (interruptedDrafts > 0) {
      this.log.warn('marked unfinished assistant drafts as interrupted', { count: interruptedDrafts });
    }
    this.persistence.pruneAcked?.();
    this.outboxTimer = setInterval(() => this.retryOutbox(), 10000);
    this.outboxTimer.unref?.();
    this.reconcileTimer = setInterval(() => {
      void this.reconcileActiveExecutions();
    }, 15000);
    this.reconcileTimer.unref?.();
  }

  stop(): void {
    this.stopping = true;
    this.unsubscribePool?.();
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = undefined;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    if (this.bindingReaper) {
      clearInterval(this.bindingReaper);
      this.bindingReaper = undefined;
    }
    for (const batcher of this.batches.values()) batcher.close();
    this.batches.clear();
    for (const timer of this.resumeTimers.values()) clearTimeout(timer);
    this.resumeTimers.clear();
    for (const entry of this.pendingPrompts.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.pendingPrompts.clear();
    for (const remote of this.remoteOutbound.values()) {
      if (remote.timer) clearTimeout(remote.timer);
    }
    this.remoteOutbound.clear();
    this.remoteByBinding.clear();
    this.executionsByBinding.clear();
    this.activeBindingBySession.clear();
    for (const resolve of this.pendingBindingCloses.values()) resolve();
    this.pendingBindingCloses.clear();
    for (const execution of this.executions.values()) {
      this.finishExecution(execution, new Error('shutting down'));
    }
    for (const draft of this.drafts.values()) {
      if (draft.timer) clearTimeout(draft.timer);
    }
    this.drafts.clear();
    this.recentTerminals.clear();
    this.executions.clear();
    this.executionsByXSession.clear();
    this.queues.clear();
    this.acquireAborts.clear();
    this.inboundAborts.clear();
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeSession(sessionId: string, listener: (event: SessionEvent) => void, afterSeq = 0): () => void {
    for (const event of this.getEvents(sessionId, afterSeq)) {
      listener(event);
    }
    return this.subscribe((event) => {
      if (event.sessionId === sessionId && (!event.seq || event.seq > afterSeq)) {
        listener(event);
      }
    });
  }

  getEvents(sessionId: string, afterSeq = 0): SessionEvent[] {
    return (this.eventLog.get(sessionId) ?? []).filter((event) => (event.seq ?? 0) > afterSeq);
  }

  listSessions(channel?: SessionChannel, limit = 50) {
    return channel ? this.options.store.sessions.listByChannel(channel, limit) : this.options.store.sessions.list(limit);
  }

  getSession(id: string) {
    return this.options.store.sessions.get(id);
  }

  /** True when the opencode session is owned by this SessionManager (local or inbound). */
  ownsAgentSession(agentSessionId: string): boolean {
    if (this.executions.has(agentSessionId)) return true;
    return this.options.store.sessions
      .list(1000)
      .some((session) => session.agentSessionId === agentSessionId);
  }

  listBindings(sessionId: string): Binding[] {
    return this.bindingManager.list(sessionId);
  }

  getBinding(bindingId: string): Binding | undefined {
    return this.bindingManager.get(bindingId);
  }

  async activateBinding(bindingId: string): Promise<Binding | undefined> {
    const binding = await this.bindingManager.activate(bindingId);
    if (binding) {
      const target = binding.executor.provider === 'xpeer' && binding.executor.nodeId
        ? `peer:${encodeURIComponent(binding.executor.nodeId)}/${encodeURIComponent(binding.executor.agentId)}`
        : `local:${encodeURIComponent(binding.executor.agentId)}`;
      this.options.store.sessions.update(binding.sessionId, { target });
      this.emit({
        type: 'session',
        sessionId: binding.sessionId,
        bindingId: binding.id,
        at: Date.now(),
        data: this.options.store.sessions.get(binding.sessionId),
      });
    }
    return binding;
  }

  bindingMetrics(): {
    summary: ReturnType<Store['bindings']['summary']>;
    counters: ReturnType<BindingManager['stats']>;
    enabled: boolean;
    multi: boolean;
  } {
    return {
      summary: this.options.store.bindings.summary(),
      counters: this.bindingManager.stats(),
      enabled: this.bindingsConfig.enabled,
      multi: this.bindingsConfig.multi,
    };
  }

  turnMetrics(): { localDraftDiverged: number } {
    return { localDraftDiverged: this.localDraftDiverged };
  }

  async releaseBinding(bindingId: string): Promise<void> {
    const binding = this.bindingManager.get(bindingId);
    if (!binding) return;
    if (binding.state === 'active' && this.queues.get(binding.sessionId)?.running) {
      throw new Error('BINDING_BUSY: stop the active turn before releasing it');
    }
    await this.bindingManager.close(binding, 'manual');
  }

  getMessages(id: string) {
    return this.options.store.messages.listForDisplay(id);
  }

  getMessagesPage(id: string, limit = 50, beforeSeq?: number) {
    return this.options.store.messages.listPage(id, limit, beforeSeq);
  }

  getSessionAgents(id: string) {
    return this.options.store.messages.listAgentSummaries(id);
  }

  getAgentMessages(id: string, agentKey: string, limit = 100) {
    return this.options.store.messages.listAgentMessages(id, agentKey, limit);
  }

  getTurnEvents(sessionId: string, turnId?: string) {
    return this.options.store.turnEvents.list(sessionId, turnId);
  }

  renameSession(sessionId: string, title: string): SessionRecord {
    const session = this.options.store.sessions.get(sessionId);
    if (!session) throw new Error(`session ${sessionId} not found`);
    const nextTitle = title.trim();
    if (!nextTitle) throw new Error('session title is required');
    if (nextTitle.length > 120) throw new Error('session title is too long');
    this.options.store.sessions.update(sessionId, { title: nextTitle });
    const updated = this.options.store.sessions.get(sessionId)!;
    this.emit({ type: 'session', sessionId, at: Date.now(), data: updated });
    return updated;
  }

  getPendingInteractions(sessionId?: string): InteractionView[] {
    return this.interactions.listActive(sessionId);
  }

  getInteraction(id: string): InteractionView | undefined {
    return this.interactions.get(id);
  }

  createSession(input: {
    title?: string;
    tags?: string[];
    channel?: SessionChannel;
    externalRef?: string;
    target?: string;
    profileId?: string;
    origin?: string;
    depth?: number;
  } = {}) {
    const session = this.options.store.sessions.create({
      ownerNode: this.options.nodeId,
      title: input.title ?? 'untitled',
      tags: input.tags,
      status: 'routing',
      channel: input.channel ?? 'web',
      externalRef: input.externalRef,
      target: input.target ?? (input.channel === 'peer' ? undefined : input.profileId ? localTarget(input.profileId) : undefined),
      profileId: input.profileId,
      provider: input.profileId ? (this.options.pool.getProfile(input.profileId)?.provider ?? 'opencode') : undefined,
      origin: input.origin,
      depth: input.depth ?? 0,
    });
    this.emit({ type: 'session', sessionId: session.id, at: Date.now(), data: session });
    return session;
  }

  ensureSession(input: {
    channel: SessionChannel;
    externalRef: string;
    title?: string;
    tags?: string[];
    profileId?: string;
  }): SessionRecord {
    const existing = this.options.store.sessions.findByExternalRef(input.channel, input.externalRef);
    if (existing) {
      return existing;
    }
    return this.createSession(input);
  }

  private canonicalTarget(target: string): string | undefined {
    const parsed = parseTarget(target);
    if (!parsed) return undefined;
    if (parsed.kind === 'local') {
      const entry = this.options.registry.snapshot().find(
        (candidate) => candidate.source === 'local' && candidate.agentId === parsed.agentId && candidate.status !== 'down',
      );
      return entry ? localTarget(entry.agentId) : undefined;
    }
    const selected = parsed.agentId
      ? this.options.registry.snapshot().find(
          (entry) => entry.source === 'peer' && entry.peerId === parsed.peerId && entry.agentId === parsed.agentId && entry.status !== 'down',
        )
      : this.options.router.resolvePeerAgent(parsed.peerId);
    return selected && selected.peerId ? peerTarget(selected.peerId, selected.agentId) : undefined;
  }

  setSessionTarget(sessionId: string, target: string): SessionRecord {
    const session = this.options.store.sessions.get(sessionId);
    if (!session) throw new Error(`session ${sessionId} not found`);
    if (session.channel === 'peer' && session.peerId) throw new Error('REMOTE_SESSION_TARGET_LOCKED');
    const next = target.trim();
    const active = this.currentActiveTarget(sessionId);
    if (active && next !== active) throw new Error(`TARGET_LOCKED: current turn is running on ${active}`);
    const canonical = next ? this.canonicalTarget(next) : '';
    if (next && !canonical) throw new Error('TARGET_UNAVAILABLE');
    const updated = this.options.store.sessions.update(sessionId, { target: canonical });
    const record = this.options.store.sessions.get(sessionId) ?? { ...session, target: canonical };
    this.emit({ type: 'session', sessionId, at: Date.now(), data: record });
    return record;
  }

  private async appendToCurrentTurn(
    session: SessionRecord,
    text: string,
    options: { target?: string; tags?: string[]; traceId?: string; promptId?: string },
  ): Promise<RouteDecision> {
    const execution = this.executionsByXSession.get(session.id);
    const remote = this.remoteOutbound.get(session.id);
    if (!execution && !remote) {
      throw new Error('APPEND_NOT_ACTIVE: no active turn to append to');
    }
    if (session.status === 'waiting') {
      throw new Error('APPEND_NOT_ALLOWED: resolve the current interaction first');
    }
    if (session.status !== 'running') {
      throw new Error('APPEND_NOT_ACTIVE: no active turn to append to');
    }
    if (remote && !this.options.peers.isActive(remote.peerId)) {
      throw new Error(`peer ${remote.peerId} is not connected`);
    }
    const target = execution?.kind === 'local'
      ? `local:${execution.profileId}`
      : remote
        ? peerTarget(remote.peerId, remote.agentId)
        : undefined;
    if (options.target && target && options.target !== target) {
      throw new Error(`APPEND_TARGET_MISMATCH: current turn is targeting ${target}`);
    }
    const traceId = options.traceId ?? randomUUID();
    const promptId = options.promptId ?? randomUUID();
    const currentTurnId = remote?.turnId ?? execution?.turn?.turnId;
    this.options.store.messages.append({
      sessionId: session.id,
      role: 'user',
      content: text,
      traceId,
      turnId: currentTurnId,
    });
    this.emit({
      type: 'message',
      sessionId: session.id,
      turnId: currentTurnId,
      at: Date.now(),
      data: { role: 'user', content: text, mode: 'append' },
    });
    if (execution?.kind === 'local') {
      await execution.client.prompt(execution.agentSessionId, text, {
        model: this.options.pool.getProfile(execution.profileId)?.model,
        agent: this.options.pool.getProfile(execution.profileId)?.agent,
      });
    } else if (remote) {
      const payload: PayloadByType['prompt'] = {
        sessionId: session.id,
        bindingId: remote.bindingId,
        text,
        promptId,
        turnId: remote.turnId,
        mode: 'append',
        origin: session.origin ?? this.options.nodeId,
        depth: session.depth,
      };
      this.persistence.append({
        peerId: remote.peerId,
        sessionId: session.id,
        bindingId: remote.bindingId,
        turnId: promptId,
        seq: 1,
        type: 'prompt',
        payload,
        critical: true,
      });
      this.options.peers.sendTo(remote.peerId, 'prompt', payload, {
        corrId: session.id,
        traceId,
        origin: session.origin,
        depth: session.depth,
      });
      remote.promptId = promptId;
      this.touchRemote(session.id, 'chunk');
    }
    this.emit({
      type: 'status',
      sessionId: session.id,
      turnId: currentTurnId,
      at: Date.now(),
      data: { status: 'running', stage: 'appended' },
    });
    return {
      kind: execution?.kind === 'local' ? 'local' : 'peer',
      agentId: execution?.kind === 'local' ? execution.profileId : undefined,
      peerId: remote?.peerId,
      reason: 'append to current turn',
      candidates: [],
      traceId,
      decisionSource: 'rule',
    };
  }

  private currentActiveTarget(sessionId: string): string | undefined {
    const queue = this.queues.get(sessionId);
    if (!queue?.running) return undefined;
    const execution = this.executionsByXSession.get(sessionId);
    if (execution && !execution.finished) {
      return execution.kind === 'local' ? `local:${execution.profileId}` : undefined;
    }
    const remote = this.remoteOutbound.get(sessionId);
    if (remote) return peerTarget(remote.peerId, remote.agentId);
    const current = queue.current;
    if (current?.kind === 'local' && current.decision?.agentId) return `local:${current.decision.agentId}`;
    if (current?.kind === 'peer' && current.decision?.peerId) return peerTarget(current.decision.peerId, current.decision.agentId);
    return undefined;
  }

  private turnAgentFields(identity?: AgentIdentity): {
    agentId?: string;
    agentKey?: string;
    agentScope?: 'local' | 'peer';
    agentInstanceId?: string;
    agentPeerId?: string;
    agentPeerName?: string;
  } {
    if (!identity) return {};
    return {
      agentId: identity.agentId,
      agentKey: identity.key,
      agentScope: identity.scope,
      agentInstanceId: identity.instanceId,
      agentPeerId: identity.peerId,
      agentPeerName: identity.peerName,
    };
  }

  private decisionAgentIdentity(decision?: RouteDecision): AgentIdentity | undefined {
    if (!decision?.agentId) return undefined;
    return agentIdentity({
      scope: decision.kind === 'peer' ? 'peer' : 'local',
      agentId: decision.agentId,
      instanceId: decision.instanceId,
      peerId: decision.peerId,
      peerName: decision.peerName,
    });
  }

  private executionAgentIdentity(execution: Execution): AgentIdentity {
    return agentIdentity({
      scope: 'local',
      agentId: execution.profileId,
      instanceId: execution.instanceId,
    });
  }

  private decisionForActiveTarget(target: string, traceId: string, tags?: string[]): RouteDecision {
    const parsed = parseTarget(target);
    const candidates = this.options.registry
      .snapshot()
      .filter((entry) =>
        parsed?.kind === 'peer'
          ? entry.source === 'peer' && entry.peerId === parsed.peerId
          : parsed?.kind === 'local'
            ? entry.source === 'local' && entry.agentId === parsed.agentId
            : false,
      )
      .map((entry) => ({
        agentId: entry.agentId,
        instanceId: entry.instanceId,
        peerId: entry.peerId,
        tags: entry.tags,
        source: entry.source,
        load: 0,
      }));
    if (parsed?.kind === 'peer') {
      const selected = parsed.agentId
        ? candidates.find((entry) => entry.agentId === parsed.agentId)
        : this.options.router.resolvePeerAgent(parsed.peerId, tags);
      const agentId = parsed.agentId ?? selected?.agentId;
      if (!agentId) {
        return {
          kind: 'user',
          reason: `active peer target ${parsed.peerId} has no available agent`,
          candidates,
          traceId,
          decisionSource: 'fallback',
        };
      }
      return {
        kind: 'peer',
        peerId: parsed.peerId,
        agentId,
        instanceId: selected?.instanceId,
        reason: 'continue active target',
        candidates,
        traceId,
        decisionSource: 'rule',
      };
    }
    if (parsed?.kind === 'local') {
      return {
        kind: 'local',
        agentId: parsed.agentId,
        reason: 'continue active target',
        candidates,
        traceId,
        decisionSource: 'rule',
      };
    }
    return {
      kind: 'user',
      reason: `invalid active target ${target}`,
      candidates,
      traceId,
      decisionSource: 'fallback',
    };
  }

  async sendMessage(
    sessionId: string,
    text: string,
    options: {
      target?: string;
      tags?: string[];
      traceId?: string;
      turnId?: string;
      promptId?: string;
      executionTimeoutMs?: number;
      mode?: 'queue' | 'append';
    } = {},
  ): Promise<RouteDecision> {
    const session = this.options.store.sessions.get(sessionId);
    if (!session) {
      throw new Error(`session ${sessionId} not found`);
    }
    if (session.channel === 'peer' && session.peerId) {
      throw new Error('REMOTE_SESSION_USE_MANUAL_REPLY: use POST /api/sessions/:id/reply for inbound peer sessions');
    }
    if (options.mode === 'append') {
      return this.appendToCurrentTurn(session, text, options);
    }
    const activeTarget = this.currentActiveTarget(sessionId);
    const requestedTarget = options.target !== undefined
      ? options.target.trim()
      : (session.target ?? '').trim();
    const canonicalTarget = requestedTarget ? this.canonicalTarget(requestedTarget) : '';
    if (requestedTarget && !canonicalTarget) {
      throw new Error('TARGET_UNAVAILABLE');
    }
    if (activeTarget && requestedTarget && canonicalTarget !== activeTarget) {
      throw new Error(`TARGET_LOCKED: current turn is running on ${activeTarget}`);
    }
    if (options.target !== undefined) {
      this.options.store.sessions.update(sessionId, { target: canonicalTarget });
      const updatedSession = this.options.store.sessions.get(sessionId);
      if (updatedSession) this.emit({ type: 'session', sessionId, at: Date.now(), data: updatedSession });
    }
    const existingQueue = this.queues.get(sessionId);
    if (existingQueue?.running && existingQueue.items.length >= this.maxQueuePerSession) {
      throw new Error('QUEUE_FULL: session queue is full');
    }
    const traceId = options.traceId ?? randomUUID();
    const turnId = options.turnId ?? randomUUID();
    const promptId = options.promptId ?? randomUUID();
    if (options.tags) {
      this.options.store.sessions.update(sessionId, { tags: options.tags });
    }
    const recentMessages = this.options.store.messages
      .listRecent(sessionId, 5)
      .map((message) => ({
        role: message.role === 'assistant' ? 'assistant' as const : 'user' as const,
        content: message.content,
      }));
    this.options.store.messages.append({ sessionId, role: 'user', content: text, traceId, turnId });
    this.emit({ type: 'message', sessionId, turnId, at: Date.now(), data: { role: 'user', content: text } });

    const decision = activeTarget
      ? this.decisionForActiveTarget(activeTarget, traceId, session.tags)
      : await this.options.router.route({
          text,
          traceId,
          tags: options.tags ?? session.tags,
          target: canonicalTarget || undefined,
          recentMessages,
        });
    this.emit({ type: 'route', sessionId, turnId, at: Date.now(), data: decision });
    this.options.store.turns.create({
      id: turnId,
      sessionId,
      promptId,
      status: 'queued',
      ...this.turnAgentFields(this.decisionAgentIdentity(decision)),
    });

    if (decision.kind === 'user') {
      const message = decision.reason || 'no route available';
      this.options.store.turns.update(turnId, {
        status: 'error',
        errorCode: 'NO_ROUTE',
        finishedAt: Date.now(),
      });
      this.options.store.sessions.update(sessionId, {
        status: 'error',
        queueState: 'idle',
        turnId: undefined,
      });
      this.emit({
        type: 'error',
        sessionId,
        turnId,
        at: Date.now(),
        data: { message, code: 'NO_ROUTE' },
      });
      this.emit({ type: 'status', sessionId, turnId, at: Date.now(), data: { status: 'error' } });
      return decision;
    }

    const item: QueueItem = {
      kind: decision.kind === 'peer' ? 'peer' : 'local',
      turnId,
      promptId,
      text,
      decision,
      target: options.target,
      tags: options.tags ?? session.tags,
      traceId,
      peerId: decision.peerId,
      executionTimeoutMs: options.executionTimeoutMs,
    };
    if (!this.enqueue(sessionId, item)) {
      throw new Error('QUEUE_FULL: session queue is full');
    }
    return decision;
  }

  async abortTurn(sessionId: string): Promise<void> {
    const session = this.options.store.sessions.get(sessionId);
    if (!session || session.status === 'frozen') {
      return;
    }
    if (['running', 'queued', 'waiting'].includes(session.status)) {
      this.options.store.sessions.update(sessionId, { status: 'cancelling' });
      this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: 'cancelling' } });
    }
    const acquire = this.acquireAborts.get(sessionId);
    if (acquire) {
      acquire.abort();
      this.acquireAborts.delete(sessionId);
    }
    const execution = this.executionsByXSession.get(sessionId);
    if (execution?.kind === 'inbound') {
      await this.abortInboundTurn(sessionId, execution);
    } else if (execution?.kind === 'local') {
      execution.cancelRequested = true;
      try {
        await execution.client.abort(execution.agentSessionId);
      } catch (error) {
        this.log.warn('abort failed', { error: (error as Error).message });
      }
      this.finishExecution(execution, new Error('cancelled'), 'cancelled');
    }
    this.clearPendingPrompt(sessionId);
    const remote = execution ? undefined : this.remoteOf(sessionId);
    if (remote) {
      this.clearRemoteTimeout(sessionId, remote.bindingId);
      this.failPendingOutbox(sessionId, remote.peerId);
      if (this.options.peers.isActive(remote.peerId)) {
        this.options.peers.sendTo(
          remote.peerId,
          'cancel',
          { sessionId, bindingId: remote.bindingId, cancelId: randomUUID(), turnId: remote.turnId, mode: 'turn' },
          { corrId: sessionId },
        );
      }
      this.finishTurn(sessionId, 'cancelled', { turnId: remote.turnId });
    } else if (!execution) {
      const queue = this.queues.get(sessionId);
      if (queue?.current) {
        this.finishTurn(sessionId, 'cancelled', { turnId: queue.current.turnId });
      }
    }
    this.interactions.resolveSession(sessionId);
  }

  async cancel(sessionId: string): Promise<void> {
    await this.closeSession(sessionId, 'cancelled');
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const session = this.options.store.sessions.get(sessionId);
    if (!session) return false;
    await this.closeSession(sessionId, 'deleted');
    this.acquireAborts.get(sessionId)?.abort();
    this.acquireAborts.delete(sessionId);
    for (const [key, pending] of [...this.pendingOpens.entries()]) {
      if (!key.endsWith(`:${sessionId}`)) continue;
      clearTimeout(pending.timer);
      this.pendingOpens.delete(key);
      this.pendingOpenIds.delete(key);
      pending.reject(new Error('session deleted'));
    }
    this.queues.delete(sessionId);
    for (const key of [...this.agentSessions.keys()]) {
      if (key.startsWith(`${sessionId}:`)) this.agentSessions.delete(key);
    }
    this.eventLog.delete(sessionId);
    this.lastOutcome.delete(sessionId);
    this.clearRemoteTimeout(sessionId);
    this.remoteOutbound.delete(sessionId);
    for (const binding of this.bindingManager.list(sessionId)) {
      this.remoteByBinding.delete(binding.id);
    }
    this.clearPendingPrompt(sessionId);
    for (const [key, draft] of [...this.drafts]) {
      if (draft.sessionId !== sessionId) continue;
      if (draft.timer) clearTimeout(draft.timer);
      this.drafts.delete(key);
    }
    this.rejectCompletion(sessionId, new Error('session deleted'));
    this.options.pool.unbindSession(sessionId);
    const deleted = this.options.store.deleteSession(sessionId, session.peerId, session.remoteSessionId);
    this.persistence.removeSession?.(sessionId, session.peerId, session.remoteSessionId);
    this.emit({ type: 'session', sessionId, at: Date.now(), data: { ...session, deleted: true } });
    return deleted;
  }

  async closeSession(sessionId: string, reason = 'closed'): Promise<void> {
    const session = this.options.store.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const acquire = this.acquireAborts.get(sessionId);
    if (acquire) {
      acquire.abort();
      this.acquireAborts.delete(sessionId);
    }
    for (const [key, pending] of [...this.pendingOpens.entries()]) {
      if (!key.endsWith(`:${sessionId}`)) continue;
      clearTimeout(pending.timer);
      this.pendingOpens.delete(key);
      this.pendingOpenIds.delete(key);
      pending.reject(new Error('session closed'));
    }
    const execution = this.executionsByXSession.get(sessionId);
    if (execution?.kind === 'inbound') {
      await this.cancelInbound(sessionId, execution, undefined, reason);
    } else if (execution?.kind === 'local') {
      execution.cancelRequested = true;
      try {
        await execution.client.abort(execution.agentSessionId);
      } catch (error) {
        this.log.warn('abort failed', { error: (error as Error).message });
      }
      this.finishExecution(execution, new Error(reason), 'cancelled');
    }
    if (this.bindingsConfig.enabled) {
      await this.bindingManager.closeAll(sessionId, reason);
      for (const binding of this.bindingManager.list(sessionId)) {
        this.remoteByBinding.delete(binding.id);
      }
      this.activeBindingBySession.delete(sessionId);
    }
    const remote = this.bindingsConfig.enabled ? undefined : this.remoteOf(sessionId);
    const remotePeer = remote?.peerId ?? (!this.bindingsConfig.enabled && session.channel !== 'peer' ? session.peerId : undefined);
    if (remotePeer) {
      this.clearRemoteTimeout(sessionId, remote?.bindingId);
      this.failPendingOutbox(sessionId, remotePeer);
      if (session.remoteSessionId && this.options.peers.isActive(remotePeer)) {
        this.trySendTo(
          remotePeer,
          'session.close',
          { sessionId, bindingId: remote?.bindingId, reason, openId: remote?.openId },
          { corrId: sessionId },
        );
      }
      this.remoteOutbound.delete(sessionId);
    }
    if (session.channel === 'peer' && session.peerId) {
      const upstream = session.externalRef?.split(':').slice(1).join(':') ?? session.remoteSessionId;
      if (upstream) {
        this.trySendTo(
          session.peerId,
          'session.closed',
          { sessionId: upstream, reason },
          { corrId: upstream },
        );
      }
    }
    this.failPendingOutbox(sessionId, session.peerId);
    this.clearPendingPrompt(sessionId);
    const queue = this.queues.get(sessionId);
    if (queue) {
      queue.items = [];
      if (queue.current) {
        this.finishTurn(sessionId, 'cancelled', { turnId: queue.current.turnId });
      }
    }
    this.options.store.sessions.update(sessionId, { status: 'cancelled', queueState: 'idle', remoteSessionId: undefined });
    this.interactions.resolveSession(sessionId);
    this.emit({ type: 'status', sessionId, at: Date.now(), data: { status: 'cancelled' } });
  }

  private trySendTo<T extends MessageType>(
    peerId: string,
    type: T,
    payload: PayloadByType[T],
    meta?: SendMeta,
  ): boolean {
    try {
      this.options.peers.sendTo(peerId, type, payload, meta);
      return true;
    } catch (error) {
      this.log.warn('peer notification failed', {
        peerId,
        type,
        error: (error as Error).message,
      });
      return false;
    }
  }

  private failPendingOutbox(sessionId: string, peerId?: string): void {
    for (const row of this.persistence.listPending(peerId)) {
      if (row.sessionId !== sessionId) continue;
      if (this.persistence.fail) {
        this.persistence.fail(row.peerId, row.sessionId, row.turnId, row.seq);
      } else {
        this.persistence.ack(row.peerId, row.sessionId, row.turnId, row.seq);
      }
    }
  }

  async approve(sessionId: string, permissionId: string, response: 'once' | 'always' | 'reject'): Promise<void> {
    const interaction = this.interactions.getByExternal(sessionId, 'permission', permissionId);
    if (interaction) {
      await this.respondInteraction(sessionId, interaction.id, { kind: 'permission', response });
      return;
    }
    await this.replyLegacyPermission(sessionId, permissionId, response);
  }

  async answerQuestion(
    sessionId: string,
    questionId: string,
    text: string,
    answers?: Record<string, unknown>,
  ): Promise<void> {
    const interaction = this.interactions.getByExternal(sessionId, 'question', questionId);
    if (interaction) {
      await this.respondInteraction(sessionId, interaction.id, { kind: 'question', text, answers });
      return;
    }
    await this.replyLegacyQuestion(sessionId, questionId, text, answers);
  }

  private validateQuestionAnswer(
    interaction: InteractionView,
    text: string,
    answers?: Record<string, unknown>,
  ): void {
    const payload = interaction.payload as { fields?: QuestionField[] } | undefined;
    const fields = Array.isArray(payload?.fields) ? payload.fields : [];
    if (fields.length === 0) {
      if (!text.trim()) throw new Error('ANSWER_REQUIRED');
      return;
    }
    for (const field of fields) {
      if (!field.required) continue;
      const value = answers?.[field.key] ?? (fields.length === 1 ? text : undefined);
      if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
        throw new Error(`ANSWER_REQUIRED: ${field.key}`);
      }
    }
  }

  async respondInteraction(
    sessionId: string,
    interactionId: string,
    input:
      | { kind: 'permission'; response: 'once' | 'always' | 'reject' }
      | { kind: 'question'; text: string; answers?: Record<string, unknown> },
  ): Promise<InteractionView> {
    const interaction = this.interactions.get(interactionId);
    if (!interaction || interaction.sessionId !== sessionId) {
      throw new Error('INTERACTION_NOT_FOUND');
    }
    if (interaction.status === 'resolved' || interaction.status === 'expired') {
      return interaction;
    }
    if (interaction.status === 'submitting') {
      throw new Error('INTERACTION_BUSY');
    }
    if (interaction.kind !== input.kind) {
      throw new Error('INTERACTION_KIND_MISMATCH');
    }
    if (input.kind === 'question') {
      this.validateQuestionAnswer(interaction, input.text, input.answers);
    }

    this.interactions.markSubmitting(interaction.id);
    try {
      if (this.bindingsConfig.enabled) {
        const binding = this.bindingManager.resolve(sessionId, interaction.bindingId, interaction.turnId);
        if (binding) {
          await this.bindingManager.answer(binding, {
            sessionId,
            bindingId: binding.id,
            turnId: interaction.turnId ?? '',
            kind: interaction.kind,
            externalId: interaction.externalId,
          }, {
            text: input.kind === 'question' ? input.text : undefined,
            answers: input.kind === 'question' ? input.answers : undefined,
            response: input.kind === 'permission' ? input.response : undefined,
          });
          if (binding.executor.provider === 'xpeer' && binding.executor.nodeId
            && this.options.peers.supports?.(binding.executor.nodeId, 'interaction-ack')) {
            this.armInteractionAck(interaction.id);
            return this.interactions.get(interaction.id) ?? interaction;
          }
          return this.interactions.resolve(interaction.id);
        }
      }
      const execution = this.executionsByXSession.get(sessionId);
      if (execution && execution.kind === 'local') {
        if (input.kind === 'permission') {
          await execution.client.replyPermission(execution.agentSessionId, interaction.externalId, input.response);
        } else {
          await execution.client.answerQuestion(execution.agentSessionId, interaction.externalId, {
            text: input.text,
            answers: input.answers,
          });
        }
      } else {
        const remote = this.remoteOutbound.get(sessionId);
        if (!remote || !this.options.peers.isActive(remote.peerId)) {
          throw new Error('INTERACTION_TARGET_UNAVAILABLE');
        }
        if (input.kind === 'permission') {
          this.options.peers.sendTo(
            remote.peerId,
            'permission_reply',
            { sessionId, permissionId: interaction.externalId, response: input.response, interactionId: interaction.id },
            { corrId: sessionId },
          );
        } else {
          this.options.peers.sendTo(
            remote.peerId,
            'answer',
            {
              sessionId,
              questionId: interaction.externalId,
              text: input.text,
              answers: input.answers,
              interactionId: interaction.id,
            },
            { corrId: sessionId },
          );
        }
        if (this.options.peers.supports?.(remote.peerId, 'interaction-ack')) {
          this.armInteractionAck(interaction.id);
          return this.interactions.get(interaction.id) ?? interaction;
        }
      }
      return this.interactions.resolve(interaction.id);
    } catch (error) {
      this.clearInteractionAck(interaction.id);
      this.interactions.fail(interaction.id, (error as Error).message);
      throw error;
    }
  }

  private async replyLegacyPermission(
    sessionId: string,
    permissionId: string,
    response: 'once' | 'always' | 'reject',
  ): Promise<void> {
    const execution = this.executionsByXSession.get(sessionId);
    if (execution && execution.kind === 'local') {
      await execution.client.replyPermission(execution.agentSessionId, permissionId, response);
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

  private async replyLegacyQuestion(
    sessionId: string,
    questionId: string,
    text: string,
    answers?: Record<string, unknown>,
  ): Promise<void> {
    const execution = this.executionsByXSession.get(sessionId);
    if (execution && execution.kind === 'local') {
      await execution.client.answerQuestion(execution.agentSessionId, questionId, { text, answers });
      return;
    }
    const remote = this.remoteOutbound.get(sessionId);
    if (remote) {
      this.options.peers.sendTo(remote.peerId, 'answer', { sessionId, questionId, text, answers }, { corrId: sessionId });
    }
  }

  waitForCompletion(sessionId: string, timeoutMs = this.executionTimeoutMs): Promise<string> {
    const session = this.options.store.sessions.get(sessionId);
    if (session && isTerminal(session.status)) {
      const outcome = this.lastOutcome.get(sessionId);
      if (session.status === 'done') {
        return Promise.resolve(outcome?.text ?? lastAssistantText(this.options.store.messages.list(sessionId)));
      }
      if (session.status === 'error') {
        return Promise.reject(new Error(outcome?.error ?? 'session error'));
      }
      return Promise.resolve('');
    }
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

  /** Send a human reply from an inbound peer session back to its owner session. */
  async replyRemoteSession(sessionId: string, text: string): Promise<{ replyId: string }> {
    const session = this.options.store.sessions.get(sessionId);
    if (!session) {
      throw new Error(`session ${sessionId} not found`);
    }
    if (session.channel !== 'peer' || !session.peerId || !session.remoteSessionId) {
      throw new Error('REMOTE_SESSION_NOT_INBOUND: only inbound peer sessions can use manual reply');
    }
    if (session.status === 'frozen') {
      throw new Error('REMOTE_SESSION_FROZEN: remote session was deleted; only local deletion is allowed');
    }
    const peerId = session.peerId;
    if (!this.options.peers.isActive(peerId)) {
      throw new Error(`peer ${peerId} is not connected`);
    }
    const replyId = randomUUID();
    const payload: PayloadByType['peer.manual_reply'] = {
      sessionId: session.remoteSessionId,
      replyId,
      text,
    };
    this.options.store.messages.append({ sessionId, role: 'peer', content: text, traceId: randomUUID() });
    this.emit({
      type: 'message',
      sessionId,
      at: Date.now(),
      data: { role: 'peer', content: text, peerId, manual: true, direction: 'outbound', replyId },
    });
    if (this.options.peers.supports?.(peerId, 'ack') ?? false) {
      this.persistence.append({
        peerId,
        sessionId: session.remoteSessionId,
        turnId: replyId,
        seq: 1,
        type: 'peer.manual_reply',
        payload,
        critical: true,
      });
    }
    try {
      this.options.peers.sendTo(peerId, 'peer.manual_reply', payload, {
        corrId: session.remoteSessionId,
      });
    } catch (error) {
      this.log.warn('manual reply send failed', { peerId, sessionId, error: (error as Error).message });
      throw error;
    }
    return { replyId };
  }

  private async handlePeerManualReply(envelope: Envelope, peerId: string): Promise<void> {
    const payload = envelope.payload as PayloadByType['peer.manual_reply'];
    const session = this.options.store.sessions.get(payload.sessionId);
    const accepted = Boolean(session && session.channel !== 'peer' && this.isSessionOfPeer(peerId, payload.sessionId));
    if (!accepted) {
      this.sendManualReplyAck(peerId, payload, false, 'SESSION_NOT_OWNED');
      return;
    }
    const cached = this.options.store.inbox.get(peerId, 'peer.manual_reply', payload.replyId);
    if (!cached) {
      this.options.store.messages.append({
        sessionId: payload.sessionId,
        role: 'peer',
        content: payload.text,
        traceId: envelope.traceId,
      });
      this.options.store.inbox.put(peerId, 'peer.manual_reply', payload.replyId, { accepted: true });
      this.emit({
        type: 'message',
        sessionId: payload.sessionId,
        at: Date.now(),
        data: {
          role: 'peer',
          content: payload.text,
          peerId,
          manual: true,
          direction: 'inbound',
          replyId: payload.replyId,
        },
      });
    }
    this.sendManualReplyAck(peerId, payload, true);
  }

  private sendManualReplyAck(
    peerId: string,
    payload: PayloadByType['peer.manual_reply'],
    accepted: boolean,
    reason?: string,
  ): void {
    try {
      this.options.peers.sendTo(
        peerId,
        'peer.manual_reply_ack',
        { sessionId: payload.sessionId, replyId: payload.replyId, accepted, reason },
        { corrId: payload.sessionId },
      );
    } catch (error) {
      this.log.warn('manual reply ack failed', { peerId, error: (error as Error).message });
    }
  }

  private handlePeerManualReplyAck(envelope: Envelope, peerId: string): void {
    const payload = envelope.payload as PayloadByType['peer.manual_reply_ack'];
    this.persistence.ack(peerId, payload.sessionId, payload.replyId, 1);
  }

  async handlePeerEnvelope(envelope: Envelope, peerId: string): Promise<void> {
    const policy = classifyPeerMessage(envelope);
    if (policy === 'manual_reply') {
      await this.handlePeerManualReply(envelope, peerId);
      return;
    }
    if (policy === 'manual_reply_ack') {
      this.handlePeerManualReplyAck(envelope, peerId);
      return;
    }
    const envelopeSessionId = (envelope.payload as { sessionId?: unknown } | undefined)?.sessionId;
    const envelopeBindingId = (envelope.payload as { bindingId?: unknown } | undefined)?.bindingId;
    if (typeof envelopeSessionId === 'string' && REMOTE_PROGRESS_EVENTS.has(envelope.type)) {
      this.touchRemote(
        envelopeSessionId,
        envelope.type,
        typeof envelopeBindingId === 'string' ? envelopeBindingId : undefined,
      );
    }
    if (
      typeof envelopeSessionId === 'string'
      && typeof envelopeBindingId === 'string'
      && (REMOTE_PROGRESS_EVENTS.has(envelope.type) || envelope.type === 'done' || envelope.type === 'error')
    ) {
      const activeBindingId = this.activeBindingBySession.get(envelopeSessionId);
      if (activeBindingId && activeBindingId !== envelopeBindingId) {
        this.log.debug('drop event from inactive binding', {
          sessionId: envelopeSessionId,
          bindingId: envelopeBindingId,
          activeBindingId,
          type: envelope.type,
        });
        return;
      }
    }
    switch (envelope.type) {
      case 'session.open':
        await this.handleSessionOpen(envelope, peerId);
        return;
      case 'session.accept': {
        const payload = envelope.payload as PayloadByType['session.accept'];
        const localSessionId = envelope.corrId;
        const key = `${peerId}:${payload.bindingId ?? localSessionId ?? ''}`;
        if (payload.openId && this.pendingOpenIds.get(key) && this.pendingOpenIds.get(key) !== payload.openId) {
          this.failOutboxRow(peerId, localSessionId ?? '', payload.openId, 1);
          return;
        }
        if (payload.bindingId) {
          const binding = this.bindingManager.get(payload.bindingId);
          if (binding) {
            this.options.store.bindings.update(binding.id, {
              state: 'active',
              remoteRef: payload.remoteSessionId,
              profileId: payload.profileId ?? binding.profileId,
              lastUsedAt: Date.now(),
            });
          }
        }
        if (localSessionId) {
          this.options.store.sessions.update(localSessionId, {
            peerId,
            remoteSessionId: payload.remoteSessionId,
            remoteAgentId: payload.agentId,
            remoteInstanceId: payload.instanceId,
            remoteProfileId: payload.profileId,
            status: 'running',
          });
          const acceptedSession = this.options.store.sessions.get(localSessionId);
          if (acceptedSession?.turnId && payload.agentId) {
            const identity = agentIdentity({
              scope: 'peer',
              peerId,
              peerName: this.options.store.turns.get(acceptedSession.turnId)?.agentPeerName ?? peerId,
              agentId: payload.agentId,
              instanceId: payload.instanceId,
            });
            this.options.store.turns.update(acceptedSession.turnId, this.turnAgentFields(identity));
          }
          this.persistence.ack(peerId, localSessionId, payload.openId ?? localSessionId, 1);
        }
        this.pendingOpenIds.delete(key);
        const pending = this.pendingOpens.get(key);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingOpens.delete(key);
          pending.resolve(payload.remoteSessionId);
        }
        return;
      }
      case 'session.reject': {
        const localSessionId = envelope.corrId;
        const rejectPayload = envelope.payload as PayloadByType['session.reject'];
        const key = `${peerId}:${rejectPayload.bindingId ?? localSessionId ?? ''}`;
        if (rejectPayload.bindingId) {
          const binding = this.bindingManager.get(rejectPayload.bindingId);
          if (binding) {
            this.options.store.bindings.update(binding.id, {
              state: 'failed',
              lastError: rejectPayload.reason,
            });
          }
        }
        const pendingOpenId = this.pendingOpenIds.get(key);
        if (rejectPayload.openId && pendingOpenId && pendingOpenId !== rejectPayload.openId) {
          this.failOutboxRow(peerId, localSessionId ?? '', rejectPayload.openId, 1);
          return;
        }
        this.pendingOpenIds.delete(key);
        const pending = this.pendingOpens.get(key);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingOpens.delete(key);
        }
        if (localSessionId) this.persistence.ack(peerId, localSessionId, rejectPayload.openId ?? localSessionId, 1);
        pending?.reject(new Error(rejectPayload.reason));
        return;
      }
      case 'prompt': {
        const payload = envelope.payload as PayloadByType['prompt'];
        await this.handleInboundPrompt(payload, peerId, envelope);
        return;
      }
      case 'chunk': {
        const payload = envelope.payload as PayloadByType['chunk'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        this.handleRemoteResult(peerId, payload.sessionId, payload.turnId, payload.seq, 'chunk', () =>
          this.onRemoteChunk(payload.sessionId, payload),
        );
        return;
      }
      case 'chunk.batch': {
        const payload = envelope.payload as PayloadByType['chunk.batch'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        this.handleRemoteResult(peerId, payload.sessionId, payload.turnId, payload.seq, 'chunk.batch', () =>
          this.onRemoteBatch(payload),
        );
        return;
      }
      case 'tool': {
        const payload = envelope.payload as PayloadByType['tool'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        this.handleRemoteResult(peerId, payload.sessionId, payload.turnId, payload.seq, 'tool', () =>
          this.emit({ type: 'tool', sessionId: payload.sessionId, turnId: payload.turnId, seq: payload.seq, at: Date.now(), data: payload }),
        );
        return;
      }
      case 'question': {
        const payload = envelope.payload as PayloadByType['question'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        const deliver = () => {
          this.options.store.sessions.update(payload.sessionId, { status: 'waiting' });
          this.interactions.create({
            sessionId: payload.sessionId,
            peerId,
            turnId: payload.turnId,
            bindingId: payload.bindingId,
            channel: 'peer',
            kind: 'question',
            externalId: payload.questionId,
            source: 'peer',
            payload,
          });
          this.emit({
            type: 'question',
            sessionId: payload.sessionId,
            turnId: payload.turnId,
            seq: payload.seq,
            at: Date.now(),
            data: payload,
          });
          this.emit({ type: 'status', sessionId: payload.sessionId, turnId: payload.turnId, at: Date.now(), data: { status: 'waiting' } });
        };
        if (payload.seq === undefined) {
          deliver();
        } else {
          this.handleRemoteResult(peerId, payload.sessionId, payload.turnId, payload.seq, 'question', deliver);
        }
        return;
      }
      case 'permission': {
        const payload = envelope.payload as PayloadByType['permission'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        const deliver = () => {
          this.options.store.sessions.update(payload.sessionId, { status: 'waiting' });
          this.interactions.create({
            sessionId: payload.sessionId,
            peerId,
            turnId: payload.turnId,
            bindingId: payload.bindingId,
            channel: 'peer',
            kind: 'permission',
            externalId: payload.permissionId,
            source: 'peer',
            payload,
          });
          this.emit({
            type: 'permission',
            sessionId: payload.sessionId,
            turnId: payload.turnId,
            seq: payload.seq,
            at: Date.now(),
            data: payload,
          });
          this.emit({ type: 'status', sessionId: payload.sessionId, turnId: payload.turnId, at: Date.now(), data: { status: 'waiting' } });
        };
        if (payload.seq === undefined) {
          deliver();
        } else {
          this.handleRemoteResult(peerId, payload.sessionId, payload.turnId, payload.seq, 'permission', deliver);
        }
        return;
      }
      case 'done': {
        const payload = envelope.payload as PayloadByType['done'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        const deliver = () => this.onRemoteDone(payload.sessionId, payload);
        if (payload.seq === undefined) {
          deliver();
        } else {
          this.handleRemoteResult(peerId, payload.sessionId, payload.turnId, payload.seq, 'done', deliver);
        }
        return;
      }
      case 'error': {
        const payload = envelope.payload as PayloadByType['error'];
        if (!payload.sessionId) {
          return;
        }
        const sessionId = payload.sessionId;
        if (!this.isSessionOfPeer(peerId, sessionId)) return;
        const deliver = () => this.onRemoteError(sessionId, payload.message, payload.code, payload.turnId, payload.bindingId);
        if (payload.seq === undefined) {
          deliver();
        } else {
          this.handleRemoteResult(peerId, sessionId, payload.turnId, payload.seq, 'error', deliver);
        }
        return;
      }
      case 'cancel': {
        const payload = envelope.payload as PayloadByType['cancel'];
        const mode = payload.mode ?? 'session';
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) {
          this.options.peers.sendTo(
            peerId,
            'cancel_ack',
            { sessionId: payload.sessionId, bindingId: payload.bindingId, cancelId: payload.cancelId, turnId: payload.turnId, mode, state: 'unknown' },
            { corrId: payload.sessionId },
          );
          return;
        }
        const localId = `${peerId}~${payload.bindingId ?? payload.sessionId}`;
        const inbound = this.executionsByXSession.get(localId);
        if (inbound) {
          // A follow-up prompt may already be in flight. Let it wait for the
          // abort to finish instead of racing and being cancelled by it.
          const aborting = (async () => {
            if (mode === 'turn') {
              await this.abortInboundTurn(localId, inbound);
            } else {
              await this.cancelInbound(localId, inbound, payload.cancelId);
            }
          })();
          this.inboundAborts.set(localId, aborting);
          try {
            await aborting;
          } finally {
            if (this.inboundAborts.get(localId) === aborting) this.inboundAborts.delete(localId);
          }
        } else if (mode === 'session') {
          await this.cancel(payload.sessionId);
        }
        this.options.peers.sendTo(
          peerId,
          'cancel_ack',
          { sessionId: payload.sessionId, bindingId: payload.bindingId, cancelId: payload.cancelId, turnId: payload.turnId, mode, state: 'cancelled' },
          { corrId: payload.sessionId },
        );
        return;
      }
      case 'cancel_ack': {
        const payload = envelope.payload as PayloadByType['cancel_ack'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        const mode = payload.mode ?? 'session';
        if (mode === 'turn') {
          const remote = this.remoteOf(payload.sessionId, payload.bindingId);
          // If the binding was already removed by timeout/close, this is a
          // stale cancel ack and must not overwrite the terminal error.
          if (!remote) return;
          if (payload.turnId && remote.turnId && remote.turnId !== payload.turnId) {
            return;
          }
          this.clearRemoteTimeout(payload.sessionId, payload.bindingId);
          if (payload.bindingId) {
            const binding = this.bindingManager.get(payload.bindingId);
            if (binding) this.options.store.bindings.update(binding.id, { state: 'idle' });
          }
          this.finishTurn(payload.sessionId, 'cancelled', { turnId: payload.turnId });
          return;
        }
        this.clearRemoteTimeout(payload.sessionId, payload.bindingId);
        if (payload.bindingId) {
          this.remoteByBinding.delete(payload.bindingId);
          const binding = this.bindingManager.get(payload.bindingId);
          if (binding) this.options.store.bindings.update(binding.id, { state: 'closed' });
        }
        if (this.remoteOutbound.get(payload.sessionId)?.bindingId === payload.bindingId || !payload.bindingId) {
          this.remoteOutbound.delete(payload.sessionId);
        }
        this.failPendingOutbox(payload.sessionId, peerId);
        this.options.store.sessions.update(payload.sessionId, {
          status: 'cancelled',
          queueState: 'idle',
          remoteSessionId: undefined,
        });
        this.finishTurn(payload.sessionId, 'cancelled');
        return;
      }
      case 'session.close': {
        const payload = envelope.payload as PayloadByType['session.close'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        const localId = `${peerId}~${payload.bindingId ?? payload.sessionId}`;
        const inbound = this.executionsByXSession.get(localId);
        if (inbound) {
          await this.cancelInbound(localId, inbound, undefined, payload.reason ?? 'closed');
        }
        if (payload.openId) {
          this.options.store.inbox.remove(peerId, 'session.open', payload.openId);
        }
        const closeStatus: SessionStatus = payload.reason === 'deleted' ? 'frozen' : 'cancelled';
        if (this.options.store.sessions.get(localId)) {
          this.options.store.sessions.update(localId, { status: closeStatus, queueState: 'idle' });
          this.interactions.resolveSession(localId);
          this.emit({ type: 'status', sessionId: localId, at: Date.now(), data: { status: closeStatus } });
        }
        const remote = this.remoteOutbound.get(payload.sessionId);
        if (remote) {
          this.clearRemoteTimeout(payload.sessionId);
          this.remoteOutbound.delete(payload.sessionId);
          this.options.store.sessions.update(payload.sessionId, { status: 'cancelled', queueState: 'idle' });
        }
        this.trySendTo(
          peerId,
          'session.closed',
          { sessionId: payload.sessionId, bindingId: payload.bindingId, reason: payload.reason ?? 'closed', openId: payload.openId },
          { corrId: payload.sessionId },
        );
        return;
      }
      case 'session.closed': {
        const payload = envelope.payload as PayloadByType['session.closed'];
        const closeKey = payload.bindingId ?? payload.openId;
        if (closeKey) {
          const resolveClose = this.pendingBindingCloses.get(closeKey);
          if (resolveClose) {
            this.pendingBindingCloses.delete(closeKey);
            resolveClose();
          }
        }
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        const remote = this.remoteOf(payload.sessionId, payload.bindingId);
        const openKey = payload.bindingId ?? payload.sessionId;
        const pendingOpenId = this.pendingOpenIds.get(`${peerId}:${openKey}`);
        if (payload.openId && ((remote && remote.openId !== payload.openId) || (pendingOpenId && pendingOpenId !== payload.openId))) {
          // A late close for an older open attempt must not cancel the new one.
          return;
        }
        this.clearRemoteTimeout(payload.sessionId, payload.bindingId);
        if (payload.bindingId) {
          this.remoteByBinding.delete(payload.bindingId);
          const binding = this.bindingManager.get(payload.bindingId);
          if (binding) this.options.store.bindings.update(binding.id, { state: 'closed' });
        }
        if (this.remoteOutbound.get(payload.sessionId)?.bindingId === payload.bindingId || !payload.bindingId) {
          this.remoteOutbound.delete(payload.sessionId);
        }
        this.failPendingOutbox(payload.sessionId, peerId);
        this.options.store.sessions.update(payload.sessionId, {
          status: 'cancelled',
          queueState: 'idle',
          remoteSessionId: undefined,
        });
        this.finishTurn(payload.sessionId, 'cancelled');
        return;
      }
      case 'prompt_ack': {
        const payload = envelope.payload as PayloadByType['prompt_ack'];
        this.persistence.ack(peerId, payload.sessionId, payload.promptId ?? payload.turnId ?? 'legacy', 1);
        this.clearPendingPrompt(payload.sessionId);
        return;
      }
      case 'drain':
      case 'bye':
        return;
      case 'chunk_ack': {
        const payload = envelope.payload as PayloadByType['chunk_ack'];
        this.persistence.ack(peerId, payload.sessionId, payload.turnId ?? 'legacy', payload.seq);
        return;
      }
      case 'resume': {
        const payload = envelope.payload as PayloadByType['resume'];
        const sessions = payload.sessions.map((entry) => {
          const direct = this.options.store.sessions.get(entry.sessionId);
          const inbound = this.options.store.sessions.get(`${peerId}~${entry.sessionId}`);
          const session = direct ?? inbound;
          return {
            sessionId: entry.sessionId,
            turnId: entry.turnId,
            lastSeq: this.persistence.lastInbound(peerId, entry.sessionId, entry.turnId ?? 'legacy'),
            status: session?.status ?? 'unknown',
            resumable: Boolean(session),
          };
        });
        this.options.peers.sendTo(peerId, 'resume.state', { sessions }, { corrId: envelope.traceId });
        return;
      }
      case 'resume.state': {
        const payload = envelope.payload as PayloadByType['resume.state'];
        const timer = this.resumeTimers.get(peerId);
        if (timer) {
          clearTimeout(timer);
          this.resumeTimers.delete(peerId);
        }
        for (const entry of payload.sessions) {
          this.persistence.ackUpTo(peerId, entry.sessionId, entry.turnId ?? 'legacy', entry.lastSeq);
        }
        this.replayOutbox(peerId);
        return;
      }
      case 'answer': {
        const payload = envelope.payload as PayloadByType['answer'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        if (this.isDuplicateInteractionReply(peerId, payload.interactionId)) {
          this.sendInteractionAck(peerId, payload.sessionId, payload.interactionId, true);
          return;
        }
        try {
          const inbound = this.executionsByXSession.get(`${peerId}~${payload.bindingId ?? payload.sessionId}`);
          if (inbound) {
            await inbound.client.answerQuestion(inbound.agentSessionId, payload.questionId, {
              text: payload.text,
              answers: payload.answers,
            });
          } else {
            await this.answerQuestion(payload.sessionId, payload.questionId, payload.text ?? '', payload.answers);
          }
          this.rememberInteractionReply(peerId, payload.interactionId);
          this.sendInteractionAck(peerId, payload.sessionId, payload.interactionId, true);
        } catch (error) {
          this.sendInteractionAck(peerId, payload.sessionId, payload.interactionId, false, (error as Error).message);
        }
        return;
      }
      case 'permission_reply': {
        const payload = envelope.payload as PayloadByType['permission_reply'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        if (this.isDuplicateInteractionReply(peerId, payload.interactionId)) {
          this.sendInteractionAck(peerId, payload.sessionId, payload.interactionId, true);
          return;
        }
        try {
          const inbound = this.executionsByXSession.get(`${peerId}~${payload.bindingId ?? payload.sessionId}`);
          if (inbound) {
            await inbound.client.replyPermission(inbound.agentSessionId, payload.permissionId, payload.response);
          } else {
            await this.approve(payload.sessionId, payload.permissionId, payload.response);
          }
          this.rememberInteractionReply(peerId, payload.interactionId);
          this.sendInteractionAck(peerId, payload.sessionId, payload.interactionId, true);
        } catch (error) {
          this.sendInteractionAck(peerId, payload.sessionId, payload.interactionId, false, (error as Error).message);
        }
        return;
      }
      case 'interaction_ack': {
        const payload = envelope.payload as PayloadByType['interaction_ack'];
        if (!this.isSessionOfPeer(peerId, payload.sessionId)) return;
        this.clearInteractionAck(payload.interactionId);
        if (!this.interactions.get(payload.interactionId)) return;
        if (payload.ok) {
          this.interactions.resolve(payload.interactionId);
        } else {
          this.interactions.fail(payload.interactionId, payload.error ?? 'PEER_INTERACTION_FAILED');
        }
        return;
      }
      default:
        this.log.debug('unhandled peer envelope', { type: envelope.type, peerId });
    }
  }

  private armInteractionAck(interactionId: string): void {
    this.clearInteractionAck(interactionId);
    const timer = setTimeout(() => {
      this.interactionAckTimers.delete(interactionId);
      const current = this.interactions.get(interactionId);
      if (current?.status === 'submitting') {
        this.interactions.fail(interactionId, 'INTERACTION_ACK_TIMEOUT');
      }
    }, 15000);
    timer.unref?.();
    this.interactionAckTimers.set(interactionId, timer);
  }

  private clearInteractionAck(interactionId: string): void {
    const timer = this.interactionAckTimers.get(interactionId);
    if (timer) {
      clearTimeout(timer);
      this.interactionAckTimers.delete(interactionId);
    }
  }

  private isDuplicateInteractionReply(peerId: string, interactionId: string | undefined): boolean {
    return Boolean(interactionId && this.options.store.inbox.get(peerId, 'interaction_reply', interactionId));
  }

  private rememberInteractionReply(peerId: string, interactionId: string | undefined): void {
    if (interactionId) {
      this.options.store.inbox.put(peerId, 'interaction_reply', interactionId, { accepted: true });
    }
  }

  private sendInteractionAck(
    peerId: string,
    sessionId: string,
    interactionId: string | undefined,
    ok: boolean,
    error?: string,
  ): void {
    if (!interactionId || !(this.options.peers.supports?.(peerId, 'interaction-ack') ?? false)) return;
    this.options.peers.sendTo(
      peerId,
      'interaction_ack',
      { sessionId, interactionId, ok, error },
      { corrId: sessionId },
    );
  }

  private isSessionOfPeer(peerId: string, sessionId: string): boolean {
    const session = this.options.store.sessions.get(sessionId);
    if (session?.peerId === peerId) {
      return true;
    }
    const inbound = this.options.store.sessions.get(`${peerId}~${sessionId}`);
    if (inbound?.channel === 'peer' && inbound.peerId === peerId) {
      return true;
    }
    // Binding-based inbound sessions are keyed by `${peerId}~${bindingId}` while
    // payload.sessionId remains the caller's X session id. Match by remote id.
    if (this.options.store.sessions.findByRemoteSession(peerId, sessionId)) {
      return true;
    }
    if (this.remoteOutbound.get(sessionId)?.peerId === peerId) return true;
    for (const binding of this.bindingManager.list(sessionId)) {
      if (binding.executor.provider === 'xpeer' && binding.executor.nodeId === peerId) return true;
    }
    return false;
  }

  onPeerClosed(peerId: string): void {
    for (const key of [...this.inboundAborts.keys()]) {
      if (key.startsWith(`${peerId}~`)) this.inboundAborts.delete(key);
    }
    const resumeTimer = this.resumeTimers.get(peerId);
    if (resumeTimer) {
      clearTimeout(resumeTimer);
      this.resumeTimers.delete(peerId);
    }
    for (const [sessionId, remote] of [...this.remoteOutbound.entries()]) {
      if (remote.peerId === peerId) {
        this.clearRemoteTimeout(sessionId, remote.bindingId);
        this.remoteOutbound.delete(sessionId);
      }
    }
    this.bindingManager.markPeerStale(peerId);
    for (const [bindingId, remote] of [...this.remoteByBinding.entries()]) {
      if (remote.peerId !== peerId) continue;
      if (remote.timer) clearTimeout(remote.timer);
      this.remoteByBinding.delete(bindingId);
    }
    for (const [sessionId, entry] of [...this.pendingPrompts.entries()]) {
      if (entry.peerId === peerId) {
        this.clearPendingPrompt(sessionId);
      }
    }
    for (const session of this.options.store.sessions.list(1000)) {
      if (session.peerId !== peerId) {
        continue;
      }
      if (session.channel === 'peer') {
        if (!['opening', 'routing', 'queued', 'running', 'waiting', 'cancelling'].includes(session.status)) {
          continue;
        }
        const queue = this.queues.get(session.id);
        if (queue) {
          queue.items = [];
        }
        const execution = this.executionsByXSession.get(session.id);
        if (execution) {
          this.finishExecution(execution, new Error('peer disconnected'), 'error');
        }
        this.options.store.sessions.update(session.id, { status: 'interrupted', queueState: 'idle' });
        this.emit({ type: 'status', sessionId: session.id, at: Date.now(), data: { status: 'interrupted' } });
        continue;
      }
      if (session.status === 'running' || session.status === 'queued' || session.status === 'waiting') {
        const queue = this.queues.get(session.id);
        if (queue) {
          queue.items = [];
        }
        this.options.store.sessions.update(session.id, { status: 'interrupted', queueState: 'idle' });
        this.finishTurn(session.id, 'interrupted', { error: 'peer disconnected' });
      }
    }
  }

  onPeerActive(peerId: string): void {
    const supportsResume = this.options.peers.supports?.(peerId, 'resume') ?? false;
    const pending = this.persistence.listPending(peerId);
    if (supportsResume && pending.length > 0) {
      const sessions = new Map<string, { sessionId: string; turnId: string }>();
      for (const row of pending) {
        sessions.set(`${row.sessionId}:${row.turnId}`, { sessionId: row.sessionId, turnId: row.turnId });
      }
      this.options.peers.sendTo(
        peerId,
        'resume',
        { sessions: [...sessions.values()].map((entry) => ({ ...entry, lastAckedSeq: 0 })) },
        { corrId: randomUUID() },
      );
      const existing = this.resumeTimers.get(peerId);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        this.resumeTimers.delete(peerId);
        this.replayOutbox(peerId, true);
      }, 3000);
      timer.unref?.();
      this.resumeTimers.set(peerId, timer);
    } else {
      this.replayOutbox(peerId);
    }
    this.resendPendingPrompts(peerId);
  }

  private replayOutbox(peerId: string, increment = false): void {
    const maxAttempts = 5;
    for (const row of this.persistence.listPending(peerId)) {
      const session = this.options.store.sessions.get(row.sessionId);
      if (!session || session.status === 'cancelled' || session.status === 'frozen') {
        this.failOutboxRow(row.peerId, row.sessionId, row.turnId, row.seq);
        continue;
      }
      if (row.attempts >= maxAttempts) {
        this.failOutboxRow(row.peerId, row.sessionId, row.turnId, row.seq);
        continue;
      }
      try {
        this.options.peers.sendTo(peerId, row.type as MessageType, JSON.parse(row.payload) as never, {
          corrId: row.sessionId,
        });
        if (increment) {
          this.persistence.incrementAttempt(peerId, row.sessionId, row.turnId, row.seq);
        }
      } catch (error) {
        this.log.warn('outbox replay failed', { peerId, error: (error as Error).message });
        return;
      }
    }
  }

  private failOutboxRow(peerId: string, sessionId: string, turnId: string, seq: number): void {
    if (this.persistence.fail) {
      this.persistence.fail(peerId, sessionId, turnId, seq);
    } else {
      this.persistence.ack(peerId, sessionId, turnId, seq);
    }
  }

  private retryOutbox(): void {
    for (const peerId of this.options.peers.getActivePeerIds()) {
      this.replayOutbox(peerId, true);
    }
    this.persistence.pruneAcked?.();
  }

  private clearPendingPrompt(sessionId: string): void {
    const entry = this.pendingPrompts.get(sessionId);
    if (entry?.timer) {
      clearTimeout(entry.timer);
    }
    this.pendingPrompts.delete(sessionId);
  }

  private trackPrompt(sessionId: string, peerId: string, payload: PayloadByType['prompt'], meta: SendMeta): void {
    const previous = this.pendingPrompts.get(sessionId);
    if (previous?.timer) {
      clearTimeout(previous.timer);
    }
    const entry = { peerId, payload, meta, attempts: 0, timer: undefined as NodeJS.Timeout | undefined };
    this.pendingPrompts.set(sessionId, entry);
    const schedule = () => {
      entry.timer = setTimeout(() => {
        const current = this.pendingPrompts.get(sessionId);
        if (current !== entry || entry.attempts >= 3) {
          return;
        }
        if (!this.options.peers.isActive(peerId)) {
          return;
        }
        try {
          this.options.peers.sendTo(peerId, 'prompt', payload, meta);
          entry.attempts += 1;
          schedule();
        } catch {
          // keep for reconnect
        }
      }, 5000);
      entry.timer.unref?.();
    };
    schedule();
  }

  private resendPendingPrompts(peerId: string): void {
    for (const [sessionId, entry] of this.pendingPrompts) {
      if (entry.peerId !== peerId || entry.attempts >= 3) {
        continue;
      }
      try {
        this.options.peers.sendTo(peerId, 'prompt', entry.payload, entry.meta);
        entry.attempts += 1;
        this.log.info('resent pending prompt', { sessionId, peerId, attempts: entry.attempts });
      } catch {
        // keep for the next reconnect
      }
    }
  }

  // ----- queue -----

  private enqueue(sessionId: string, item: QueueItem): boolean {
    if (this.stopping) {
      return false;
    }
    let queue = this.queues.get(sessionId);
    if (!queue) {
      queue = { running: false, items: [] };
      this.queues.set(sessionId, queue);
    }
    if (queue.items.length >= this.maxQueuePerSession) {
      this.options.store.turns.update(item.turnId, {
        status: 'error',
        errorCode: 'QUEUE_TIMEOUT',
        finishedAt: Date.now(),
      });
      if (item.kind === 'inbound' && item.peerId) {
        this.options.peers.sendTo(
          item.peerId,
          'error',
          {
            sessionId: String((item.envelope?.payload as { sessionId?: string } | undefined)?.sessionId ?? ''),
            turnId: item.turnId,
            code: 'QUEUE_TIMEOUT',
            retryable: true,
            message: 'session queue is full',
          },
          { corrId: item.turnId },
        );
      }
      return false;
    }
    queue.items.push(item);
    if (queue.running) {
      this.options.store.sessions.update(sessionId, { queueState: 'queued' });
      this.emit({
        type: 'status',
        sessionId,
        turnId: item.turnId,
        at: Date.now(),
        data: { status: 'queued', queueState: 'queued' },
      });
      return true;
    }
    this.startNext(sessionId);
    return true;
  }

  private startNext(sessionId: string): void {
    if (this.stopping) {
      return;
    }
    const queue = this.queues.get(sessionId);
    if (!queue) return;
    if (queue.running) {
      if (this.isZombieQueue(sessionId, queue)) {
        const turnId = queue.current?.turnId;
        this.log.warn('queue zombie detected', { sessionId, turnId });
        this.finishTurn(sessionId, 'error', { error: 'QUEUE_ZOMBIE', turnId });
      }
      return;
    }
    const item = queue.items.shift();
    if (!item) {
      if (this.options.store.sessions.get(sessionId)) {
        this.options.store.sessions.update(sessionId, { queueState: 'idle' });
      }
      return;
    }
    queue.running = true;
    queue.current = item;
    if (!this.options.store.turns.get(item.turnId)) {
      this.options.store.turns.create({
        id: item.turnId,
        sessionId,
        promptId: item.promptId,
        status: 'running',
        ...this.turnAgentFields(this.decisionAgentIdentity(item.decision)),
      });
    }
    this.options.store.sessions.update(sessionId, {
      queueState: 'running',
      status: 'running',
      turnId: item.turnId,
    });
    this.options.store.turns.update(item.turnId, { status: 'running' });
    this.emit({ type: 'status', sessionId, turnId: item.turnId, at: Date.now(), data: { status: 'running' } });

    if (this.bindingsConfig.enabled && item.kind !== 'inbound') {
      void this.runBinding(sessionId, item).catch((error) => {
        this.fail(sessionId, (error as Error).message);
      });
      return;
    }
    if (item.kind === 'local') {
      void this.runLocal(sessionId, item).catch((error) => {
        this.fail(sessionId, (error as Error).message);
      });
      return;
    }
    if (item.kind === 'peer') {
      void this.runRemote(sessionId, item).catch((error) => {
        this.fail(sessionId, (error as Error).message);
      });
      return;
    }
    void this.runInboundTurn(sessionId, item).catch((error) => {
      const execution = this.executionsByXSession.get(sessionId);
      if (execution) {
        this.finishExecution(execution, error as Error);
      } else {
        this.finishTurn(sessionId, 'error', { error: (error as Error).message, turnId: item.turnId });
      }
    });
  }

  private isZombieQueue(sessionId: string, queue: QueueState): boolean {
    const current = queue.current;
    if (!current) return true;
    const turn = this.options.store.turns.get(current.turnId);
    if (!turn) return true;
    if (['done', 'error', 'cancelled', 'interrupted'].includes(turn.status)) return true;
    const age = Date.now() - turn.startedAt;
    if (age <= this.openTimeoutMs) return false;
    if (current.kind === 'local') return !this.executionsByXSession.has(sessionId) && !this.remoteOutbound.has(sessionId);
    if (current.kind === 'peer') return !this.remoteOutbound.has(sessionId);
    if (current.kind === 'inbound') return !this.executionsByXSession.has(sessionId);
    return false;
  }

  private draftKey(sessionId: string, turnId: string): string {
    return `${sessionId}:${turnId}`;
  }

  private lastMessageSeq(sessionId: string): number {
    const messages = this.options.store.messages.list(sessionId);
    return messages.length > 0 ? messages[messages.length - 1].seq : 0;
  }

  private recordAssistantChunk(sessionId: string, turnId: string, text: string): void {
    if (!text) return;
    const key = this.draftKey(sessionId, turnId);
    let draft = this.drafts.get(key);
    if (!draft) {
      const message = this.options.store.messages.append({
        sessionId,
        role: 'assistant',
        content: text,
        traceId: randomUUID(),
        status: 'streaming',
        turnId,
      });
      draft = { message, sessionId, turnId, text, lastFlushAt: Date.now() };
      this.drafts.set(key, draft);
      return;
    }
    draft.text += text;
    if (Date.now() - draft.lastFlushAt >= 300) {
      this.flushAssistantDraft(draft);
      return;
    }
    if (!draft.timer) {
      draft.timer = setTimeout(() => {
        draft!.timer = undefined;
        this.flushAssistantDraft(draft!);
      }, 300);
      draft.timer.unref?.();
    }
  }

  private flushAssistantDraft(draft: AssistantDraft): void {
    draft.lastFlushAt = Date.now();
    this.options.store.messages.updateContent(draft.message.id, {
      content: draft.text,
      status: 'streaming',
    });
  }

  private finalizeAssistantMessage(
    sessionId: string,
    turnId: string,
    text: string,
    status: StoredMessage['status'] = 'done',
    sourceMessageId?: string,
    textHash?: string,
  ): string {
    const key = this.draftKey(sessionId, turnId);
    const draft = this.drafts.get(key);
    if (draft) {
      if (draft.timer) clearTimeout(draft.timer);
      this.drafts.delete(key);
      const decided = chooseFinalizedText({
        draftText: draft.text,
        finalText: text,
        textHash,
      });
      if (decided.diverged) {
        this.localDraftDiverged += 1;
        this.log.warn('local draft diverged from finalized text', {
          sessionId,
          turnId,
          draftLength: draft.text.length,
          finalLength: text.length,
          authoritative: decided.authoritative,
        });
      }
      const content = decided.text;
      this.options.store.messages.updateContent(draft.message.id, {
        content,
        status,
        sourceMessageId,
      });
      this.persistTurnOutput(sessionId, turnId, content, status, sourceMessageId);
      return content;
    }
    if (!text && status !== 'done') return '';
    this.options.store.messages.append({
      sessionId,
      role: 'assistant',
      content: text,
      traceId: randomUUID(),
      status,
      turnId,
      sourceMessageId,
    });
    this.persistTurnOutput(sessionId, turnId, text, status, sourceMessageId);
    return text;
  }

  private persistTurnOutput(
    sessionId: string,
    turnId: string,
    text: string,
    status: StoredMessage['status'],
    sourceMessageId?: string,
  ): void {
    if (!this.options.store.turnOutputs.hasTextParts(turnId)) {
      this.options.store.turnOutputs.upsertPart({
        sessionId,
        turnId,
        messageId: 'turn',
        partId: 'aggregate',
        kind: 'text',
        ordinal: 1,
        text,
        status: status === 'streaming' ? 'streaming' : status,
      });
    }
    this.options.store.turnOutputs.finalize({
      sessionId,
      turnId,
      text,
      status,
      finalMessageId: sourceMessageId,
      sourceMessageIds: sourceMessageId ? [sourceMessageId] : [],
    });
  }

  private failAssistantDraft(sessionId: string, turnId: string | undefined, status: StoredMessage['status']): void {
    if (!turnId) return;
    const key = this.draftKey(sessionId, turnId);
    const draft = this.drafts.get(key);
    if (!draft) return;
    if (draft.timer) clearTimeout(draft.timer);
    this.drafts.delete(key);
    this.options.store.messages.updateContent(draft.message.id, {
      content: draft.text,
      status,
    });
    this.persistTurnOutput(sessionId, turnId, draft.text, status);
  }

  private finishTurn(
    sessionId: string,
    outcome: TurnOutcome,
    details: { text?: string; error?: string; turnId?: string } = {},
  ): void {
    const session = this.options.store.sessions.get(sessionId);
    const queue = this.queues.get(sessionId);
    const item = queue?.current;
    const turnId = details.turnId ?? item?.turnId ?? session?.turnId;
    if (outcome !== 'done' && turnId) {
      this.failAssistantDraft(sessionId, turnId, outcome === 'cancelled' ? 'cancelled' : 'error');
    }
    if (turnId) {
      this.options.store.turns.update(turnId, {
        status: outcome,
        errorCode: outcome === 'error' ? details.error : undefined,
        finishedAt: Date.now(),
      });
    }
    if (session && outcome !== 'waiting') {
      const status: SessionStatus =
        outcome === 'done'
          ? 'done'
          : outcome === 'error'
            ? 'error'
            : outcome === 'cancelled'
              ? 'cancelled'
              : 'interrupted';
      this.options.store.sessions.update(sessionId, { status, queueState: 'idle', turnId: undefined });
    }
    if (queue) {
      queue.running = false;
      queue.current = undefined;
    }
    if (outcome === 'done') {
      this.lastOutcome.set(sessionId, { status: 'done', text: details.text });
      this.emit({ type: 'status', sessionId, turnId, at: Date.now(), data: { status: 'done' } });
      this.resolveCompletion(sessionId, details.text ?? '');
    } else if (outcome === 'error') {
      this.lastOutcome.set(sessionId, { status: 'error', error: details.error });
      this.emit({ type: 'status', sessionId, turnId, at: Date.now(), data: { status: 'error' } });
      this.rejectCompletion(sessionId, new Error(details.error ?? 'session error'));
    } else if (outcome === 'cancelled') {
      this.lastOutcome.set(sessionId, { status: 'cancelled' });
      this.emit({ type: 'status', sessionId, turnId, at: Date.now(), data: { status: 'cancelled' } });
      this.resolveCompletion(sessionId, '');
    } else if (outcome === 'interrupted') {
      this.options.store.sessions.update(sessionId, { status: 'interrupted' });
      this.emit({ type: 'status', sessionId, turnId, at: Date.now(), data: { status: 'interrupted' } });
      this.rejectCompletion(sessionId, new Error(details.error ?? 'interrupted'));
    }
    if (outcome !== 'waiting') {
      this.interactions.resolveSession(sessionId);
    }
    if (queue && queue.items.length > 0 && !this.stopping) {
      setImmediate(() => this.startNext(sessionId));
    }
  }

  // ----- local execution -----

  private buildLocalHistoryPrompt(sessionId: string, currentText: string): string {
    const messages = this.options.store.messages.listForDisplay(sessionId);
    let currentIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user' && messages[i].content === currentText) {
        currentIndex = i;
        break;
      }
    }
    const failedTurns = new Set(
      this.options.store.turns
        .listBySession(sessionId, 1000)
        .filter((turn) => ['error', 'cancelled', 'interrupted'].includes(turn.status))
        .map((turn) => turn.id),
    );
    const historyMessages = (currentIndex >= 0 ? messages.slice(0, currentIndex) : messages)
      .filter((message) => !message.turnId || !failedTurns.has(message.turnId))
      .slice(-100);
    if (historyMessages.length === 0) return currentText;
    const history = historyMessages
      .map((message) => `${message.role}: ${message.content}`)
      .join('\n\n');
    return `【历史对话】\n${history}\n\n【当前消息】\n${currentText}`;
  }

  /**
   * Resolve the agent-side session for an X session.
   *
   * Reuse order: live cache -> persisted session -> new session. Persisted IDs
   * are validated against provider/profile and, when supported, probed for
   * liveness before being reused. A missing session is replaced; a failed probe
   * keeps the ID so transient agent errors do not silently discard context.
   */
  private async resolveAgentSession(input: {
    xSessionId: string;
    client: AgentClient;
    profileId: string;
    title: string;
    model?: string;
    agent?: string;
    directory?: string;
    cached?: { profileId: string; provider: string; agentSessionId: string };
    persistedAgentSessionId?: string;
    persistedProfileId?: string;
    persistedProvider?: string;
  }): Promise<{ agentSessionId: string; created: boolean; reused: boolean }> {
    const provider = input.client.provider;
    const providerMatches = (value?: string) => (value ?? 'opencode') === provider;
    const canReuse = input.client.capabilities.sessionReuse;
    const cachedId =
      canReuse
        && input.cached
        && input.cached.profileId === input.profileId
        && providerMatches(input.cached.provider)
        ? input.cached.agentSessionId
        : undefined;
    const persistedId =
      canReuse
        && input.persistedAgentSessionId
        && (!input.persistedProfileId || input.persistedProfileId === input.profileId)
        && providerMatches(input.persistedProvider)
        ? input.persistedAgentSessionId
        : undefined;

    const create = async (): Promise<string> => {
      const created = await input.client.createSession({
        title: input.title,
        model: input.model,
        agent: input.agent,
        directory: input.directory,
      });
      return created.id;
    };

    const probe = await this.probeReusableAgentSession(input, cachedId ?? persistedId, create);
    const reused = Boolean(probe && !probe.created);
    const agentSessionId = probe?.agentSessionId ?? await create();

    this.agentSessions.set(`${input.xSessionId}:local:${input.profileId}`, {
      profileId: input.profileId,
      provider,
      agentSessionId,
    });
    if (this.options.store.sessions.get(input.xSessionId)) {
      this.options.store.sessions.update(input.xSessionId, {
        agentSessionId,
        profileId: input.profileId,
        provider,
      });
    }
    return { agentSessionId, created: !reused, reused };
  }

  private async probeReusableAgentSession(
    input: { xSessionId: string; client: AgentClient; profileId: string },
    agentSessionId: string | undefined,
    create: () => Promise<string>,
  ): Promise<{ agentSessionId: string; created: boolean } | undefined> {
    if (!agentSessionId) return undefined;
    if (!input.client.capabilities.snapshot || !input.client.getSessionSnapshot) {
      return { agentSessionId, created: false };
    }
    try {
      const snapshot = await input.client.getSessionSnapshot(agentSessionId, 0);
      if (snapshot.state !== 'missing') return { agentSessionId, created: false };
      this.log.warn('persisted agent session missing; creating replacement', {
        sessionId: input.xSessionId,
        oldSessionId: agentSessionId,
        profileId: input.profileId,
      });
      void input.client.abort(agentSessionId).catch(() => undefined);
      return { agentSessionId: await create(), created: true };
    } catch (error) {
      this.log.debug('persisted agent session probe failed', {
        ...errorFields(error),
        sessionId: input.xSessionId,
        agentSessionId,
      });
      return { agentSessionId, created: false };
    }
  }

  private createExecutorHost(): ExecutorHost {
    return {
      prepareLocalBinding: (binding, input) => this.bindingOpenLocal(binding, input),
      probeLocalBinding: (binding) => this.bindingOpenLocal(binding, {
        sessionId: binding.sessionId,
        bindingId: binding.id,
        executor: binding.executor,
        context: [],
        budgetTokens: this.options.contextBudgetTokens,
      }),
      runLocalPrompt: (binding, turn, text) => this.bindingRunLocal(binding, turn, text),
      abortLocalPrompt: (binding, turn, reason) => this.bindingAbortLocal(binding, turn, reason),
      answerLocalInteraction: (binding, interaction, input) => this.bindingAnswerLocal(binding, interaction, input),
      preparePeerBinding: (binding, input) => this.bindingOpenPeer(binding, input),
      resumePeerBinding: (binding, context) => this.bindingResumePeer(binding, context),
      runPeerPrompt: (binding, turn, text) => this.bindingRunPeer(binding, turn, text),
      abortPeerPrompt: (binding, turn, reason) => this.bindingAbortPeer(binding, turn, reason),
      answerPeerInteraction: (binding, interaction, input) => this.bindingAnswerPeer(binding, interaction, input),
      closePeerBinding: (binding, reason) => this.bindingClosePeer(binding, reason),
    };
  }

  private buildBindingContext(sessionId: string, _binding: Binding): ChatMessage[] {
    const history = this.options.store.messages
      .list(sessionId)
      .slice(-this.bindingsConfig.replayMaxMessages)
      .map<ChatMessage>((message) => ({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: message.content,
      }));
    return applyContextBudget(history, this.options.contextBudgetTokens).messages;
  }

  private async runBinding(sessionId: string, item: QueueItem): Promise<void> {
    const session = this.options.store.sessions.get(sessionId);
    const ctx = {
      localNodeId: this.options.nodeId,
      resolvePeerAgent: (peerId: string) => this.options.router.resolvePeerAgent(peerId)?.agentId,
    };
    const ref: ExecutorRef | undefined = executorRefFromDecision(item.decision, ctx)
      ?? (item.target ? parseExecutorRef(item.target, ctx) : undefined)
      ?? (item.peerId && item.decision?.agentId
        ? parseExecutorRef(`peer:${item.peerId}/${item.decision.agentId}`, ctx)
        : undefined);
    if (!ref) {
      this.fail(sessionId, 'EXECUTOR_UNAVAILABLE: no executor for route');
      return;
    }
    if (
      ref.provider === 'xpeer'
      && ref.nodeId
      && this.options.peers.supports?.(ref.nodeId, 'bindings') === false
    ) {
      const conflicting = this.bindingManager
        .list(sessionId)
        .find((binding) => binding.executor.provider === 'xpeer'
          && binding.executor.nodeId === ref.nodeId
          && binding.executor.agentId !== ref.agentId
          && binding.state !== 'closed');
      if (conflicting) {
        this.fail(sessionId, 'TARGET_UNSUPPORTED: peer does not support multiple bindings');
        return;
      }
    }
    let binding: Binding;
    try {
      binding = await this.bindingManager.acquire(sessionId, ref, {
        title: session?.title,
        budgetTokens: this.options.contextBudgetTokens,
      });
    } catch (error) {
      this.fail(sessionId, (error as Error).message);
      return;
    }
    this.activeBindingBySession.set(sessionId, binding.id);
    const turn: TurnRef = {
      sessionId,
      bindingId: binding.id,
      turnId: item.turnId,
      promptId: item.promptId,
      traceId: item.traceId,
      executionTimeoutMs: item.executionTimeoutMs,
    };
    this.options.store.turns.update(item.turnId, {
      bindingId: binding.id,
      target: binding.executor.uri,
    });
    try {
      const provider = this.providers.require(ref.provider);
      await provider.prompt(binding, turn, item.text);
    } catch (error) {
      this.finishTurn(sessionId, 'error', { error: (error as Error).message, turnId: item.turnId });
    }
  }

  private async bindingOpenLocal(binding: Binding, input: OpenInput): Promise<OpenResult> {
    const sessionId = binding.sessionId;
    const lease = await this.options.pool.acquire({
      profileId: binding.executor.agentId,
      sessionId,
    });
    try {
      const resolved = await this.resolveAgentSession({
        xSessionId: sessionId,
        client: lease.client,
        profileId: lease.profileId,
        title: input.title ?? binding.executor.uri,
        model: lease.model,
        agent: lease.agent,
        directory: lease.workdir,
        cached: this.agentSessions.get(`${sessionId}:local:${lease.profileId}`),
        persistedAgentSessionId: binding.remoteRef,
        persistedProfileId: binding.profileId,
        persistedProvider: binding.executor.provider,
      });
      this.options.store.bindings.update(binding.id, {
        profileId: lease.profileId,
        remoteRef: resolved.agentSessionId,
        state: 'active',
      });
      return {
        remoteRef: resolved.agentSessionId,
        rebuilt: Boolean(binding.remoteRef && resolved.created),
      };
    } finally {
      lease.release();
    }
  }

  private async bindingRunLocal(binding: Binding, turn: TurnRef, text: string): Promise<void> {
    const sessionId = binding.sessionId;
    // The session is now executing locally; a parked peer remote must not be
    // treated as the active remote by abort/close paths.
    this.remoteOutbound.delete(sessionId);
    const session = this.options.store.sessions.get(sessionId);
    const lease = await this.options.pool.acquire({
      profileId: binding.executor.agentId,
      sessionId,
    });
    let execution: Execution | undefined;
    try {
      const resolved = await this.resolveAgentSession({
        xSessionId: sessionId,
        client: lease.client,
        profileId: lease.profileId,
        title: binding.executor.uri,
        model: lease.model,
        agent: lease.agent,
        directory: lease.workdir,
        cached: this.agentSessions.get(`${sessionId}:local:${lease.profileId}`),
        persistedAgentSessionId: binding.remoteRef,
        persistedProfileId: binding.profileId,
        persistedProvider: binding.executor.provider,
      });
      binding.remoteRef = resolved.agentSessionId;
      binding.profileId = lease.profileId;
      this.options.store.bindings.update(binding.id, {
        remoteRef: resolved.agentSessionId,
        profileId: lease.profileId,
        state: 'active',
      });
      const seq = { value: 0 };
      const sink = this.localSink(
        sessionId,
        turn.turnId,
        turn.promptId,
        sinkChannel(session),
        seq,
        binding.id,
      );
      execution = this.createExecution({
        kind: 'local',
        xSessionId: sessionId,
        bindingId: binding.id,
        agentSessionId: resolved.agentSessionId,
        instanceId: lease.instanceId,
        profileId: lease.profileId,
        client: lease.client,
        lease,
        sink,
        traceId: turn.traceId,
        turnId: turn.turnId,
        promptId: turn.promptId,
        executionTimeoutMs: turn.executionTimeoutMs,
      });
      this.executionsByBinding.set(binding.id, execution);
      this.executionsByXSession.set(sessionId, execution);
      const promptText = resolved.created || binding.replayCursor === 0
        ? this.buildLocalHistoryPrompt(sessionId, text)
        : text;
      await this.promptWithAnchor(execution, execution.turn, promptText, {
        model: lease.model,
        agent: lease.agent,
      });
    } catch (error) {
      if (execution) {
        this.finishExecution(execution, error as Error);
      } else {
        lease.release();
        throw error;
      }
    }
  }

  private async bindingAbortLocal(binding: Binding, turn: TurnRef, reason: string): Promise<void> {
    const execution = this.executionsByBinding.get(binding.id);
    if (!execution || execution.finished) return;
    execution.cancelRequested = true;
    try {
      await execution.client.abort(execution.agentSessionId);
    } catch (error) {
      this.log.warn('binding local abort failed', {
        bindingId: binding.id,
        reason,
        error: (error as Error).message,
      });
    }
    this.finishExecution(execution, new Error(reason || 'cancelled'), 'cancelled');
  }

  private async bindingAnswerLocal(
    binding: Binding,
    interaction: InteractionRef,
    input: AnswerInput,
  ): Promise<void> {
    const execution = this.executionsByBinding.get(binding.id);
    if (!execution) throw new Error('EXECUTOR_UNAVAILABLE: local execution is not active');
    if (interaction.kind === 'question') {
      await execution.client.answerQuestion(execution.agentSessionId, interaction.externalId, {
        text: input.text,
        answers: input.answers,
      });
      return;
    }
    await execution.client.replyPermission(
      execution.agentSessionId,
      interaction.externalId,
      input.response ?? 'reject',
    );
  }

  private async bindingOpenPeer(binding: Binding, input: OpenInput): Promise<OpenResult> {
    const peerId = binding.executor.nodeId;
    if (!peerId) throw new Error('EXECUTOR_UNAVAILABLE: missing peer id');
    if (!this.options.peers.isActive(peerId) || this.options.peers.isReady?.(peerId) === false) {
      throw new Error(`peer ${peerId} is not ready`);
    }
    const remoteSessionId = await this.openRemoteSession(binding.sessionId, peerId, input.context, {
      openId: binding.id,
      bindingId: binding.id,
      agentId: binding.executor.agentId,
      traceId: randomUUID(),
    });
    return {
      remoteRef: remoteSessionId,
      resumeToken: JSON.stringify({ peerId, openId: binding.id }),
    };
  }

  private async bindingResumePeer(binding: Binding, context: ChatMessage[]): Promise<OpenResult> {
    const peerId = binding.executor.nodeId;
    if (!peerId) throw new Error('EXECUTOR_UNAVAILABLE: missing peer id');
    const live = this.remoteByBinding.get(binding.id);
    if (live && live.state === 'running' && this.options.peers.isActive(peerId)) {
      return { remoteRef: live.remoteSessionId };
    }
    const remoteSessionId = await this.openRemoteSession(binding.sessionId, peerId, context, {
      openId: binding.id,
      bindingId: binding.id,
      agentId: binding.executor.agentId,
      traceId: randomUUID(),
    });
    const rebuilt = Boolean(binding.remoteRef && binding.remoteRef !== remoteSessionId);
    if (rebuilt) {
      this.remoteByBinding.delete(binding.id);
      if (this.remoteOutbound.get(binding.sessionId)?.bindingId === binding.id) {
        this.remoteOutbound.delete(binding.sessionId);
      }
    }
    return {
      remoteRef: remoteSessionId,
      resumeToken: JSON.stringify({ peerId, openId: binding.id }),
      rebuilt,
    };
  }

  private async bindingRunPeer(binding: Binding, turn: TurnRef, text: string): Promise<void> {
    const peerId = binding.executor.nodeId;
    if (!peerId) throw new Error('EXECUTOR_UNAVAILABLE: missing peer id');
    let remote = this.remoteByBinding.get(binding.id);
    if (!remote) {
      const remoteSessionId = binding.remoteRef
        ? binding.remoteRef
        : await this.openRemoteSession(binding.sessionId, peerId, this.buildBindingContext(binding.sessionId, binding), {
            openId: binding.id,
            bindingId: binding.id,
            agentId: binding.executor.agentId,
            traceId: turn.traceId,
          });
      remote = {
        bindingId: binding.id,
        peerId,
        agentId: binding.executor.agentId,
        openId: binding.id,
        remoteSessionId,
        text,
        turnId: turn.turnId,
        promptId: turn.promptId,
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
        state: 'running',
        executionTimeoutMs: turn.executionTimeoutMs,
      };
      this.remoteByBinding.set(binding.id, remote);
    } else {
      remote.turnId = turn.turnId;
      remote.promptId = turn.promptId;
      remote.text = text;
      remote.startedAt = Date.now();
      remote.terminalAt = undefined;
      remote.state = 'running';
      remote.executionTimeoutMs = turn.executionTimeoutMs;
    }
    this.remoteOutbound.set(binding.sessionId, remote);
    this.armRemoteTimeout(binding.sessionId, remote);
    this.options.store.bindings.update(binding.id, { state: 'active', lastUsedAt: Date.now() });
    const session = this.options.store.sessions.get(binding.sessionId);
    const payload: PayloadByType['prompt'] = {
      sessionId: binding.sessionId,
      bindingId: binding.id,
      text,
      promptId: turn.promptId,
      turnId: turn.turnId,
      origin: session?.origin ?? this.options.nodeId,
      depth: session?.depth ?? 0,
    };
    this.persistence.append({
      peerId,
      sessionId: binding.sessionId,
      bindingId: binding.id,
      turnId: turn.promptId,
      seq: 1,
      type: 'prompt',
      payload,
      critical: true,
    });
    this.options.peers.sendTo(peerId, 'prompt', payload, {
      corrId: binding.sessionId,
      traceId: turn.traceId,
      origin: session?.origin,
      depth: session?.depth,
    });
  }

  private async bindingAbortPeer(binding: Binding, turn: TurnRef, reason: string): Promise<void> {
    const peerId = binding.executor.nodeId;
    if (!peerId) return;
    if (!this.options.peers.isActive(peerId)) return;
    this.trySendTo(
      peerId,
      'cancel',
      {
        sessionId: binding.sessionId,
        bindingId: binding.id,
        cancelId: randomUUID(),
        turnId: turn.turnId,
        mode: 'turn',
      },
      { corrId: binding.sessionId },
    );
  }

  private async bindingAnswerPeer(
    binding: Binding,
    interaction: InteractionRef,
    input: AnswerInput,
  ): Promise<void> {
    const peerId = binding.executor.nodeId;
    if (!peerId) throw new Error('EXECUTOR_UNAVAILABLE: missing peer id');
    const record = this.interactions.getByExternal(
      binding.sessionId,
      interaction.kind,
      interaction.externalId,
    );
    if (interaction.kind === 'question') {
      this.trySendTo(
        peerId,
        'answer',
        {
          sessionId: binding.sessionId,
          bindingId: binding.id,
          questionId: interaction.externalId,
          text: input.text,
          answers: input.answers,
          interactionId: record?.id,
        },
        { corrId: binding.sessionId },
      );
      return;
    }
    this.trySendTo(
      peerId,
      'permission_reply',
      {
        sessionId: binding.sessionId,
        bindingId: binding.id,
        permissionId: interaction.externalId,
        response: input.response ?? 'reject',
        interactionId: record?.id,
      },
      { corrId: binding.sessionId },
    );
  }

  private async bindingClosePeer(binding: Binding, reason: string): Promise<void> {
    const peerId = binding.executor.nodeId;
    const remote = this.remoteByBinding.get(binding.id);
    this.remoteByBinding.delete(binding.id);
    if (this.remoteOutbound.get(binding.sessionId)?.bindingId === binding.id) {
      this.remoteOutbound.delete(binding.sessionId);
    }
    if (remote?.timer) clearTimeout(remote.timer);
    if (peerId && this.options.peers.isActive(peerId) && binding.remoteRef) {
      const waitMs = Math.min(2000, this.bindingsConfig.resumeTimeoutMs);
      const closed = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingBindingCloses.delete(binding.id);
          this.log.warn('binding close ack timeout', {
            bindingId: binding.id,
            peerId,
            waitMs,
          });
          resolve();
        }, waitMs);
        timer.unref?.();
        this.pendingBindingCloses.set(binding.id, () => {
          clearTimeout(timer);
          resolve();
        });
      });
      const sent = this.trySendTo(
        peerId,
        'session.close',
        { sessionId: binding.sessionId, bindingId: binding.id, reason, openId: binding.id },
        { corrId: binding.sessionId },
      );
      if (sent) await closed;
    }
  }

  private async runLocal(sessionId: string, item: QueueItem): Promise<void> {
    const session = this.options.store.sessions.get(sessionId);
    const desiredProfile = item.decision?.agentId ?? session?.profileId ?? undefined;
    let lease: Lease;
    const acquire = new AbortController();
    this.acquireAborts.set(sessionId, acquire);
    try {
      lease = await this.options.pool.acquire({ profileId: desiredProfile, sessionId, signal: acquire.signal });
    } catch (error) {
      if (this.acquireAborts.get(sessionId) === acquire) {
        this.acquireAborts.delete(sessionId);
      }
      if (acquire.signal.aborted) {
        return;
      }
      this.fail(sessionId, (error as Error).message);
      return;
    }
    if (this.acquireAborts.get(sessionId) === acquire) {
      this.acquireAborts.delete(sessionId);
    }
    if (acquire.signal.aborted) {
      lease.release();
      return;
    }
    const currentSession = this.options.store.sessions.get(sessionId) ?? session;
    let agentSessionId: string;
    let createdNewSession = false;
    try {
      const resolved = await this.resolveAgentSession({
        xSessionId: sessionId,
        client: lease.client,
        profileId: lease.profileId,
        title: sessionId,
        model: lease.model,
        agent: lease.agent,
        directory: lease.workdir,
        cached: this.agentSessions.get(`${sessionId}:local:${lease.profileId}`),
        persistedAgentSessionId: currentSession?.agentSessionId,
        persistedProfileId: currentSession?.profileId,
        persistedProvider: currentSession?.provider,
      });
      agentSessionId = resolved.agentSessionId;
      createdNewSession = resolved.created;
    } catch (error) {
      lease.release();
      this.fail(sessionId, (error as Error).message);
      return;
    }
    this.options.pool.bindSession(sessionId, lease.profileId);

    const seq = { value: 0 };
    const sink = this.localSink(sessionId, item.turnId, item.promptId, sinkChannel(session), seq);
    const execution = this.createExecution({
      kind: 'local',
      xSessionId: sessionId,
      agentSessionId,
      instanceId: lease.instanceId,
      profileId: lease.profileId,
      client: lease.client,
      lease,
      sink,
      traceId: item.traceId,
      turnId: item.turnId,
      promptId: item.promptId,
      executionTimeoutMs: item.executionTimeoutMs,
    });

    if (execution.cancelRequested || execution.finished) {
      return;
    }
    try {
      const promptText = createdNewSession
        ? this.buildLocalHistoryPrompt(sessionId, item.text)
        : item.text;
      await this.promptWithAnchor(execution, execution.turn, promptText, {
        model: lease.model,
        agent: lease.agent,
      });
    } catch (error) {
      if (execution.cancelRequested || execution.finished) {
        return;
      }
      this.options.pool.recordFailure(lease.profileId);
      this.finishExecution(execution, error as Error);
    }
  }

  private localSink(
    sessionId: string,
    turnId: string,
    promptId: string,
    channel: SessionChannel,
    seq: { value: number },
    bindingId?: string,
  ): ExecutionSink {
    const next = () => ++seq.value;
    return {
      chunk: (kind, text) => {
        if (kind === 'text') this.recordAssistantChunk(sessionId, turnId, text);
        this.emit({ type: 'chunk', sessionId, bindingId, turnId, seq: next(), at: Date.now(), data: { kind, text } });
      },
      tool: (payload) => {
        this.emit({ type: 'tool', sessionId, bindingId, turnId, seq: next(), at: Date.now(), data: payload });
      },
      question: (payload) => {
        this.options.store.sessions.update(sessionId, { status: 'waiting' });
        const questionPayload = {
          ...payload,
          schema: payload.fields ? { formId: payload.questionId, fields: payload.fields } : undefined,
        };
        this.interactions.create({
          sessionId,
          bindingId,
          turnId,
          channel,
          kind: 'question',
          externalId: payload.questionId,
          payload: questionPayload,
        });
        this.emit({ type: 'question', sessionId, bindingId, turnId, seq: next(), at: Date.now(), data: questionPayload });
        this.emit({ type: 'status', sessionId, bindingId, turnId, at: Date.now(), data: { status: 'waiting' } });
      },
      permission: (payload) => {
        this.options.store.sessions.update(sessionId, { status: 'waiting' });
        this.interactions.create({
          sessionId,
          bindingId,
          turnId,
          channel,
          kind: 'permission',
          externalId: payload.permissionId,
          payload,
        });
        this.emit({ type: 'permission', sessionId, bindingId, turnId, seq: next(), at: Date.now(), data: payload });
        this.emit({ type: 'status', sessionId, bindingId, turnId, at: Date.now(), data: { status: 'waiting' } });
      },
      done: (finalText, turn) => {
        const eventSeq = next();
        this.options.store.sessions.update(sessionId, { status: 'done' });
        this.finalizeAssistantMessage(sessionId, turnId, finalText, 'done', turn?.result().sourceMessageId);
        this.emit({ type: 'done', sessionId, bindingId, turnId, seq: eventSeq, at: Date.now(), data: { text: finalText, promptId } });
        if (bindingId) {
          const binding = this.bindingManager.get(bindingId);
          if (binding) this.bindingManager.markTurnDelivered(binding, this.lastMessageSeq(sessionId));
        }
        this.finishTurn(sessionId, 'done', { text: finalText, turnId });
      },
      error: (message, outcome: 'error' | 'cancelled' | 'interrupted' = 'error') => {
        this.options.store.sessions.update(sessionId, {
          status: outcome === 'cancelled' ? 'cancelled' : outcome === 'interrupted' ? 'interrupted' : 'error',
        });
        this.emit({ type: 'error', sessionId, bindingId, turnId, seq: next(), at: Date.now(), data: { message } });
        this.finishTurn(sessionId, outcome, { error: message, turnId });
      },
    };
  }

  // ----- remote execution (this node forwards to a peer) -----

  private async runRemote(sessionId: string, item: QueueItem): Promise<void> {
    const peerId = item.peerId;
    if (!peerId) {
      this.fail(sessionId, 'route selected peer without peerId');
      return;
    }
    if (!this.options.peers.isActive(peerId) || this.options.peers.isReady?.(peerId) === false) {
      this.fail(sessionId, `peer ${peerId} is not ready`);
      return;
    }
    let remote = this.remoteOutbound.get(sessionId);
    const agentId = item.decision?.agentId;
    if (remote && (remote.peerId !== peerId || (agentId && remote.agentId && remote.agentId !== agentId))) {
      this.remoteOutbound.delete(sessionId);
      remote = undefined;
    }
    if (!remote && !agentId) {
      this.fail(sessionId, 'TARGET_AGENT_REQUIRED: peer route must include agentId');
      return;
    }
    if (!remote) {
      const history = this.options.store.messages
        .list(sessionId)
        .slice(-100)
        .map<ChatMessage>((m) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content,
        }));
      const last = history[history.length - 1];
      if (last && last.role === 'user' && last.content === item.text) {
        history.pop();
      }
      const budgeted = applyContextBudget(history, this.options.contextBudgetTokens);
      let remoteSessionId: string;
      const openId = randomUUID();
      this.options.store.sessions.update(sessionId, { remoteSessionId: undefined });
      try {
        remoteSessionId = await this.openRemoteSession(sessionId, peerId, budgeted.messages, {
          openId,
          agentId: item.decision?.agentId,
          traceId: item.traceId,
        });
      } catch (error) {
        const current = this.options.store.sessions.get(sessionId);
        if (!current || current.status === 'cancelled' || current.status === 'frozen') {
          return;
        }
        this.fail(sessionId, (error as Error).message);
        return;
      }
      remote = {
        peerId,
        agentId,
        openId,
        remoteSessionId,
        text: item.text,
        turnId: item.turnId,
        promptId: item.promptId,
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
        state: 'running',
        terminalAt: undefined,
        executionTimeoutMs: item.executionTimeoutMs,
      };
      this.remoteOutbound.set(sessionId, remote);
    } else {
      if (agentId) remote.agentId = agentId;
      remote.turnId = item.turnId;
      remote.promptId = item.promptId;
      remote.startedAt = Date.now();
      remote.lastActivityAt = Date.now();
      remote.state = 'running';
      remote.terminalAt = undefined;
      remote.executionTimeoutMs = item.executionTimeoutMs;
    }
    if (!remote) return;
    this.armRemoteTimeout(sessionId, remote);
    const session = this.options.store.sessions.get(sessionId);
    const promptPayload: PayloadByType['prompt'] = {
      sessionId,
      text: item.text,
      promptId: item.promptId,
      turnId: item.turnId,
      origin: session?.origin ?? this.options.nodeId,
      depth: session?.depth ?? 0,
    };
    const promptMeta = {
      corrId: sessionId,
      traceId: item.traceId,
      origin: session?.origin,
      depth: session?.depth,
    };
    this.persistence.append({
      peerId,
      sessionId,
      turnId: item.promptId,
      seq: 1,
      type: 'prompt',
      payload: promptPayload,
      critical: true,
    });
    this.options.peers.sendTo(peerId, 'prompt', promptPayload, promptMeta);
  }

  private armRemoteTimeout(sessionId: string, remote: RemoteOutbound): void {
    if (remote.state !== 'running') return;
    if (remote.timer) clearTimeout(remote.timer);
    remote.lastActivityAt = Date.now();
    remote.timer = setTimeout(
      () => this.onRemoteTimeout(sessionId, remote.turnId, remote.bindingId),
      remote.executionTimeoutMs ?? this.executionTimeoutMs,
    );
    remote.timer.unref?.();
  }

  private remoteOf(sessionId: string, bindingId?: string): RemoteOutbound | undefined {
    if (bindingId) {
      const byBinding = this.remoteByBinding.get(bindingId);
      if (byBinding) return byBinding;
    }
    return this.remoteOutbound.get(sessionId);
  }

  private findRemoteByTurn(sessionId: string, turnId: string): RemoteOutbound | undefined {
    for (const remote of this.remoteByBinding.values()) {
      if (remote.turnId === turnId) return remote;
    }
    return this.remoteOutbound.get(sessionId);
  }

  private clearRemoteTimeout(sessionId: string, bindingId?: string): void {
    const remote = this.remoteOf(sessionId, bindingId);
    if (remote?.timer) {
      clearTimeout(remote.timer);
      remote.timer = undefined;
    }
  }

  private settleRemote(remote: RemoteOutbound, state: 'done' | 'error' | 'cancelled'): boolean {
    if (remote.state !== 'running') return false;
    remote.state = state;
    remote.terminalAt = Date.now();
    if (remote.timer) {
      clearTimeout(remote.timer);
      remote.timer = undefined;
    }
    return true;
  }

  private touchRemote(sessionId: string, type: MessageType, bindingId?: string): void {
    if (!REMOTE_PROGRESS_EVENTS.has(type)) return;
    const remote = this.remoteOf(sessionId, bindingId);
    if (!remote || remote.state !== 'running') return;
    this.armRemoteTimeout(sessionId, remote);
  }

  private onRemoteTimeout(sessionId: string, turnId: string, bindingId?: string): void {
    const remote = bindingId
      ? this.remoteByBinding.get(bindingId)
      : this.findRemoteByTurn(sessionId, turnId);
    if (!remote || remote.turnId !== turnId || remote.state !== 'running') return;
    const session = this.options.store.sessions.get(sessionId);
    if (session && isTerminal(session.status)) {
      this.settleRemote(remote, session.status === 'done' ? 'done' : 'error');
      return;
    }
    const turn = this.options.store.turns.get(turnId);
    if (turn && ['done', 'error', 'cancelled', 'interrupted'].includes(turn.status)) {
      this.settleRemote(remote, turn.status === 'done' ? 'done' : 'error');
      return;
    }
    if (!this.settleRemote(remote, 'error')) return;
    this.clearRemoteTimeout(sessionId);
    this.remoteOutbound.delete(sessionId);
    if (remote.bindingId) {
      this.remoteByBinding.delete(remote.bindingId);
      const binding = this.bindingManager.get(remote.bindingId);
      if (binding) {
        this.options.store.bindings.update(binding.id, {
          state: 'failed',
          lastError: 'remote turn timeout',
        });
      }
    }
    this.failPendingOutbox(sessionId, remote.peerId);
    if (this.options.peers.isActive(remote.peerId)) {
      this.trySendTo(
        remote.peerId,
        'cancel',
        { sessionId, cancelId: randomUUID(), turnId, mode: 'turn' },
        { corrId: sessionId },
      );
    }
    this.failAssistantDraft(sessionId, turnId, 'error');
    this.options.store.sessions.update(sessionId, { status: 'error', remoteSessionId: undefined });
    this.emit({
      type: 'error',
      sessionId,
      turnId,
      at: Date.now(),
      data: { message: 'remote turn timeout', code: 'REMOTE_TURN_TIMEOUT' },
    });
    this.finishTurn(sessionId, 'error', { error: 'remote turn timeout', turnId });
  }

  private openRemoteSession(
    sessionId: string,
    peerId: string,
    context: ChatMessage[],
    options: {
      openId: string;
      bindingId?: string;
      agentId?: string;
      traceId?: string;
    },
  ): Promise<string> {
    const openKey = options.bindingId ?? sessionId;
    const key = `${peerId}:${openKey}`;
    const timeoutMs = options.bindingId ? this.bindingsConfig.resumeTimeoutMs : this.openTimeoutMs;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOpens.delete(key);
        if (this.pendingOpenIds.get(key) === options.openId) this.pendingOpenIds.delete(key);
        this.failOutboxRow(peerId, sessionId, options.openId, 1);
        reject(new Error(`peer ${peerId} did not accept the session in time`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingOpens.set(key, { resolve, reject, timer });
      this.pendingOpenIds.set(key, options.openId);
      const session = this.options.store.sessions.get(sessionId);
      const payload: PayloadByType['session.open'] = {
        sessionId,
        bindingId: options.bindingId,
        openId: options.openId,
        title: session?.title ?? sessionId,
        context,
        budgetTokens: this.options.contextBudgetTokens,
        tags: session?.tags,
        agentId: options.agentId,
        origin: session?.origin ?? this.options.nodeId,
        depth: session?.depth ?? 0,
      };
      this.persistence.append({
        peerId,
        sessionId,
        bindingId: options.bindingId,
        turnId: options.openId,
        seq: 1,
        type: 'session.open',
        payload,
        critical: true,
      });
      try {
        this.options.peers.sendTo(
          peerId,
          'session.open',
          payload,
          {
            corrId: sessionId,
            traceId: options.traceId ?? randomUUID(),
            origin: session?.origin,
            depth: session?.depth,
          },
        );
      } catch (error) {
        clearTimeout(timer);
        this.pendingOpens.delete(key);
        if (this.pendingOpenIds.get(key) === options.openId) this.pendingOpenIds.delete(key);
        this.failOutboxRow(peerId, sessionId, options.openId, 1);
        reject(error as Error);
      }
    });
  }

  private handleRemoteResult(
    peerId: string,
    sessionId: string,
    turnId: string | undefined,
    seq: number | undefined,
    _type: string,
    deliver: () => void,
  ): void {
    if (seq === undefined) {
      deliver();
      return;
    }
    const turn = turnId ?? 'legacy';
    if (!this.persistence.acceptInbound(peerId, sessionId, turn, seq)) {
      this.ack(peerId, sessionId, turnId, seq);
      return;
    }
    deliver();
    this.ack(peerId, sessionId, turnId, seq);
  }

  private ack(peerId: string, sessionId: string, turnId: string | undefined, seq: number): void {
    if (!(this.options.peers.supports?.(peerId, 'ack') ?? false)) {
      return;
    }
    this.options.peers.sendTo(
      peerId,
      'chunk_ack',
      { sessionId, turnId, seq },
      { corrId: sessionId },
    );
  }

  private onRemoteChunk(sessionId: string, payload: PayloadByType['chunk']): void {
    if (payload.kind === 'text') {
      this.recordAssistantChunk(sessionId, payload.turnId ?? 'legacy', payload.text);
    }
    this.emit({
      type: 'chunk',
      sessionId,
      bindingId: payload.bindingId,
      turnId: payload.turnId,
      seq: payload.seq,
      at: Date.now(),
      data: payload,
    });
  }

  private onRemoteBatch(payload: PayloadByType['chunk.batch']): void {
    for (const segment of payload.segments) {
      if (segment.kind === 'text') {
        this.recordAssistantChunk(payload.sessionId, payload.turnId, segment.text);
      }
      this.emit({
        type: 'chunk',
        sessionId: payload.sessionId,
        bindingId: payload.bindingId,
        turnId: payload.turnId,
        seq: payload.seq,
        at: Date.now(),
        data: { kind: segment.kind, text: segment.text, partId: segment.partId },
      });
    }
  }

  private onRemoteDone(sessionId: string, payload: PayloadByType['done']): void {
    this.clearPendingPrompt(sessionId);
    const remote = this.remoteOf(sessionId, payload.bindingId);
    const currentTurn = remote?.turnId;
    if (payload.turnId && currentTurn && payload.turnId !== currentTurn) {
      this.log.debug('late done ignored', { sessionId, turnId: payload.turnId, currentTurn });
      return;
    }
    if (remote) {
      if (!this.settleRemote(remote, 'done')) {
        this.log.debug('late done ignored after terminal', {
          sessionId,
          turnId: payload.turnId ?? currentTurn,
          state: remote.state,
        });
        return;
      }
    } else {
      const session = this.options.store.sessions.get(sessionId);
      if (session && isTerminal(session.status)) {
        this.log.debug('late done ignored after session terminal', { sessionId, status: session.status });
        return;
      }
    }
    this.clearRemoteTimeout(sessionId, payload.bindingId);
    const draft = this.drafts.get(this.draftKey(sessionId, payload.turnId ?? currentTurn ?? 'legacy'));
    if (draft && payload.textLength !== undefined && payload.textLength < draft.text.length) {
      this.log.warn('peer done shorter than local draft', {
        sessionId,
        turnId: payload.turnId ?? currentTurn,
        payloadLength: payload.textLength,
        draftLength: draft.text.length,
      });
    }
    if (payload.textHash && sha256Hex(payload.text) !== payload.textHash) {
      this.log.warn('peer done content hash mismatch', {
        sessionId,
        turnId: payload.turnId ?? currentTurn,
        payloadLength: payload.text.length,
      });
    }
    this.options.store.sessions.update(sessionId, {
      status: 'done',
      ...(remote ? { peerId: remote.peerId, remoteSessionId: remote.remoteSessionId } : {}),
      agentSessionId: undefined,
    });
    const finalText = this.finalizeAssistantMessage(
      sessionId,
      payload.turnId ?? currentTurn ?? 'legacy',
      payload.text,
      'done',
      payload.sourceMessageId,
      payload.textHash,
    );
    if (payload.bindingId) {
      const binding = this.bindingManager.get(payload.bindingId);
      if (binding) this.bindingManager.markTurnDelivered(binding, this.lastMessageSeq(sessionId));
    }
    this.emit({
      type: 'done',
      sessionId,
      bindingId: payload.bindingId,
      turnId: payload.turnId ?? currentTurn,
      seq: payload.seq,
      at: Date.now(),
      data: { ...payload, text: finalText },
    });
    this.finishTurn(sessionId, 'done', { text: finalText, turnId: payload.turnId ?? currentTurn });
  }

  private onRemoteError(sessionId: string, message: string, code?: string, turnId?: string, bindingId?: string): void {
    const remote = this.remoteOf(sessionId, bindingId);
    if (turnId && remote?.turnId && turnId !== remote.turnId) {
      this.log.debug('late remote error ignored', { sessionId, turnId, currentTurn: remote.turnId });
      return;
    }
    if (remote) {
      if (remote.state === 'done' || !this.settleRemote(remote, 'error')) {
        this.log.debug('late remote error ignored after terminal', { sessionId, turnId, state: remote.state });
        return;
      }
    } else {
      const session = this.options.store.sessions.get(sessionId);
      if (session && isTerminal(session.status)) {
        this.log.debug('late remote error ignored after session terminal', { sessionId, status: session.status });
        return;
      }
    }
    this.clearPendingPrompt(sessionId);
    this.clearRemoteTimeout(sessionId, bindingId);
    this.failAssistantDraft(sessionId, remote?.turnId, code === 'CANCELLED' ? 'cancelled' : 'error');
    this.failPendingOutbox(sessionId, remote?.peerId);
    const outcome = code === 'INTERRUPTED' ? 'interrupted' : code === 'CANCELLED' ? 'cancelled' : 'error';
    this.options.store.sessions.update(sessionId, { status: outcome, remoteSessionId: undefined });
    if (bindingId) {
      this.remoteByBinding.delete(bindingId);
      const binding = this.bindingManager.get(bindingId);
      if (binding) {
        this.options.store.bindings.update(binding.id, {
          state: outcome === 'cancelled' ? 'idle' : 'failed',
          lastError: outcome === 'cancelled' ? undefined : message,
        });
      }
    }
    if (this.remoteOutbound.get(sessionId)?.bindingId === bindingId || !bindingId) {
      this.remoteOutbound.delete(sessionId);
    }
    this.emit({ type: 'error', sessionId, bindingId, turnId: remote?.turnId, at: Date.now(), data: { message, code } });
    this.finishTurn(sessionId, outcome, { error: message, turnId: remote?.turnId });
  }

  // ----- inbound execution (a peer asked this node) -----

  private async handleSessionOpen(envelope: Envelope, peerId: string): Promise<void> {
    if (this.options.peers.isReady?.(peerId) === false) {
      this.options.peers.sendTo(
        peerId,
        'session.reject',
        { reason: 'PEER_NOT_READY: peer descriptor exchange is not complete', openId: (envelope.payload as { openId?: string }).openId },
        { corrId: (envelope.payload as { sessionId?: string }).sessionId },
      );
      return;
    }
    const payload = envelope.payload as PayloadByType['session.open'];
    if (!this.allowedDepth(payload.origin ?? envelope.origin, payload.depth ?? envelope.depth ?? 0)) {
      this.options.peers.sendTo(
        peerId,
        'session.reject',
        { reason: 'LOOP_DEPTH: call depth exceeded', openId: payload.openId },
        { corrId: payload.sessionId, traceId: envelope.traceId },
      );
      return;
    }
    const openId = payload.openId ?? payload.sessionId;
    const bindingKey = payload.bindingId ?? payload.sessionId;
    const frozen = this.options.store.sessions.get(`${peerId}~${bindingKey}`);
    if (frozen?.status === 'frozen') {
      this.options.peers.sendTo(peerId, 'session.reject', {
        reason: 'SESSION_FROZEN: remote session was deleted',
        openId,
      }, { corrId: payload.sessionId, traceId: envelope.traceId });
      return;
    }
    const cached = this.options.store.inbox.get(peerId, 'session.open', openId);
    if (cached) {
      const accept = JSON.parse(cached) as PayloadByType['session.accept'];
      const execution = this.executionsByXSession.get(`${peerId}~${bindingKey}`);
      if (execution && !execution.finished && execution.agentSessionId === accept.remoteSessionId) {
        this.options.peers.sendTo(peerId, 'session.accept', accept, {
          corrId: payload.sessionId,
          traceId: envelope.traceId,
        });
        return;
      }
      // A cached accept is only an idempotency hint for one live open. Never
      // return a remoteSessionId whose execution has already been cancelled,
      // expired, frozen or otherwise removed.
      this.options.store.inbox.remove(peerId, 'session.open', openId);
    }

    const policy = this.options.peers.getPolicy?.(peerId);
    if (policy?.canServe === false) {
      this.options.peers.sendTo(peerId, 'session.reject', { reason: 'POLICY: peer cannot be served', openId: payload.openId }, { corrId: payload.sessionId });
      return;
    }
    if (payload.agentId && policy?.allowedAgentIds && !policy.allowedAgentIds.includes(payload.agentId)) {
      this.options.peers.sendTo(peerId, 'session.reject', { reason: 'POLICY: agent not allowed', openId: payload.openId }, { corrId: payload.sessionId });
      return;
    }
    if (payload.tags && policy?.allowedTags && policy.allowedTags.length > 0) {
      const allowed = payload.tags.some((tag) => policy.allowedTags!.includes(tag));
      if (!allowed) {
        this.options.peers.sendTo(peerId, 'session.reject', { reason: 'POLICY: tags not allowed', openId: payload.openId }, { corrId: payload.sessionId });
        return;
      }
    }
    if (policy?.maxSessions || policy?.maxConcurrency) {
      const active = this.options.store.sessions
        .list(1000)
        .filter((session) => session.channel === 'peer' && session.peerId === peerId && !isTerminal(session.status));
      if (policy.maxSessions && active.length >= policy.maxSessions) {
        this.options.peers.sendTo(peerId, 'session.reject', { reason: 'RATE_LIMITED: too many sessions', openId: payload.openId }, { corrId: payload.sessionId });
        return;
      }
      const running = active.filter((session) => session.status === 'running' || session.status === 'queued').length;
      if (policy.maxConcurrency && running >= policy.maxConcurrency) {
        this.options.peers.sendTo(peerId, 'session.reject', { reason: 'RATE_LIMITED: concurrency exceeded', openId: payload.openId }, { corrId: payload.sessionId });
        return;
      }
    }
    const remoteId = payload.sessionId;
    const baseLocalId = `${peerId}~${bindingKey}`;
    const existing = this.options.store.sessions.get(baseLocalId);
    const liveExecution = this.executionsByXSession.get(baseLocalId);
    if (existing && liveExecution && !liveExecution.finished) {
      const accept: PayloadByType['session.accept'] = {
        remoteSessionId: liveExecution.agentSessionId,
        bindingId: payload.bindingId,
        profileId: liveExecution.profileId,
        agentId: liveExecution.profileId,
        instanceId: liveExecution.instanceId,
        epoch: envelope.epoch,
        features: this.options.peers.supports?.(peerId, 'ack') ? ['ack'] : [],
        openId,
      };
      this.options.store.inbox.put(peerId, 'session.open', openId, accept);
      this.options.peers.sendTo(peerId, 'session.accept', accept, {
        corrId: remoteId,
        traceId: envelope.traceId,
      });
      return;
    }
    const localId = baseLocalId;

    const entry = this.pickInboundProfile(payload.agentId, payload.tags);
    if (!entry) {
      this.options.peers.sendTo(
        peerId,
        'session.reject',
        {
          reason: payload.agentId
            ? 'AGENT_NOT_FOUND: requested agent is not available locally'
            : 'AGENT_REQUIRED: session.open must specify agentId',
          openId: payload.openId,
        },
        { corrId: remoteId, traceId: envelope.traceId },
      );
      return;
    }

    let lease: Lease;
    try {
      lease = await this.options.pool.acquire({ profileId: entry.profileId, sessionId: localId });
    } catch (error) {
      this.options.peers.sendTo(
        peerId,
        'session.reject',
        { reason: (error as Error).message, openId: payload.openId },
        { corrId: remoteId, traceId: envelope.traceId },
      );
      return;
    }

    let agentSessionId: string;
    let createdNewSession = false;
    try {
      const profile = this.options.pool.getProfile(lease.profileId);
      const resolved = await this.resolveAgentSession({
        xSessionId: localId,
        client: lease.client,
        profileId: lease.profileId,
        title: remoteId,
        model: profile?.model,
        agent: profile?.agent,
        directory: profile?.workdir,
        cached: this.agentSessions.get(`${localId}:local:${lease.profileId}`),
        persistedAgentSessionId: existing?.agentSessionId,
        persistedProfileId: existing?.profileId,
        persistedProvider: existing?.provider,
      });
      agentSessionId = resolved.agentSessionId;
      createdNewSession = resolved.created;
    } catch (error) {
      lease.release();
      this.options.peers.sendTo(
        peerId,
        'session.reject',
        { reason: (error as Error).message, openId: payload.openId },
        { corrId: remoteId, traceId: envelope.traceId },
      );
      return;
    }
    this.options.pool.bindSession(localId, lease.profileId);

    if (existing) {
      this.options.store.sessions.update(localId, {
        status: 'running',
        profileId: lease.profileId,
        provider: lease.client.provider,
        agentSessionId: agentSessionId,
        origin: payload.origin ?? envelope.origin,
        depth: payload.depth ?? envelope.depth ?? 0,
        queueState: 'idle',
      });
    } else {
      this.options.store.sessions.create({
        id: localId,
        ownerNode: peerId,
        peerId,
        remoteSessionId: remoteId,
        title: payload.title,
        status: 'running',
        channel: 'peer',
        externalRef: `${peerId}:${bindingKey}`,
        profileId: lease.profileId,
        provider: lease.client.provider,
        agentSessionId: agentSessionId,
        origin: payload.origin ?? envelope.origin,
        depth: payload.depth ?? envelope.depth ?? 0,
      });
    }

    const sink = this.peerSink(peerId, remoteId, payload.bindingId);
    const execution = this.createExecution({
      kind: 'inbound',
      xSessionId: localId,
      bindingId: payload.bindingId,
      peerId,
      agentSessionId,
      instanceId: lease.instanceId,
      profileId: lease.profileId,
      client: lease.client,
      lease,
      sink,
      traceId: envelope.traceId,
      upstreamSessionId: remoteId,
      idleTtlMs: policy?.sessionTtlMs ?? this.sessionIdleTtlMs,
    });
    const context = payload.context ?? [];
    if (createdNewSession && context.length > 0) {
      execution.pendingContext = context.map((m) => `${m.role}: ${m.content}`).join('\n');
    }
    const accept: PayloadByType['session.accept'] = {
      remoteSessionId: agentSessionId,
      bindingId: payload.bindingId,
      profileId: lease.profileId,
      agentId: entry.agentId,
      instanceId: entry.instanceId,
      epoch: envelope.epoch,
      features: this.options.peers.supports?.(peerId, 'ack') ? ['ack'] : [],
      openId,
    };
    this.options.store.inbox.put(peerId, 'session.open', openId, accept);
    this.options.peers.sendTo(peerId, 'session.accept', accept, {
      corrId: remoteId,
      traceId: envelope.traceId,
    });
  }

  private async handleInboundPrompt(
    payload: PayloadByType['prompt'],
    peerId: string,
    envelope: Envelope,
  ): Promise<void> {
    const remoteId = payload.sessionId;
    const bindingKey = payload.bindingId ?? payload.sessionId;
    const localId = `${peerId}~${bindingKey}`;
    const pendingAbort = this.inboundAborts.get(localId);
    if (pendingAbort) {
      await pendingAbort.catch(() => undefined);
    }
    if (!this.allowedDepth(payload.origin ?? envelope.origin, payload.depth ?? envelope.depth ?? 0)) {
      this.options.peers.sendTo(peerId, 'error', {
        sessionId: remoteId,
        code: 'LOOP_DEPTH',
        message: 'call depth exceeded',
        retryable: false,
      }, { corrId: remoteId });
      return;
    }
    const promptId = payload.promptId;
    if (promptId) {
      const cached = this.options.store.inbox.get(peerId, 'prompt', promptId);
      if (cached) {
        this.options.peers.sendTo(peerId, 'prompt_ack', { sessionId: remoteId, promptId, turnId: payload.turnId }, {
          corrId: remoteId,
        });
        return;
      }
    }
    const execution = this.executionsByXSession.get(localId);
    if (!execution) {
      this.options.peers.sendTo(peerId, 'error', {
        sessionId: remoteId,
        code: 'SESSION_EXPIRED',
        message: 'unknown session',
        retryable: false,
      }, { corrId: remoteId });
      return;
    }
    if (payload.mode === 'append') {
      this.options.store.messages.append({
        sessionId: localId,
        role: 'user',
        content: payload.text,
        traceId: envelope.traceId,
      });
      try {
        const activeTurn = execution.turn && !execution.turn.terminalAt ? execution.turn : undefined;
        if (!activeTurn) {
          const turnId = payload.turnId ?? randomUUID();
          if (!this.options.store.turns.get(turnId)) {
            this.options.store.turns.create({
              id: turnId,
              sessionId: localId,
              promptId: promptId ?? randomUUID(),
              bindingId: execution.bindingId,
              status: 'running',
              ...this.turnAgentFields(this.executionAgentIdentity(execution)),
            });
          }
          execution.turn = new TurnRuntime({
            turnId,
            executionId: execution.executionId,
            promptId: promptId ?? randomUUID(),
            sessionId: localId,
          });
          await this.promptWithAnchor(execution, execution.turn, payload.text, {
            model: this.options.pool.getProfile(execution.profileId)?.model,
            agent: this.options.pool.getProfile(execution.profileId)?.agent,
          });
        } else {
          await execution.client.prompt(execution.agentSessionId, payload.text, {
            model: this.options.pool.getProfile(execution.profileId)?.model,
            agent: this.options.pool.getProfile(execution.profileId)?.agent,
          });
        }
        if (promptId) {
          this.options.store.inbox.put(peerId, 'prompt', promptId, { accepted: true });
        }
        this.options.store.sessions.update(localId, { status: 'running' });
        this.options.peers.sendTo(peerId, 'prompt_ack', { sessionId: remoteId, promptId, turnId: payload.turnId }, {
          corrId: remoteId,
        });
      } catch (error) {
        this.options.peers.sendTo(peerId, 'error', {
          sessionId: remoteId,
          code: 'APPEND_FAILED',
          message: (error as Error).message,
          retryable: true,
        }, { corrId: remoteId });
      }
      return;
    }
    const accepted = this.enqueue(localId, {
      kind: 'inbound',
      turnId: payload.turnId ?? randomUUID(),
      promptId: promptId ?? randomUUID(),
      text: payload.text,
      traceId: envelope.traceId,
      peerId,
      envelope,
    });
    if (!accepted) {
      return;
    }
    if (promptId) {
      this.options.store.inbox.put(peerId, 'prompt', promptId, { accepted: true });
    }
    this.options.peers.sendTo(peerId, 'prompt_ack', { sessionId: remoteId, promptId, turnId: payload.turnId }, {
      corrId: remoteId,
    });
  }

  private async runInboundTurn(sessionId: string, item: QueueItem): Promise<void> {
    const execution = this.executionsByXSession.get(sessionId);
    if (!execution) {
      this.finishTurn(sessionId, 'error', { error: 'unknown session', turnId: item.turnId });
      return;
    }
    if (execution.idleTimer) {
      clearTimeout(execution.idleTimer);
      execution.idleTimer = undefined;
    }
    if (!this.options.store.turns.get(item.turnId)) {
      this.options.store.turns.create({
        id: item.turnId,
        sessionId,
        promptId: item.promptId,
        bindingId: execution.bindingId,
        status: 'running',
        ...this.turnAgentFields(this.executionAgentIdentity(execution)),
      });
    }
    this.options.store.turns.update(item.turnId, {
      ...this.turnAgentFields(this.executionAgentIdentity(execution)),
      bindingId: execution.bindingId,
    });
    execution.turn = new TurnRuntime({
      turnId: item.turnId,
      executionId: execution.executionId,
      promptId: item.promptId,
      sessionId,
    });
    const session = this.options.store.sessions.get(sessionId);
    const promptText = execution.pendingContext ? `${execution.pendingContext}\n\n${item.text}` : item.text;
    execution.pendingContext = undefined;
    this.options.store.messages.append({
      sessionId,
      role: 'user',
      content: item.text,
      traceId: item.traceId,
    });
    if (session) {
      this.options.store.sessions.update(sessionId, { status: 'running', turnId: item.turnId, queueState: 'running' });
    }
    try {
      await this.promptWithAnchor(execution, execution.turn, promptText, {
        model: this.options.pool.getProfile(execution.profileId)?.model,
        agent: this.options.pool.getProfile(execution.profileId)?.agent,
      });
    } catch (error) {
      this.finishExecution(execution, error as Error);
    }
  }

  private peerSink(peerId: string, upstreamSessionId: string, bindingId?: string): ExecutionSink {
    const key = `${peerId}~${bindingId ?? upstreamSessionId}`;
    const scopeOf = (turn?: TurnScope) => turn ?? this.executionsByXSession.get(key)?.turn;
    const useBatch = this.transport.chunkBatch.enabled && (this.options.peers.supports?.(peerId, 'batch') ?? false);
    const sendReliable = <T extends MessageType>(
      type: T,
      payload: PayloadByType[T],
      turnId: string,
      seq: number,
    ) => {
      const ack = this.options.peers.supports?.(peerId, 'ack') ?? false;
      if (ack) {
        this.persistence.append({
          peerId,
          sessionId: upstreamSessionId,
          bindingId,
          turnId,
          seq,
          type,
          payload,
          critical: type === 'done' || type === 'error',
        });
      } else if (!this.options.peers.isActive(peerId)) {
        return;
      }
      if (this.options.peers.isActive(peerId)) {
        this.options.peers.sendTo(peerId, type, payload, { corrId: upstreamSessionId });
      }
    };
    const event = (turn?: TurnScope) => {
      const scope = scopeOf(turn);
      return {
        turnId: scope?.turnId ?? 'legacy',
        seq: scope ? scope.nextSeq() : 0,
      };
    };
    const flushBatch = () => {
      const batcher = this.batches.get(key);
      if (!batcher) {
        return;
      }
      batcher.flush();
    };
    const batcher = useBatch
      ? new ChunkBatcher({
          flushIntervalMs: this.transport.chunkBatch.flushIntervalMs,
          maxBytes: this.transport.chunkBatch.maxBytes,
          maxQueueBytes: this.transport.chunkBatch.maxQueueBytes,
          onFlush: (segments, bytes) => {
            const { turnId, seq } = event(scopeOf());
            sendReliable('chunk.batch', { sessionId: upstreamSessionId, bindingId, turnId, seq, segments, bytes }, turnId, seq);
          },
        })
      : undefined;
    if (batcher) {
      this.batches.set(key, batcher);
    }
    const finishBatcher = () => {
      if (batcher) {
        batcher.close();
        this.batches.delete(key);
      }
    };
    return {
      chunk: (kind, text, partId, turn) => {
        if (kind === 'text') {
          const scope = scopeOf(turn);
          this.recordAssistantChunk(key, scope?.turnId ?? 'legacy', text);
        }
        if (batcher) {
          batcher.append(kind, text, partId);
          return;
        }
        const { turnId, seq } = event(turn);
        sendReliable('chunk', { sessionId: upstreamSessionId, bindingId, turnId, seq, kind, text, partId }, turnId, seq);
      },
      tool: (payload, turn) => {
        flushBatch();
        const { turnId, seq } = event(turn);
        sendReliable('tool', { sessionId: upstreamSessionId, bindingId, turnId, seq, ...payload }, turnId, seq);
      },
      question: (payload, turn) => {
        flushBatch();
        const { turnId, seq } = event(turn);
        sendReliable(
          'question',
          {
            sessionId: upstreamSessionId,
            bindingId,
            turnId,
            seq,
            questionId: payload.questionId,
            text: payload.text,
            options: payload.options,
            fields: payload.fields,
            schema: payload.fields ? { formId: payload.questionId, fields: payload.fields } : undefined,
          },
          turnId,
          seq,
        );
      },
      permission: (payload, turn) => {
        flushBatch();
        const { turnId, seq } = event(turn);
        sendReliable(
          'permission',
          { sessionId: upstreamSessionId, bindingId, turnId, seq, permissionId: payload.permissionId, title: payload.title, type: payload.type },
          turnId,
          seq,
        );
      },
      done: (text, turn) => {
        flushBatch();
        const { turnId, seq } = event(turn);
        const sourceMessageId = turn?.result().sourceMessageId;
        const sourceMessageIds = turn?.sourceMessageIds?.() ?? (sourceMessageId ? [sourceMessageId] : []);
        sendReliable(
          'done',
          {
            sessionId: upstreamSessionId,
            bindingId,
            turnId,
            seq,
            text,
            reason: 'completed',
            sourceMessageId,
            textLength: text.length,
            textHash: sha256Hex(text),
            partCount: sourceMessageIds.length,
            sourceMessageIds,
          },
          turnId,
          seq,
        );
        this.finalizeAssistantMessage(key, turnId, text, 'done', sourceMessageId);
        this.options.store.sessions.update(key, { status: 'done' });
        this.finishTurn(key, 'done', { text, turnId });
      },
      error: (message, outcome: 'error' | 'cancelled' | 'interrupted' = 'error', turn) => {
        flushBatch();
        const { turnId, seq } = event(turn);
        sendReliable(
          'error',
          {
            sessionId: upstreamSessionId,
            bindingId,
            turnId,
            seq,
            message,
            code: outcome === 'cancelled' ? 'CANCELLED' : outcome === 'interrupted' ? 'INTERRUPTED' : 'INTERNAL',
            retryable: false,
          },
          turnId,
          seq,
        );
        finishBatcher();
        this.options.store.sessions.update(key, {
          status: outcome === 'cancelled' ? 'cancelled' : outcome === 'interrupted' ? 'interrupted' : 'error',
        });
        this.finishTurn(key, outcome, { error: message, turnId });
      },
    };
  }

  private pickInboundProfile(
    agentId?: string,
    tags?: string[],
  ): { profileId: string; agentId: string; instanceId: string } | undefined {
    let local = this.options.registry.local().filter((e) => e.status !== 'down');
    if (agentId) {
      const exact = local.find((entry) => entry.agentId === agentId || entry.instanceId === agentId);
      return exact
        ? { profileId: exact.agentId, agentId: exact.agentId, instanceId: exact.instanceId }
        : undefined;
    }
    if (tags && tags.length > 0) {
      const matched = local.filter((entry) => tags.every((tag) => entry.tags.includes(tag)));
      if (matched.length > 0) {
        local = matched;
      }
    }
    if (local.length !== 1) {
      return undefined;
    }
    const only = local[0];
    return { profileId: only.agentId, agentId: only.agentId, instanceId: only.instanceId };
  }

  private allowedDepth(origin: string | undefined, depth: number): boolean {
    if (depth >= this.maxDepth) {
      return false;
    }
    if (origin && origin === this.options.nodeId && depth > 0) {
      return false;
    }
    return true;
  }

  private async abortInboundTurn(localId: string, execution: Execution): Promise<void> {
    try {
      await execution.client.abort(execution.agentSessionId);
    } catch (error) {
      this.log.warn('inbound abort failed', { error: (error as Error).message });
    }
    const currentTurn = execution.turn;
    if (currentTurn) {
      this.failAssistantDraft(localId, currentTurn.turnId, 'cancelled');
      currentTurn.markTerminal('cancelled', 'user');
      currentTurn.finalText = '';
      currentTurn.partTexts.clear();
      currentTurn.touch();
    }
    execution.pendingContext = undefined;
    const queue = this.queues.get(localId);
    const turnId = queue?.current?.turnId ?? currentTurn?.turnId;
    if (queue) {
      queue.items = [];
      if (queue.current) this.finishTurn(localId, 'cancelled', { turnId: queue.current.turnId });
    } else {
      this.finishTurn(localId, 'cancelled', { turnId });
    }
    this.options.store.sessions.update(localId, { status: 'cancelled', queueState: 'idle' });
    this.interactions.resolveSession(localId);
    this.emit({ type: 'status', sessionId: localId, at: Date.now(), data: { status: 'cancelled' } });
  }

  private async cancelInbound(
    localId: string,
    execution: Execution,
    cancelId?: string,
    reason = 'cancelled',
  ): Promise<void> {
    try {
      await execution.client.abort(execution.agentSessionId);
    } catch {
      // ignore
    }
    const turnId = this.queues.get(localId)?.current?.turnId ?? execution.turn?.turnId;
    this.finishExecution(execution, new Error(reason), 'cancelled', false);
    this.options.store.sessions.update(localId, { status: 'cancelled', queueState: 'idle' });
    this.finishTurn(localId, 'cancelled', { turnId });
    this.options.store.interactions.resolveAll(localId);
  }

  // ----- agent event dispatch -----

  private async promptWithAnchor(
    execution: Execution,
    turn: TurnRuntime | undefined,
    text: string,
    input: { model?: string; agent?: string },
  ): Promise<PromptReceipt> {
    if (turn && execution.client.capabilities.snapshot && execution.client.getSessionSnapshot) {
      try {
        const baseline = await execution.client.getSessionSnapshot(execution.agentSessionId, turn.startedAt, {
          baselineMessageIds: [],
        });
        if (baseline.messageIds) turn.setBaselineMessageIds(baseline.messageIds);
      } catch (error) {
        this.log.debug('turn baseline snapshot failed', {
          sessionId: execution.xSessionId,
          error: (error as Error).message,
        });
      }
    }
    const receipt = await execution.client.prompt(execution.agentSessionId, text, input);
    if (turn) {
      turn.setUserMessage(receipt?.messageId);
      turn.setProviderTurnId(receipt?.turnId);
      if (receipt?.messageId) {
        this.options.store.turns.update(turn.turnId, { anchorMessageId: receipt.messageId });
      }
    }
    return receipt ?? {};
  }

  private createExecution(input: {
    kind: 'local' | 'inbound';
    xSessionId: string;
    bindingId?: string;
    peerId?: string;
    agentSessionId: string;
    instanceId: string;
    profileId: string;
    client: AgentClient;
    lease: Lease;
    sink: ExecutionSink;
    traceId: string;
    upstreamSessionId?: string;
    turnId?: string;
    promptId?: string;
    idleTtlMs?: number;
    executionTimeoutMs?: number;
  }): Execution {
    const executionId = randomUUID();
    const execution: Execution = {
      executionId,
      kind: input.kind,
      xSessionId: input.xSessionId,
      bindingId: input.bindingId,
      peerId: input.peerId,
      upstreamSessionId: input.upstreamSessionId,
      agentSessionId: input.agentSessionId,
      instanceId: input.instanceId,
      endpointId: input.lease.endpointId,
      profileId: input.profileId,
      client: input.client,
      lease: input.lease,
      sink: input.sink,
      turn: input.turnId
        ? new TurnRuntime({
            turnId: input.turnId,
            executionId,
            promptId: input.promptId ?? input.turnId,
            sessionId: input.xSessionId,
          })
        : undefined,
      idleTtlMs: input.idleTtlMs ?? this.sessionIdleTtlMs,
      finished: false,
    };
    if (input.kind === 'inbound') {
      execution.idleTimer = setTimeout(() => {
        this.finishExecution(execution, new Error('session idle timeout'));
      }, execution.idleTtlMs);
      execution.idleTimer.unref?.();
    } else {
      execution.timer = setTimeout(() => {
        this.log.warn('execution timeout', {
          sessionId: execution.xSessionId,
          turnId: execution.turn?.turnId,
          agentSessionId: execution.agentSessionId,
          profileId: execution.profileId,
          timeoutMs: input.executionTimeoutMs ?? this.executionTimeoutMs,
        });
        this.finishExecution(execution, new Error('execution timeout'));
      }, input.executionTimeoutMs ?? this.executionTimeoutMs);
      execution.timer.unref?.();
    }
    this.executions.set(input.agentSessionId, execution);
    this.executionsByXSession.set(input.xSessionId, execution);
    return execution;
  }

  private async reconcileActiveExecutions(): Promise<void> {
    await Promise.all([...this.executions.values()].map((execution) => this.reconcileExecution(execution)));
  }

  private async reconcileExecution(execution: Execution, force = false): Promise<void> {
    if (execution.finished || execution.reconciling) return;
    const client = execution.client;
    if (!client.capabilities.snapshot || !client.getSessionSnapshot) return;
    const turn = execution.turn;
    if (!turn || turn.terminalAt) return;
    if (!force && Date.now() - turn.lastSseAt < 3000) return;
    execution.reconciling = true;
    try {
      const state = await client.getSessionSnapshot(
        execution.agentSessionId,
        turn.startedAt,
        turn.snapshotAnchor(),
      );
      if (turn.terminalAt) return;
      if (state.state === 'idle') {
        turn.applySnapshot(state as TurnSnapshotObservation);
        if (execution.kind === 'inbound') {
          this.completeInboundTurn(execution, 'snapshot');
        } else {
          this.completeExecution(execution, 'snapshot');
        }
      } else if (state.state === 'error') {
        this.finishExecution(execution, new Error(state.error ?? 'agent execution failed'));
      } else if (state.state === 'missing') {
        execution.missingCount = (execution.missingCount ?? 0) + 1;
        this.log.warn('agent session missing', {
          sessionId: execution.xSessionId,
          agentSessionId: execution.agentSessionId,
          profileId: execution.profileId,
          missingCount: execution.missingCount,
          threshold: this.recoveryMissingThreshold,
        });
        if (execution.kind === 'local' && execution.missingCount >= this.recoveryMissingThreshold) {
          await this.recoverLocalSession(execution);
        } else if (execution.kind !== 'local') {
          this.finishExecution(execution, new Error('agent session is missing'));
        }
      } else if (state.state === 'running') {
        execution.missingCount = 0;
      }
    } catch (error) {
      this.log.warn('execution reconcile failed', {
        sessionId: execution.xSessionId,
        agentSessionId: execution.agentSessionId,
        error: (error as Error).message,
      });
    } finally {
      execution.reconciling = false;
    }
  }

  private handleAgentEvent(event: AgentEvent): void {
    const props = event.properties ?? {};
    const agentSessionId = extractSessionId(props);
    if (!agentSessionId) {
      return;
    }
    const execution = this.executions.get(agentSessionId);
    if (!execution) {
      const terminal = this.recentTerminals.get(agentSessionId);
      this.log.warn('late result received after execution deleted', {
        agentSessionId,
        type: event.type,
        sessionId: terminal?.sessionId,
        turnId: terminal?.turnId,
      });
      if (terminal && isTerminalAgentEvent(event)) {
        void this.recoverLateTerminal(agentSessionId, terminal);
      }
      return;
    }
    const turn = execution.turn;
    if (!turn) {
      const terminal = this.recentTerminals.get(agentSessionId);
      this.log.warn('late result received after turn binding removed', {
        agentSessionId,
        type: event.type,
        sessionId: terminal?.sessionId,
        turnId: terminal?.turnId,
      });
      if (terminal && isTerminalAgentEvent(event)) {
        void this.recoverLateTerminal(agentSessionId, terminal);
      }
      return;
    }
    if (turn.terminalAt) return;
    turn.touch();
    if (['permission.asked', 'question.asked', 'session.idle', 'session.error', 'session.interrupted', 'message.updated'].includes(event.type)) {
      this.options.store.turnEvents.add({
        sessionId: execution.xSessionId,
        turnId: turn.turnId,
        seq: turn.seq,
        type: event.type,
        payload: event.properties ?? {},
      });
    }
    switch (event.type) {
      case 'message.part.updated': {
        const part = (props.part ?? {}) as {
          id?: string;
          messageID?: string;
          type?: string;
          text?: string;
          delta?: boolean;
          tool?: string;
          state?: { status?: string; input?: unknown; output?: unknown };
        };
        const messageId = String(props.messageID ?? part.messageID ?? 'default');
        const partId = String(part.id ?? 'default');
        if (part.type === 'text' || part.type === 'reasoning') {
          const delta = turn.observePart({
            messageId,
            partId,
            kind: part.type,
            text: part.text ?? '',
            delta: Boolean(part.delta),
          });
          if (delta) {
            execution.sink.chunk(part.type === 'text' ? 'text' : 'reasoning', delta, `${messageId}:${partId}`, turn);
            if (part.type === 'text') {
              const full = turn.partText(messageId, partId);
              if (full) {
                this.options.store.turnOutputs.upsertPart({
                  sessionId: execution.xSessionId,
                  turnId: turn.turnId,
                  messageId,
                  partId,
                  kind: 'text',
                  ordinal: turn.ordinalForPart(messageId, partId),
                  text: full,
                  status: 'streaming',
                });
              }
            }
          }
        } else if (part.type === 'tool') {
          const status = part.state?.status;
          const summary = {
            toolId: `${messageId}:${partId}`,
            name: part.tool ?? 'tool',
            state: (status === 'completed' || status === 'done' ? 'done' : status === 'error' ? 'error' : 'running') as
              | 'running'
              | 'done'
              | 'error',
            input: part.state?.input,
            output: part.state?.output,
          };
          turn.observePart({ messageId, partId, kind: 'tool', tool: summary });
          execution.sink.tool(summary, turn);
        }
        return;
      }
      case 'message.updated': {
        const messageId = String(props.messageID ?? '');
        const finish = typeof props.finish === 'string' ? props.finish : undefined;
        turn.observeMessageFinish(messageId, finish);
        if (finish === 'error') {
          this.finishExecution(execution, new Error(turn.messageError ?? 'agent message failed'));
        }
        return;
      }
      case 'permission.asked': {
        execution.sink.permission({
          permissionId: String(props.id ?? props.permissionID ?? ''),
          title: String(props.title ?? props.permission ?? 'permission requested'),
          type: props.type ? String(props.type) : undefined,
        }, turn);
        return;
      }
      case 'question.asked': {
        execution.sink.question({
          questionId: String(props.id ?? props.questionID ?? ''),
          text: String(props.text ?? props.question ?? ''),
          options: Array.isArray(props.options) ? (props.options as string[]) : undefined,
          fields: Array.isArray(props.fields) ? (props.fields as QuestionField[]) : undefined,
        }, turn);
        return;
      }
      case 'session.error': {
        const message = extractErrorMessage(props) ?? 'agent session error';
        this.finishExecution(execution, new Error(message));
        return;
      }
      case 'session.idle': {
        this.handleIdleEvent(execution, turn, extractMessageId(props));
        return;
      }
      case 'session.interrupted': {
        this.finishExecution(execution, new Error('agent execution interrupted'), 'interrupted');
        return;
      }
      default:
        return;
    }
  }

  private handleIdleEvent(execution: Execution, turn: TurnRuntime, idleMessageId?: string): void {
    if (turn.isBaselineMessage(idleMessageId)) {
      this.log.debug('ignored previous-turn idle', {
        sessionId: execution.xSessionId,
        turnId: turn.turnId,
        messageId: idleMessageId,
      });
      return;
    }
    if (turn.anchor.baselineMessageIds.length > 0 && (!turn.hasOutput() || !turn.finalMessageId)) {
      // The previous turn's idle can arrive just after this turn starts.
      // With an established anchor, require a stop message before writing
      // a terminal state; the snapshot path can provide that proof.
      void this.reconcileExecution(execution, true);
      return;
    }
    if (execution.kind === 'inbound') {
      this.completeInboundTurn(execution);
    } else {
      this.completeExecution(execution);
    }
  }

  private async recoverLocalSession(execution: Execution): Promise<void> {
    if (execution.finished || execution.recovering) return;
    execution.recovering = true;
    const oldSessionId = execution.agentSessionId;
    try {
      const profile = this.options.pool.getProfile(execution.profileId);
      const created = await execution.client.createSession({
        title: execution.xSessionId,
        model: profile?.model ?? execution.lease.model,
        agent: profile?.agent ?? execution.lease.agent,
        directory: profile?.workdir ?? execution.lease.workdir,
      });
      this.executions.delete(oldSessionId);
      this.log.info('execution deleted', {
        sessionId: execution.xSessionId,
        turnId: execution.turn?.turnId,
        agentSessionId: oldSessionId,
        profileId: execution.profileId,
        reason: 'agent session recovered',
        outcome: 'recovered',
      });
      execution.agentSessionId = created.id;
      this.executions.set(created.id, execution);
      this.agentSessions.set(`${execution.xSessionId}:local:${execution.profileId}`, {
        profileId: execution.profileId,
        provider: execution.client.provider,
        agentSessionId: created.id,
      });
      this.options.store.sessions.update(execution.xSessionId, {
        agentSessionId: created.id,
        profileId: execution.profileId,
        provider: execution.client.provider,
      });
      void execution.client.abort(oldSessionId).catch(() => undefined);
      this.log.warn('agent session recovered', {
        sessionId: execution.xSessionId,
        oldSessionId,
        newSessionId: created.id,
        profileId: execution.profileId,
      });
      this.emit({
        type: 'status',
        sessionId: execution.xSessionId,
        turnId: execution.turn?.turnId,
        at: Date.now(),
        data: { status: 'running', stage: 'agent-recovered' },
      });
      this.finishExecution(execution, new Error('OPENCODE_SESSION_RECOVERED'), 'interrupted');
    } catch (error) {
      this.log.error('agent session recovery failed', {
        ...errorFields(error),
        sessionId: execution.xSessionId,
        oldSessionId,
        profileId: execution.profileId,
      });
      this.finishExecution(execution, new Error('agent session is missing'));
    } finally {
      execution.recovering = false;
    }
  }

  private completeInboundTurn(execution: Execution, source: 'sse' | 'snapshot' = 'sse'): void {
    if (execution.finished) {
      return;
    }
    const turn = execution.turn;
    if (!turn || !turn.markTerminal('done', source)) {
      return;
    }
    if (execution.timer) {
      clearTimeout(execution.timer);
    }
    if (execution.idleTimer) {
      clearTimeout(execution.idleTimer);
    }
    const result = turn.result();
    this.rememberTerminal(execution, turn, result.text);
    execution.sink.done(result.text, turn);
    execution.turn = undefined;
    execution.idleTimer = setTimeout(() => {
      // The turn already completed; idle cleanup must not emit a turn-level
      // error or re-arm the upstream remote timeout.
      this.finishExecution(execution, new Error('session idle timeout'), 'error', false);
    }, execution.idleTtlMs);
    execution.idleTimer.unref?.();
  }

  private completeExecution(execution: Execution, source: 'sse' | 'snapshot' = 'sse'): void {
    if (execution.finished) {
      return;
    }
    const turn = execution.turn;
    if (!turn || !turn.markTerminal('done', source)) {
      return;
    }
    execution.finished = true;
    if (execution.timer) {
      clearTimeout(execution.timer);
    }
    if (execution.idleTimer) {
      clearTimeout(execution.idleTimer);
    }
    const result = turn.result();
    this.rememberTerminal(execution, turn, result.text);
    execution.sink.done(result.text, turn);
    this.executions.delete(execution.agentSessionId);
    if (execution.bindingId) {
      this.executionsByBinding.delete(execution.bindingId);
    }
    this.executionsByXSession.delete(execution.xSessionId);
    this.log.info('execution deleted', {
      sessionId: execution.xSessionId,
      turnId: turn.turnId,
      agentSessionId: execution.agentSessionId,
      profileId: execution.profileId,
      reason: 'completed',
      terminalSource: source,
    });
    execution.lease.release();
  }

  private rememberTerminal(execution: Execution, turn: TurnRuntime, text: string): void {
    this.recentTerminals.set(execution.agentSessionId, {
      sessionId: execution.xSessionId,
      turnId: turn.turnId,
      client: execution.client,
      anchor: turn.snapshotAnchor(),
      text,
      recovered: false,
      recovering: false,
      at: Date.now(),
    });
    for (const [key, value] of this.recentTerminals) {
      if (Date.now() - value.at > 10 * 60 * 1000) this.recentTerminals.delete(key);
    }
  }

  private async recoverLateTerminal(
    agentSessionId: string,
    terminal: { sessionId: string; turnId: string; client: AgentClient; anchor: ReturnType<TurnRuntime['snapshotAnchor']>; text: string; recovered: boolean; recovering: boolean; at: number },
  ): Promise<void> {
    if (terminal.recovered || terminal.recovering || !terminal.client.capabilities.snapshot || !terminal.client.getSessionSnapshot) return;
    terminal.recovering = true;
    try {
      const snapshot = await terminal.client.getSessionSnapshot(
        agentSessionId,
        Date.now() - 10 * 60 * 1000,
        terminal.anchor,
      );
      if (snapshot.state !== 'idle' || !snapshot.text || snapshot.text.length <= terminal.text.length) return;
      terminal.recovered = true;
      this.log.warn('late result recovered', {
        sessionId: terminal.sessionId,
        turnId: terminal.turnId,
        previousLength: terminal.text.length,
        recoveredLength: snapshot.text.length,
        sourceMessageId: snapshot.finalMessageId,
      });
      const draftKey = this.draftKey(terminal.sessionId, terminal.turnId);
      const draft = this.drafts.get(draftKey);
      if (draft?.timer) clearTimeout(draft.timer);
      this.drafts.delete(draftKey);
      const existing = this.options.store.messages.findAssistantByTurn(terminal.sessionId, terminal.turnId);
      if (existing) {
        this.options.store.messages.updateContent(existing.id, {
          content: snapshot.text,
          status: 'done',
          sourceMessageId: snapshot.finalMessageId,
        });
      } else {
        this.options.store.messages.append({
          sessionId: terminal.sessionId,
          role: 'assistant',
          content: snapshot.text,
          traceId: randomUUID(),
          status: 'done',
          turnId: terminal.turnId,
          sourceMessageId: snapshot.finalMessageId,
        });
      }
      this.persistTurnOutput(terminal.sessionId, terminal.turnId, snapshot.text, 'done', snapshot.finalMessageId);
      this.emit({
        type: 'done',
        sessionId: terminal.sessionId,
        turnId: terminal.turnId,
        at: Date.now(),
        data: { text: snapshot.text, sourceMessageId: snapshot.finalMessageId, recovered: true },
      });
    } catch (error) {
      this.log.debug('late terminal recovery failed', {
        sessionId: terminal.sessionId,
        error: (error as Error).message,
      });
    } finally {
      terminal.recovering = false;
    }
  }

  private finishExecution(
    execution: Execution,
    error: Error,
    outcome: 'error' | 'cancelled' | 'interrupted' = 'error',
    notify = true,
  ): void {
    if (execution.finished) {
      return;
    }
    const turn = execution.turn;
    turn?.markTerminal(outcome === 'cancelled' ? 'cancelled' : outcome === 'interrupted' ? 'interrupted' : 'error', 'sse');
    execution.finished = true;
    if (execution.timer) {
      clearTimeout(execution.timer);
    }
    if (execution.idleTimer) {
      clearTimeout(execution.idleTimer);
    }
    const batcher = this.batches.get(execution.xSessionId);
    if (batcher) {
      batcher.close();
      this.batches.delete(execution.xSessionId);
    }
    this.failAssistantDraft(execution.xSessionId, turn?.turnId, outcome === 'cancelled' ? 'cancelled' : 'error');
    if (notify) execution.sink.error(error.message, outcome, turn);
    this.executions.delete(execution.agentSessionId);
    if (execution.bindingId) {
      this.executionsByBinding.delete(execution.bindingId);
    }
    this.executionsByXSession.delete(execution.xSessionId);
    this.log.info('execution deleted', {
      sessionId: execution.xSessionId,
      turnId: turn?.turnId,
      agentSessionId: execution.agentSessionId,
      profileId: execution.profileId,
      reason: error.message,
      outcome,
    });
    execution.lease.release();
  }

  private fail(sessionId: string, message: string): void {
    if (this.stopping) {
      return;
    }
    this.options.store.sessions.update(sessionId, { status: 'error', queueState: 'idle' });
    this.emit({ type: 'error', sessionId, at: Date.now(), data: { message } });
    this.finishTurn(sessionId, 'error', { error: message });
    this.rejectCompletion(sessionId, new Error(message));
  }

  private emit(event: SessionEvent): void {
    if (event.sessionId && event.seq !== undefined) {
      const list = this.eventLog.get(event.sessionId) ?? [];
      list.push(event);
      if (list.length > 500) {
        list.splice(0, list.length - 500);
      }
      this.eventLog.set(event.sessionId, list);
    }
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

function isTerminal(status: SessionStatus): boolean {
  return status === 'done' || status === 'error' || status === 'cancelled' || status === 'frozen';
}

function sockChannel(session: SessionRecord | undefined): SessionChannel {
  return session?.channel ?? 'web';
}

function sinkChannel(session: SessionRecord | undefined): SessionChannel {
  return sockChannel(session);
}

function lastAssistantText(messages: { role: string; content: string }[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'assistant') {
      return messages[i].content;
    }
  }
  return '';
}

function isTerminalAgentEvent(event: AgentEvent): boolean {
  return event.type === 'session.idle' || event.type === 'message.updated';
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

function extractMessageId(props: Record<string, unknown>): string | undefined {
  const direct = props.messageID ?? props.messageId;
  if (typeof direct === 'string') return direct;
  const part = props.part as { messageID?: string; messageId?: string } | undefined;
  return typeof part?.messageID === 'string' ? part.messageID : typeof part?.messageId === 'string' ? part.messageId : undefined;
}

function extractErrorMessage(props: Record<string, unknown>): string | undefined {
  const error = props.error as { message?: string; data?: { message?: string } } | undefined;
  if (error) {
    return error.message ?? error.data?.message;
  }
  return typeof props.message === 'string' ? props.message : undefined;
}
