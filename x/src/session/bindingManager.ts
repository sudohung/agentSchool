import { silentLogger, type Logger } from '../logger';
import type { BindingsConfig } from '../config/config';
import type { ChatMessage } from '../protocol/types';
import type { SessionRecord, Store } from '../store/dao';
import type { ProviderRegistry } from '../executor/registry';
import type {
  AnswerInput,
  Binding,
  BindingState,
  ExecutorHost,
  ExecutorRef,
  InteractionRef,
  OpenResult,
  TurnRef,
} from '../executor/types';
import { executorKey } from '../decision/executorRef';

export interface BindingManagerOptions {
  store: Store;
  registry: ProviderRegistry;
  host: () => ExecutorHost;
  config: BindingsConfig;
  logger?: Logger;
  buildContext: (sessionId: string, binding: Binding) => ChatMessage[];
}

export interface AcquireOptions {
  title?: string;
  budgetTokens?: number;
}

export interface BindingStats {
  acquired: number;
  resumed: number;
  rebuilt: number;
  parked: number;
  activated: number;
  closed: number;
  reaped: number;
  delivered: number;
  transitions: Record<string, number>;
}

export class BindingManager {
  private readonly log: Logger;
  private readonly counters: BindingStats = {
    acquired: 0,
    resumed: 0,
    rebuilt: 0,
    parked: 0,
    activated: 0,
    closed: 0,
    reaped: 0,
    delivered: 0,
    transitions: {},
  };

  constructor(private readonly options: BindingManagerOptions) {
    this.log = (options.logger ?? silentLogger).child({ component: 'bindingManager' });
  }

  stats(): BindingStats {
    return { ...this.counters, transitions: { ...this.counters.transitions } };
  }

  private transition(from: BindingState, to: BindingState): void {
    const key = `${from}->${to}`;
    this.counters.transitions[key] = (this.counters.transitions[key] ?? 0) + 1;
  }

  get config(): BindingsConfig {
    return this.options.config;
  }

  list(sessionId: string): Binding[] {
    return this.options.store.bindings.listBySession(sessionId);
  }

  get(bindingId: string): Binding | undefined {
    return this.options.store.bindings.get(bindingId);
  }

  active(sessionId: string): Binding | undefined {
    return this.list(sessionId).find((binding) => binding.state === 'active');
  }

  forTurn(turnId: string): Binding | undefined {
    const turn = this.options.store.turns.get(turnId);
    if (turn?.bindingId) {
      return this.get(turn.bindingId);
    }
    return undefined;
  }

  resolve(sessionId: string, bindingId?: string, turnId?: string): Binding | undefined {
    if (bindingId) {
      const byId = this.get(bindingId);
      if (byId && byId.sessionId === sessionId) return byId;
    }
    if (turnId) {
      const byTurn = this.forTurn(turnId);
      if (byTurn && byTurn.sessionId === sessionId) return byTurn;
    }
    return this.active(sessionId);
  }

