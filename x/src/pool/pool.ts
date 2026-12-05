import { createHash, randomUUID } from 'node:crypto';
import {
  BUILTIN_DECISION_INSTANCE_ID,
  isBuiltinDecisionProfile,
  type AgentInstanceConfig,
  type AgentProfileConfig,
} from '../config/config';
import { deriveProfiles } from '../config/config';
import { createLogger, silentLogger, type Logger } from '../logger';
import type { CapabilityEntry } from '../protocol/types';
import type {
  AgentCapabilities,
  AgentCatalog,
  AgentCreateSessionInput,
  AgentEvent,
  AgentPromptInput,
  AgentSessionId,
  AgentSnapshot,
  AgentSnapshotAnchor,
  PromptReceipt,
} from '../agent/types';
import { AgentBackendRegistry } from '../agent/registry';
import { CircuitBreaker } from './circuitBreaker';
import { EventHub } from './eventHub';
import { Semaphore } from './semaphore';

export type { AgentProviderAdapter, ProviderSnapshotAnchor } from './providerAdapter';

export interface AgentClient {
  readonly provider: string;
  readonly capabilities: AgentCapabilities;
  health(): Promise<boolean>;
  createSession(input?: AgentCreateSessionInput): Promise<{ id: AgentSessionId }>;
  prompt(sessionId: AgentSessionId, text: string, input?: AgentPromptInput): Promise<PromptReceipt>;
  abort(sessionId: AgentSessionId): Promise<void>;
  replyPermission(sessionId: AgentSessionId, permissionId: string, response: 'once' | 'always' | 'reject'): Promise<void>;
  answerQuestion(sessionId: AgentSessionId, questionId: string, input: string | { text?: string; answers?: Record<string, unknown> }): Promise<void>;
  getSessionSnapshot?(sessionId: AgentSessionId, startedAt?: number, anchor?: AgentSnapshotAnchor): Promise<AgentSnapshot>;
  catalog?(): Promise<AgentCatalog>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
  startEvents(): void;
  stopEvents(): void;
}

export class NoAgentAvailableError extends Error {
  constructor(message = 'no agent available') {
    super(message);
    this.name = 'NoAgentAvailableError';
  }
}

interface InstanceRuntime {
  endpointId: string;
  /** Normalized upstream identity used for event-stream de-duplication. */
  streamKey: string;
  /** Legacy per-profile instance ids that share this endpoint. */
  instanceIds: Set<string>;
  instanceId: string;
  provider: string;
  providerOptions: string;
  baseUrl: string;
  token?: string;
  password?: string;
  version?: AgentProfileConfig['version'];
  client: AgentClient;
  breaker: CircuitBreaker;
  healthy: boolean;
  streamHealthy: boolean;
  endpointActive: number;
  endpointMax?: number;
}

export interface EndpointStatus {
  endpointId: string;
  provider: string;
  baseUrl: string;
  instanceIds: string[];
  profiles: string[];
  healthy: boolean;
  streamHealthy: boolean;
  breaker: string;
  active: number;
  queued: number;
  maxConcurrency?: number;
}

interface ProfileEntry {
  config: AgentProfileConfig;
  runtime: InstanceRuntime;
  semaphore: Semaphore;
  version: number;
}

interface PoolWaiter {
  entry: ProfileEntry;
  options: AcquireOptions;
  timeout: number;
  timer?: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (lease: Lease) => void;
  reject: (error: Error) => void;
}

export interface Lease {
  leaseId: string;
  profileId: string;
  instanceId: string;
  endpointId?: string;
  model?: string;
  agent?: string;
  workdir?: string;
  client: AgentClient;
  release: () => void;
}

export interface ProfileConfigView extends Omit<AgentProfileConfig, 'token' | 'password'> {
  configured: boolean;
  builtin?: boolean;
  healthy?: boolean;
  streamHealthy?: boolean;
  active?: number;
  queued?: number;
  breaker?: string;
}

export interface AcquireOptions {
  tags?: string[];
  profileId?: string;
  includeInternal?: boolean;
  /** Compatibility alias for profileId. */
  instanceId?: string;
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface PoolStatus {
  id: string;
  instanceId: string;
  endpointId?: string;
  tags: string[];
  internal?: boolean;
  model?: string;
  healthy: boolean;
  streamHealthy?: boolean;
  active: number;
  queued: number;
  breaker: string;
  maxConcurrency: number;
}

export interface AgentPoolOptions {
  nodeId?: string;
  instances?: AgentInstanceConfig[];
  profiles?: AgentProfileConfig[];
  globalConcurrency?: number;
  logger?: Logger;
  clientFactory?: (profile: AgentProfileConfig, logger: Logger) => AgentClient;
  backendRegistry?: AgentBackendRegistry;
  healthIntervalMs?: number;
  healthTimeoutMs?: number;
  acquireTimeoutMs?: number;
  maxQueueSize?: number;
  eventHub?: EventHub;
}

export class AgentPool {
  private readonly profiles = new Map<string, ProfileEntry>();
  private readonly configs = new Map<string, AgentProfileConfig>();
  private readonly runtimes = new Map<string, InstanceRuntime>();
  private readonly events: EventHub;
  private readonly global: Semaphore;
  private readonly logger: Logger;
  private readonly sticky = new Map<string, string>();
  private readonly healthIntervalMs: number;
  private readonly healthTimeoutMs: number;
  private readonly acquireTimeoutMs: number;
  private readonly maxQueueSize: number;
  private readonly backendRegistry: AgentBackendRegistry;
  private readonly waiters: PoolWaiter[] = [];
  private readonly reconnectListeners = new Set<(profileId: string, client: AgentClient) => void>();
  private healthTimer?: NodeJS.Timeout;
  private started = false;

  constructor(private readonly options: AgentPoolOptions) {
    this.logger = (options.logger ?? silentLogger).child({ component: 'pool' });
    this.global = new Semaphore(options.globalConcurrency ?? 4);
    this.healthIntervalMs = options.healthIntervalMs ?? 15000;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 5000;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? 60000;
    this.maxQueueSize = options.maxQueueSize ?? 50;
    this.backendRegistry = options.backendRegistry ?? new AgentBackendRegistry();
    this.events = options.eventHub ?? new EventHub({ logger: this.logger });
    const profiles = options.profiles ?? deriveProfiles(options.instances ?? []);
    for (const profile of profiles) {
      this.configs.set(profile.id, cloneProfile(profile));
      if (profile.enabled) {
        this.ensureEntry(profile);
      }
    }
  }

  private ensureEntry(profile: AgentProfileConfig): ProfileEntry {
    const identity = endpointIdentity(profile);
    let runtime = this.runtimes.get(identity.endpointId);
    if (runtime && !runtimeMatchesProfile(runtime, profile, identity)) {
      const siblings = [...this.profiles.values()].filter((entry) => entry.runtime === runtime);
      if (siblings.length > 0) {
        throw new Error(`endpoint ${identity.endpointId} is already configured with different provider/baseUrl/token/password/version`);
      }
      this.events.detach(runtime.endpointId);
      runtime.client.stopEvents();
      this.runtimes.delete(runtime.endpointId);
      runtime = undefined;
    }
    if (!runtime) {
      let client: AgentClient;
      if (this.options.clientFactory) {
        client = this.options.clientFactory(profile, this.logger);
      } else {
        client = this.backendRegistry.create(profile, {
          logger: this.logger,
          onStreamOpen: () => this.recordStreamOpen(identity.endpointId),
          onStreamFailure: (error) => this.recordStreamFailure(identity.endpointId, error),
          onReconnect: () => this.notifyReconnect(identity.endpointId, client),
        });
      }
      runtime = {
        endpointId: identity.endpointId,
        streamKey: identity.streamKey,
        instanceIds: new Set([profile.instanceId]),
        instanceId: profile.instanceId,
        provider: profile.provider ?? 'opencode',
        providerOptions: stableJson(profile.providerOptions ?? {}),
        baseUrl: profile.baseUrl,
        token: profile.token,
        password: profile.password,
        version: normalizeVersion(profile.version),
        client,
        breaker: new CircuitBreaker(),
        healthy: true,
        streamHealthy: true,
        endpointActive: 0,
        endpointMax: profile.endpointMaxConcurrency,
      };
      this.runtimes.set(identity.endpointId, runtime);
      this.events.attach(identity.endpointId, identity.streamKey, client);
      if (this.started) {
        runtime.client.startEvents();
        void this.checkRuntime(runtime);
      }
    } else {
      runtime.instanceIds.add(profile.instanceId);
      this.logger.info('profile shares upstream endpoint', {
        endpointId: identity.endpointId,
        profileId: profile.id,
        baseUrl: runtime.baseUrl,
      });
    }
    const entry: ProfileEntry = {
      config: cloneProfile(profile),
      runtime,
      semaphore: new Semaphore(profile.maxConcurrency),
      version: 1,
    };
    this.profiles.set(profile.id, entry);
    this.refreshEndpointLimit(runtime);
    return entry;
  }