  async acquire(sessionId: string, ref: ExecutorRef, options: AcquireOptions = {}): Promise<Binding> {
    const provider = this.options.registry.require(ref.provider);
    const key = executorKey(ref);
    let binding = this.options.store.bindings.find(sessionId, key);
    if (!binding) {
      const existing = this.list(sessionId).filter(
        (item) => item.state !== 'closed' && item.state !== 'failed',
      );
      if (existing.length >= this.options.config.maxPerSession) {
        const victim = existing
          .filter((item) => item.state === 'parked' || item.state === 'stale')
          .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
        if (victim) {
          await this.close(victim, 'quota-lru');
        } else {
          throw new Error(`BINDING_QUOTA_EXCEEDED: session ${sessionId} already has ${existing.length} bindings`);
        }
      }
      binding = this.options.store.bindings.create({
        sessionId,
        executorKey: key,
        executor: ref,
        state: 'provisioning',
        replayCursor: 0,
      });
    }

    // Park any other active binding before activating the requested one.
    // When multi-binding is disabled, only one binding may survive per session.
    const parkedBefore: Binding[] = [];
    for (const other of this.list(sessionId)) {
      if (other.id === binding.id) continue;
      if (!this.options.config.multi) {
        await this.close(other, 'multi-binding-disabled');
        continue;
      }
      if (other.state === 'active' || other.state === 'idle') {
        await this.park(other);
        parkedBefore.push(other);
      }
    }

    if (binding.state === 'closed' || binding.state === 'failed') {
      binding = this.options.store.bindings.update(binding.id, {
        state: 'provisioning',
        generation: binding.generation + 1,
        remoteRef: undefined,
        resumeToken: undefined,
        lastError: undefined,
      }) ?? binding;
    }

    try {
      let result: OpenResult;
      if (binding.remoteRef && (binding.state === 'parked' || binding.state === 'stale')) {
        this.counters.resumed += 1;
        result = await provider.resume(binding, this.options.buildContext(sessionId, binding));
      } else if (binding.remoteRef) {
        result = { remoteRef: binding.remoteRef, resumeToken: binding.resumeToken };
      } else {
        result = await provider.open(binding, {
          sessionId,
          bindingId: binding.id,
          executor: ref,
          context: this.options.buildContext(sessionId, binding),
          budgetTokens: options.budgetTokens ?? 32000,
          title: options.title,
        });
      }
      if (result.rebuilt) this.counters.rebuilt += 1;
      this.counters.acquired += 1;
      binding = this.options.store.bindings.update(binding.id, {
        state: 'active',
        remoteRef: result.remoteRef,
        resumeToken: result.resumeToken ?? binding.resumeToken,
        replayCursor: result.rebuilt ? 0 : binding.replayCursor,
        lastError: undefined,
        lastUsedAt: Date.now(),
      }) ?? binding;
      this.mirror(binding);
      return binding;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.store.bindings.update(binding.id, { state: 'failed', lastError: message });
      // Keep the session usable if the new target failed: restore the binding
      // that was active before this acquire attempt.
      if (!this.active(sessionId)) {
        for (const previous of parkedBefore) {
          const current = this.get(previous.id);
          if (current?.state === 'parked') {
            this.options.store.bindings.update(current.id, { state: 'active' });
            this.mirror({ ...current, state: 'active' });
            break;
          }
        }
      }
      this.log.warn('binding acquire failed', {
        sessionId,
        bindingId: binding.id,
        provider: ref.provider,
        executor: ref.uri,
        error: message,
      });
      throw error;
    }
  }

  async activate(bindingId: string): Promise<Binding | undefined> {
    const binding = this.get(bindingId);
    if (!binding) return undefined;
    for (const other of this.list(binding.sessionId)) {
      if (other.id !== binding.id && (other.state === 'active' || other.state === 'idle')) {
        await this.park(other);
      }
    }
    const next = this.options.store.bindings.update(binding.id, { state: 'active', lastUsedAt: Date.now() });
    if (next) {
      this.counters.activated += 1;
      this.transition(binding.state, 'active');
      this.mirror(next);
    }
    return next;
  }