  private refreshEndpointLimit(runtime: InstanceRuntime): void {
    const limits = [...this.profiles.values()]
      .filter((entry) => entry.runtime === runtime)
      .map((entry) => entry.config.endpointMaxConcurrency)
      .filter((limit): limit is number => typeof limit === 'number' && limit > 0);
    runtime.endpointMax = limits.length > 0 ? Math.min(...limits) : undefined;
  }

  private pruneRuntimeInstances(runtime: InstanceRuntime): void {
    const used = [...this.profiles.values()]
      .filter((entry) => entry.runtime === runtime)
      .map((entry) => entry.config.instanceId);
    runtime.instanceIds.clear();
    for (const instanceId of used) runtime.instanceIds.add(instanceId);
    if (used.length > 0) runtime.instanceId = used[0];
  }

  private cleanupRuntime(endpointId: string): void {
    const stillUsed = [...this.profiles.values()].some((entry) => entry.runtime.endpointId === endpointId);
    if (stillUsed) {
      const runtime = this.runtimes.get(endpointId);
      if (runtime) {
        this.refreshEndpointLimit(runtime);
        this.pruneRuntimeInstances(runtime);
      }
      return;
    }
    const runtime = this.runtimes.get(endpointId);
    if (runtime) {
      this.events.detach(endpointId);
      runtime.client.stopEvents();
      this.runtimes.delete(endpointId);
    }
  }

  listProfiles(): ProfileConfigView[] {
    return [...this.configs.values()].map((profile) => {
      const entry = this.profiles.get(profile.id);
      return {
        ...cloneProfile(profile),
        token: undefined,
        password: undefined,
        endpointId: entry?.runtime.endpointId ?? endpointIdentity(profile).endpointId,
        maxConcurrency: profile.maxConcurrency,
        configured: true,
        builtin: isBuiltinDecisionProfile(profile.id),
        healthy: entry?.runtime.healthy,
        streamHealthy: entry?.runtime.streamHealthy,
        active: entry?.semaphore.activeCount,
        queued: entry ? this.queuedFor(entry) : undefined,
        breaker: entry?.runtime.breaker.state,
      };
    });
  }

  exportProfiles(): AgentProfileConfig[] {
    return [...this.configs.values()].map(cloneProfile);
  }

  upsertProfile(profile: AgentProfileConfig): void {
    if (isBuiltinDecisionProfile(profile.id)) {
      profile = {
        ...profile,
        id: profile.id,
        instanceId: BUILTIN_DECISION_INSTANCE_ID,
      };
    } else if (profile.internal) {
      throw new Error('only the built-in decision profile may be internal');
    }
    const current = this.configs.get(profile.id);
    const next = cloneProfile(profile);
    if (current && !profile.token) {
      next.token = current.token;
    }
    if (current && !profile.password) {
      next.password = current.password;
    }
    const existing = this.profiles.get(profile.id);
    if (!next.enabled) {
      if (existing && this.isBusy(existing)) {
        throw new Error(`profile ${profile.id} is busy`);
      }
      const previousEndpointId = existing?.runtime.endpointId;
      this.profiles.delete(profile.id);
      this.configs.set(profile.id, next);
      if (previousEndpointId) this.cleanupRuntime(previousEndpointId);
      this.cleanupRuntime(endpointIdentity(next).endpointId);
      return;
    }
    const nextIdentity = endpointIdentity(next);
    const nextEndpointId = nextIdentity.endpointId;
    const connectionChanged = Boolean(existing && !runtimeMatchesProfile(existing.runtime, next, nextIdentity));
    const endpointChanged = Boolean(existing && (existing.runtime.endpointId !== nextEndpointId || connectionChanged));
    const sharedInstance = [...this.profiles.values()].some(
      (entry) => entry !== existing && entry.config.instanceId === next.instanceId,
    );
    if (existing && connectionChanged && sharedInstance) {
      // Legacy instanceId is still a logical identity. Refuse an in-place URL
      // change that would silently split profiles that were declared together.
      throw new Error(`instance ${next.instanceId} is already configured with a different endpoint`);
    }
    if (
      existing &&
      (existing.semaphore.activeCount > 0 || existing.semaphore.queuedCount > 0) &&
      (endpointChanged ||
        existing.config.maxConcurrency !== next.maxConcurrency ||
        existing.config.endpointMaxConcurrency !== next.endpointMaxConcurrency)
    ) {
      throw new Error(`profile ${profile.id} is busy; stop its sessions before changing endpoint/concurrency`);
    }
    const runtimeChanged =
      !existing ||
      endpointChanged ||
      existing.config.maxConcurrency !== next.maxConcurrency ||
      existing.config.endpointMaxConcurrency !== next.endpointMaxConcurrency;
    if (existing && !runtimeChanged) {
      this.configs.set(profile.id, next);
      existing.config = next;
      existing.version += 1;
      this.refreshEndpointLimit(existing.runtime);
      return;
    }
    const previousEndpointId = existing?.runtime.endpointId;
    this.configs.set(profile.id, next);
    this.profiles.delete(profile.id);
    try {
      this.ensureEntry(next);
    } catch (error) {
      if (existing) {
        this.profiles.set(profile.id, existing);
        this.refreshEndpointLimit(existing.runtime);
      }
      if (current) {
        this.configs.set(profile.id, current);
      } else {
        this.configs.delete(profile.id);
      }
      throw error;
    }
    if (previousEndpointId) this.cleanupRuntime(previousEndpointId);
  }

  removeProfile(profileId: string): void {
    if (isBuiltinDecisionProfile(profileId)) {
      throw new Error(`profile ${profileId} is built-in`);
    }
    const entry = this.profiles.get(profileId);
    if (entry && this.isBusy(entry)) {
      throw new Error(`profile ${profileId} is busy`);
    }
    const config = this.configs.get(profileId);
    if (!config) {
      throw new Error(`profile ${profileId} not found`);
    }
    const endpointId = entry?.runtime.endpointId ?? endpointIdentity(config).endpointId;
    this.profiles.delete(profileId);
    this.configs.delete(profileId);
    for (const [sessionId, sticky] of [...this.sticky.entries()]) {
      if (sticky === profileId) this.sticky.delete(sessionId);
    }
    this.cleanupRuntime(endpointId);
  }

  async testProfile(profileId: string): Promise<boolean> {
    const entry = this.profiles.get(profileId);
    if (!entry) {
      throw new Error(`profile ${profileId} is not enabled`);
    }
    let ok = false;
    try {
      ok = await withTimeout(entry.runtime.client.health(), this.healthTimeoutMs);
    } catch {
      ok = false;
    }
    const wasHealthy = entry.runtime.healthy;
    if (ok) {
      entry.runtime.breaker.success();
      entry.runtime.healthy = true;
    } else {
      entry.runtime.breaker.failure();
      entry.runtime.healthy = entry.runtime.breaker.allow();
    }
    if (wasHealthy !== entry.runtime.healthy) {
      entry.version += 1;
    }
    return ok;
  }

  get instanceIds(): string[] {
    return [...this.profiles.keys()];
  }

  get profileIds(): string[] {
    return [...this.profiles.keys()];
  }

  onClientReconnect(listener: (profileId: string, client: AgentClient) => void): () => void {
    this.reconnectListeners.add(listener);
    return () => this.reconnectListeners.delete(listener);
  }

  private notifyReconnect(endpointId: string, client: AgentClient): void {
    for (const entry of this.profiles.values()) {
      if (entry.runtime.endpointId !== endpointId) continue;
      for (const listener of this.reconnectListeners) {
        try {
          listener(entry.config.id, client);
        } catch (error) {
          this.logger.warn('reconnect listener failed', {
            profileId: entry.config.id,
            endpointId,
            error: (error as Error).message,
          });
        }
      }
    }
  }

  private recordStreamOpen(endpointId: string): void {
    const runtime = this.runtimes.get(endpointId);
    if (!runtime) return;
    runtime.streamHealthy = true;
    runtime.breaker.success();
    for (const entry of this.profiles.values()) {
      if (entry.runtime === runtime) entry.version += 1;
    }
  }