  async park(binding: Binding): Promise<void> {
    if (binding.state === 'parked' || binding.state === 'closed') return;
    this.counters.parked += 1;
    this.transition(binding.state, 'parked');
    const provider = this.options.registry.get(binding.executor.provider);
    try {
      await provider?.park(binding);
    } catch (error) {
      this.log.warn('binding park failed', {
        bindingId: binding.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.options.store.bindings.update(binding.id, { state: 'parked', lastUsedAt: Date.now() });
  }

  async close(binding: Binding, reason: string): Promise<void> {
    if (binding.state === 'closed') return;
    this.counters.closed += 1;
    if (reason.startsWith('parked-')) this.counters.reaped += 1;
    this.transition(binding.state, 'closed');
    this.options.store.bindings.update(binding.id, { state: 'closing' });
    const provider = this.options.registry.get(binding.executor.provider);
    try {
      await provider?.close(binding, reason);
    } catch (error) {
      this.log.warn('binding close failed', {
        bindingId: binding.id,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.options.store.bindings.update(binding.id, { state: 'closed', lastUsedAt: Date.now() });
  }

  async closeAll(sessionId: string, reason: string): Promise<void> {
    for (const binding of this.list(sessionId)) {
      if (binding.state !== 'closed') {
        await this.close(binding, reason);
      }
    }
  }

  markPeerStale(peerId: string): void {
    for (const binding of this.options.store.bindings.listByPeer('xpeer', peerId)) {
      if (binding.state === 'active' || binding.state === 'idle') {
        this.options.store.bindings.update(binding.id, { state: 'stale' });
      }
    }
  }

  markSessionStale(sessionId: string): void {
    for (const binding of this.list(sessionId)) {
      if (binding.state === 'active' || binding.state === 'idle') {
        this.options.store.bindings.update(binding.id, { state: 'stale' });
      }
    }
  }

  recover(): void {
    for (const binding of this.options.store.bindings.listByState(['provisioning', 'closing', 'active', 'idle', 'parked'])) {
      if (binding.state === 'provisioning') {
        this.options.store.bindings.update(binding.id, { state: 'failed', lastError: 'interrupted during open' });
      } else if (binding.state === 'closing') {
        this.options.store.bindings.update(binding.id, { state: 'closed' });
      } else {
        this.options.store.bindings.update(binding.id, { state: 'stale' });
      }
    }
  }

  async reap(now = Date.now()): Promise<number> {
    let closed = 0;
    const parked = this.options.store.bindings.listByState(['parked']);
    for (const binding of parked) {
      if (now - binding.lastUsedAt >= this.options.config.parkedTtlMs) {
        await this.close(binding, 'parked-ttl');
        closed += 1;
      }
    }
    closed += await this.enforceSessionLimit();
    closed += await this.enforcePeerLimit();
    return closed;
  }

  private async enforceSessionLimit(): Promise<number> {
    const limits = this.options.config.maxParkedPerSession;
    if (limits <= 0) return 0;
    let closed = 0;
    const bySession = new Map<string, Binding[]>();
    for (const binding of this.options.store.bindings.listByState(['parked'])) {
      const list = bySession.get(binding.sessionId) ?? [];
      list.push(binding);
      bySession.set(binding.sessionId, list);
    }
    for (const list of bySession.values()) {
      const sorted = list.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      while (sorted.length > limits) {
        const victim = sorted.shift();
        if (!victim) break;
        await this.close(victim, 'parked-session-limit');
        closed += 1;
      }
    }
    return closed;
  }

  private async enforcePeerLimit(): Promise<number> {
    const limit = this.options.config.maxParkedPerPeer;
    if (limit <= 0) return 0;
    let closed = 0;
    const byPeer = new Map<string, Binding[]>();
    for (const binding of this.options.store.bindings.listByState(['parked'])) {
      if (binding.executor.provider !== 'xpeer' || !binding.executor.nodeId) continue;
      const list = byPeer.get(binding.executor.nodeId) ?? [];
      list.push(binding);
      byPeer.set(binding.executor.nodeId, list);
    }
    for (const list of byPeer.values()) {
      const sorted = list.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      while (sorted.length > limit) {
        const victim = sorted.shift();
        if (!victim) break;
        await this.close(victim, 'parked-peer-limit');
        closed += 1;
      }
    }
    return closed;
  }

  async answer(binding: Binding, interaction: InteractionRef, input: AnswerInput): Promise<void> {
    const provider = this.options.registry.require(binding.executor.provider);
    await provider.answer(binding, interaction, input);
  }

  async cancel(binding: Binding, turn: TurnRef, reason: string): Promise<void> {
    const provider = this.options.registry.require(binding.executor.provider);
    await provider.cancel(binding, turn, reason);
  }

  markTurnDelivered(binding: Binding, cursor?: number): Binding | undefined {
    if (binding.state === 'closed' || binding.state === 'closing' || binding.state === 'failed') {
      return this.get(binding.id);
    }
    this.counters.delivered += 1;
    const next = this.options.store.bindings.update(binding.id, {
      state: 'idle',
      lastUsedAt: Date.now(),
      ...(cursor === undefined ? {} : { replayCursor: Math.max(binding.replayCursor, cursor) }),
    });
    if (next) this.mirror(next);
    return next;
  }

  private mirror(binding: Binding): void {
    if (binding.state !== 'active' && binding.state !== 'idle') return;
    const patch: Partial<SessionRecord> = { profileId: binding.profileId };
    if (binding.executor.provider === 'opencode') {
      patch.agentSessionId = binding.remoteRef;
      patch.remoteSessionId = undefined;
    } else {
      patch.remoteSessionId = binding.remoteRef;
    }
    if (this.options.store.sessions.get(binding.sessionId)) {
      this.options.store.sessions.update(binding.sessionId, patch);
    }
  }
}

export function isTerminalBinding(state: BindingState): boolean {
  return state === 'closed' || state === 'failed';
}