  private recordStreamFailure(endpointId: string, error: Error): void {
    const runtime = this.runtimes.get(endpointId);
    if (!runtime) return;
    runtime.streamHealthy = false;
    runtime.breaker.failure();
    runtime.healthy = runtime.breaker.allow();
    for (const entry of this.profiles.values()) {
      if (entry.runtime === runtime) entry.version += 1;
    }
    this.logger.warn('agent event stream unhealthy', {
      endpointId,
      error: error.message,
      breaker: runtime.breaker.state,
    });
  }

  getClient(profileOrInstanceId: string): AgentClient | undefined {
    return this.profiles.get(profileOrInstanceId)?.runtime.client
      ?? this.findRuntime(profileOrInstanceId)?.client;
  }

  getClientForProfile(profileId: string): AgentClient | undefined {
    return this.profiles.get(profileId)?.runtime.client;
  }

  getProfile(profileId: string): AgentProfileConfig | undefined {
    return this.configs.get(profileId);
  }

  getRuntime(instanceId: string): InstanceRuntime | undefined {
    return this.findRuntime(instanceId);
  }

  private findRuntime(id: string): InstanceRuntime | undefined {
    const direct = this.runtimes.get(id);
    if (direct) return direct;
    for (const runtime of this.runtimes.values()) {
      if (runtime.instanceId === id || runtime.instanceIds.has(id)) return runtime;
    }
    return undefined;
  }

  hasProfile(profileId: string): boolean {
    return this.profiles.has(profileId);
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    for (const runtime of this.runtimes.values()) {
      runtime.client.startEvents();
    }
    this.healthTimer = setInterval(() => {
      void this.healthCheckOnce();
    }, this.healthIntervalMs);
    this.healthTimer.unref?.();
    void this.healthCheckOnce();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
    for (const runtime of this.runtimes.values()) {
      runtime.client.stopEvents();
    }
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    return this.events.subscribe((upstream) => listener(upstream.event));
  }

  bindSession(sessionId: string, profileId: string): void {
    this.sticky.set(sessionId, profileId);
  }

  unbindSession(sessionId: string): void {
    this.sticky.delete(sessionId);
  }

  getStickyProfile(sessionId: string): string | undefined {
    return this.sticky.get(sessionId);
  }

  choose(options: AcquireOptions = {}): ProfileEntry | undefined {
    const candidates = [...this.profiles.values()].filter(
      (entry) =>
        entry.config.enabled &&
        (options.includeInternal === true || !entry.config.internal) &&
        entry.runtime.healthy &&
        entry.runtime.streamHealthy &&
        entry.runtime.breaker.allow(),
    );
    const requested = options.profileId ?? options.instanceId;
    if (requested) {
      return candidates.find((entry) => entry.config.id === requested || entry.config.instanceId === requested);
    }
    if (options.sessionId) {
      const stickyId = this.sticky.get(options.sessionId);
      if (stickyId) {
        const sticky = candidates.find((entry) => entry.config.id === stickyId);
        if (sticky) {
          return sticky;
        }
        this.sticky.delete(options.sessionId);
      }
    }
    let pool = candidates;
    if (options.tags && options.tags.length > 0) {
      pool = pool.filter((entry) => options.tags!.every((tag) => entry.config.tags.includes(tag)));
    }
    if (pool.length === 0) {
      return undefined;
    }
    return pool.sort((a, b) => {
      const load =
        a.semaphore.activeCount + this.queuedFor(a) - (b.semaphore.activeCount + this.queuedFor(b));
      if (load !== 0) {
        return load;
      }
      return a.config.id.localeCompare(b.config.id);
    })[0];
  }

  async acquire(options: AcquireOptions = {}): Promise<Lease> {
    const entry = this.choose(options);
    if (!entry) {
      throw new NoAgentAvailableError(
        options.tags?.length ? `no agent matches tags [${options.tags.join(',')}]` : 'no healthy agent profile',
      );
    }
    if (this.waiters.length >= this.maxQueueSize) {
      throw new Error('AGENT_QUEUE_FULL: agent pool wait queue is full');
    }
    const timeout = options.timeoutMs ?? this.acquireTimeoutMs;
    return new Promise<Lease>((resolve, reject) => {
      const waiter: PoolWaiter = {
        entry,
        options,
        timeout,
        resolve,
        reject,
      };
      if (options.signal?.aborted) {
        reject(new Error('agent acquire aborted'));
        return;
      }
      waiter.timer = setTimeout(() => {
        this.removeWaiter(waiter);
        reject(new Error('agent acquire timeout'));
      }, timeout);
      waiter.timer.unref?.();
      if (options.signal) {
        waiter.onAbort = () => {
          this.removeWaiter(waiter);
          reject(new Error('agent acquire aborted'));
        };
        options.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
      this.pump();
    });
  }

  private isBusy(entry: ProfileEntry): boolean {
    return entry.semaphore.activeCount > 0 || this.queuedFor(entry) > 0;
  }

  private queuedFor(entry: ProfileEntry): number {
    return this.waiters.reduce((count, waiter) => count + (waiter.entry === entry ? 1 : 0), 0);
  }

  private eligible(entry: ProfileEntry): boolean {
    return (
      this.profiles.get(entry.config.id) === entry &&
      entry.config.enabled &&
      entry.runtime.healthy &&
      entry.runtime.breaker.allow()
    );
  }

  private removeWaiter(waiter: PoolWaiter): boolean {
    const index = this.waiters.indexOf(waiter);
    if (index < 0) {
      return false;
    }
    this.waiters.splice(index, 1);
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = undefined;
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    return true;
  }

  private pump(): void {
    while (true) {
      let dispatched = false;
      for (let index = 0; index < this.waiters.length; index += 1) {
        const waiter = this.waiters[index];
        if (!this.eligible(waiter.entry)) {
          continue;
        }
        if (waiter.entry.runtime.endpointMax !== undefined
          && waiter.entry.runtime.endpointActive >= waiter.entry.runtime.endpointMax) {
          continue;
        }
        if (this.global.activeCount >= this.global.max) {
          return;
        }
        const releaseProfile = waiter.entry.semaphore.tryAcquire();
        if (!releaseProfile) {
          continue;
        }
        const releaseGlobal = this.global.tryAcquire();
        if (!releaseGlobal) {
          releaseProfile();
          return;
        }
        waiter.entry.runtime.endpointActive += 1;
        this.removeWaiter(waiter);
        if (waiter.options.sessionId) {
          this.sticky.set(waiter.options.sessionId, waiter.entry.config.id);
        }
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          waiter.entry.runtime.endpointActive = Math.max(0, waiter.entry.runtime.endpointActive - 1);
          releaseProfile();
          releaseGlobal();
          this.pump();
        };
        waiter.resolve({
          leaseId: randomUUID(),
          profileId: waiter.entry.config.id,
          instanceId: waiter.entry.config.instanceId,
          endpointId: waiter.entry.runtime.endpointId,
          model: waiter.entry.config.model,
          agent: waiter.entry.config.agent,
          workdir: waiter.entry.config.workdir,
          client: waiter.entry.runtime.client,
          release,
        });
        dispatched = true;
        break;
      }
      if (!dispatched) {
        return;
      }
    }
  }

  localCapabilities(): CapabilityEntry[] {
    return [...this.profiles.values()]
      .filter((entry) => !entry.config.internal)
      .map((entry) => ({
      agentId: entry.config.id,
      instanceId: entry.config.instanceId,
      endpointId: entry.runtime.endpointId,
      nodeId: this.options.nodeId,
      tags: entry.config.tags,
      model: entry.config.model,
      maxConcurrency: entry.config.maxConcurrency,
      status: entry.runtime.healthy && entry.runtime.streamHealthy
        ? entry.runtime.breaker.state === 'closed'
          ? 'healthy'
          : 'degraded'
        : 'down',
        source: 'local',
        version: entry.version,
      }));
  }

  status(): PoolStatus[] {
    return [...this.profiles.values()].map((entry) => ({
      id: entry.config.id,
      instanceId: entry.config.instanceId,
      endpointId: entry.runtime.endpointId,
      tags: entry.config.tags,
      internal: entry.config.internal ?? false,
      model: entry.config.model,
      healthy: entry.runtime.healthy,
      streamHealthy: entry.runtime.streamHealthy,
      active: entry.semaphore.activeCount,
      queued: this.queuedFor(entry),
      breaker: entry.runtime.breaker.state,
      maxConcurrency: entry.config.maxConcurrency,
    }));
  }

  endpointStatus(): EndpointStatus[] {
    return [...this.runtimes.values()].map((runtime) => {
      const profiles = [...this.profiles.values()].filter((entry) => entry.runtime === runtime);
      return {
        endpointId: runtime.endpointId,
        provider: runtime.provider,
        baseUrl: runtime.baseUrl,
        instanceIds: [...runtime.instanceIds],
        profiles: profiles.map((entry) => entry.config.id),
        healthy: runtime.healthy,
        streamHealthy: runtime.streamHealthy,
        breaker: runtime.breaker.state,
        active: profiles.reduce((sum, entry) => sum + entry.semaphore.activeCount, 0),
        queued: profiles.reduce((sum, entry) => sum + this.queuedFor(entry), 0),
        maxConcurrency: runtime.endpointMax,
      };
    });
  }

  eventStats() {
    return this.events.stats();
  }

  async healthCheckOnce(): Promise<void> {
    await Promise.all([...this.runtimes.values()].map((runtime) => this.checkRuntime(runtime)));
  }

  private async checkRuntime(runtime: InstanceRuntime): Promise<void> {
    let ok = false;
    try {
      ok = await withTimeout(runtime.client.health(), this.healthTimeoutMs);
    } catch {
      ok = false;
    }
    const wasHealthy = runtime.healthy;
    if (ok) {
      runtime.breaker.success();
      runtime.healthy = true;
    } else {
      runtime.breaker.failure();
      runtime.healthy = runtime.breaker.allow();
    }
    if (wasHealthy !== runtime.healthy) {
      for (const profile of this.profiles.values()) {
        if (profile.runtime === runtime) {
          profile.version += 1;
        }
      }
      this.logger.warn('agent endpoint health changed', {
        endpointId: runtime.endpointId,
        instanceId: runtime.instanceId,
        healthy: runtime.healthy,
        breaker: runtime.breaker.state,
      });
    }
  }

  recordFailure(profileOrInstanceId: string): void {
    const runtime = this.profiles.get(profileOrInstanceId)?.runtime ?? this.findRuntime(profileOrInstanceId);
    if (!runtime) {
      return;
    }
    runtime.breaker.failure();
    if (runtime.breaker.state === 'open') {
      runtime.healthy = false;
      for (const profile of this.profiles.values()) {
        if (profile.runtime === runtime) {
          profile.version += 1;
        }
      }
    }
  }

  recordSuccess(profileOrInstanceId: string): void {
    const runtime = this.profiles.get(profileOrInstanceId)?.runtime ?? this.findRuntime(profileOrInstanceId);
    if (!runtime) {
      return;
    }
    runtime.breaker.success();
    runtime.healthy = true;
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export { createLogger };

interface EndpointIdentity {
  endpointId: string;
  streamKey: string;
  credentialRef: string;
}

function endpointIdentity(profile: AgentProfileConfig): EndpointIdentity {
  const provider = profile.provider ?? 'opencode';
  const baseUrl = normalizeBaseUrl(profile.baseUrl);
  const credentialRef = sha256Hex(`${profile.token ?? ''}|${profile.password ?? ''}`);
  const version = normalizeVersion(profile.version);
  const providerOptions = stableJson(profile.providerOptions ?? {});
  const explicit = profile.endpointId?.trim();
  const derived = `ep_${sha256Hex(`${provider}|${baseUrl}|${credentialRef}|${version}|${providerOptions}`).slice(0, 16)}`;
  return {
    endpointId: explicit || derived,
    streamKey: `${provider}|${baseUrl}`,
    credentialRef,
  };
}

function runtimeMatchesProfile(
  runtime: InstanceRuntime,
  profile: AgentProfileConfig,
  identity: EndpointIdentity,
): boolean {
  return runtime.endpointId === identity.endpointId &&
    runtime.streamKey === identity.streamKey &&
    runtime.provider === (profile.provider ?? 'opencode') &&
    runtime.providerOptions === stableJson(profile.providerOptions ?? {}) &&
    normalizeBaseUrl(runtime.baseUrl) === normalizeBaseUrl(profile.baseUrl) &&
    runtime.token === profile.token &&
    runtime.password === profile.password &&
    normalizeVersion(runtime.version) === normalizeVersion(profile.version);
}

function normalizeBaseUrl(value: string): string {
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host}${path}`;
  } catch {
    return value.replace(/\/+$/, '');
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function cloneProfile(profile: AgentProfileConfig): AgentProfileConfig {
  return { ...profile, tags: [...profile.tags] };
}

function normalizeVersion(version: AgentProfileConfig['version']): AgentProfileConfig['version'] {
  return version ?? 'auto';
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}
