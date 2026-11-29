import { randomUUID } from 'node:crypto';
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
}

export class AgentPool {
  private readonly profiles = new Map<string, ProfileEntry>();
  private readonly configs = new Map<string, AgentProfileConfig>();
  private readonly runtimes = new Map<string, InstanceRuntime>();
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
    const profiles = options.profiles ?? deriveProfiles(options.instances ?? []);
    for (const profile of profiles) {
      this.configs.set(profile.id, cloneProfile(profile));
      if (profile.enabled) {
        this.ensureEntry(profile);
      }
    }
  }

  private ensureEntry(profile: AgentProfileConfig): ProfileEntry {
    let runtime = this.runtimes.get(profile.instanceId);
    let previousRuntime: InstanceRuntime | undefined;
    if (
      runtime &&
      (runtime.provider !== (profile.provider ?? 'opencode') ||
        runtime.providerOptions !== stableJson(profile.providerOptions ?? {}) ||
        runtime.baseUrl !== profile.baseUrl ||
        runtime.token !== profile.token ||
        runtime.password !== profile.password ||
        normalizeVersion(runtime.version) !== normalizeVersion(profile.version))
    ) {
      const siblings = [...this.profiles.values()].filter((entry) => entry.runtime === runtime);
      if (siblings.length > 0) {
        throw new Error(`instance ${profile.instanceId} is already configured with different provider/baseUrl/token/password/version`);
      }
      previousRuntime = runtime;
      runtime = undefined;
    }
    if (!runtime) {
      let client: AgentClient;
      if (this.options.clientFactory) {
        client = this.options.clientFactory(profile, this.logger);
      } else {
        client = this.backendRegistry.create(profile, {
          logger: this.logger,
          onStreamOpen: () => this.recordStreamOpen(profile.id),
          onStreamFailure: (error) => this.recordStreamFailure(profile.id, error),
          onReconnect: () => this.notifyReconnect(profile.id, client),
        });
      }
      runtime = {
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
      };
      this.runtimes.set(profile.instanceId, runtime);
      previousRuntime?.client.stopEvents();
      if (this.started) {
        runtime.client.startEvents();
        void this.checkRuntime(runtime);
      }
    }
    const entry: ProfileEntry = {
      config: cloneProfile(profile),
      runtime,
      semaphore: new Semaphore(profile.maxConcurrency),
      version: 1,
    };
    this.profiles.set(profile.id, entry);
    return entry;
  }

  private cleanupRuntime(instanceId: string): void {
    const stillUsed = [...this.profiles.values()].some((entry) => entry.runtime.instanceId === instanceId);
    if (stillUsed) return;
    const runtime = this.runtimes.get(instanceId);
    if (runtime) {
      runtime.client.stopEvents();
      this.runtimes.delete(instanceId);
    }
  }

  listProfiles(): ProfileConfigView[] {
    return [...this.configs.values()].map((profile) => {
      const entry = this.profiles.get(profile.id);
      return {
        ...cloneProfile(profile),
        token: undefined,
        password: undefined,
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
      const previousInstanceId = existing?.config.instanceId;
      this.profiles.delete(profile.id);
      this.configs.set(profile.id, next);
      this.cleanupRuntime(next.instanceId);
      if (previousInstanceId && previousInstanceId !== next.instanceId) {
        this.cleanupRuntime(previousInstanceId);
      }
      return;
    }
    if (
      existing &&
      (existing.semaphore.activeCount > 0 || existing.semaphore.queuedCount > 0) &&
      (existing.config.instanceId !== next.instanceId ||
        (existing.config.provider ?? 'opencode') !== (next.provider ?? 'opencode') ||
        stableJson(existing.config.providerOptions ?? {}) !== stableJson(next.providerOptions ?? {}) ||
        existing.config.baseUrl !== next.baseUrl ||
        existing.config.token !== next.token ||
        existing.config.password !== next.password ||
        normalizeVersion(existing.config.version) !== normalizeVersion(next.version) ||
        existing.config.maxConcurrency !== next.maxConcurrency)
    ) {
      throw new Error(`profile ${profile.id} is busy; stop its sessions before changing instance/baseUrl/token/concurrency`);
    }
    const runtimeChanged =
      !existing ||
      existing.config.instanceId !== next.instanceId ||
      (existing.config.provider ?? 'opencode') !== (next.provider ?? 'opencode') ||
      stableJson(existing.config.providerOptions ?? {}) !== stableJson(next.providerOptions ?? {}) ||
      existing.config.baseUrl !== next.baseUrl ||
      existing.config.token !== next.token ||
      existing.config.password !== next.password ||
      normalizeVersion(existing.config.version) !== normalizeVersion(next.version) ||
      existing.config.maxConcurrency !== next.maxConcurrency;
    if (existing && !runtimeChanged) {
      this.configs.set(profile.id, next);
      existing.config = next;
      existing.version += 1;
      return;
    }
    this.configs.set(profile.id, next);
    this.profiles.delete(profile.id);
    try {
      this.ensureEntry(next);
    } catch (error) {
      if (existing) {
        this.profiles.set(profile.id, existing);
      }
      if (current) {
        this.configs.set(profile.id, current);
      } else {
        this.configs.delete(profile.id);
      }
      throw error;
    }
    this.cleanupRuntime(existing?.config.instanceId ?? '');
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
    this.profiles.delete(profileId);
    this.configs.delete(profileId);
    for (const [sessionId, sticky] of [...this.sticky.entries()]) {
      if (sticky === profileId) this.sticky.delete(sessionId);
    }
    this.cleanupRuntime(config.instanceId);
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

  private notifyReconnect(profileId: string, client: AgentClient): void {
    for (const listener of this.reconnectListeners) {
      try {
        listener(profileId, client);
      } catch (error) {
        this.logger.warn('reconnect listener failed', { profileId, error: (error as Error).message });
      }
    }
  }

  private recordStreamOpen(profileId: string): void {
    const entry = this.profiles.get(profileId);
    if (!entry) return;
    entry.runtime.streamHealthy = true;
    entry.runtime.breaker.success();
  }

  private recordStreamFailure(profileId: string, error: Error): void {
    const entry = this.profiles.get(profileId);
    if (!entry) return;
    entry.runtime.streamHealthy = false;
    entry.runtime.breaker.failure();
    entry.runtime.healthy = entry.runtime.breaker.allow();
    entry.version += 1;
    this.logger.warn('agent event stream unhealthy', {
      profileId,
      error: error.message,
      breaker: entry.runtime.breaker.state,
    });
  }

  getClient(profileOrInstanceId: string): AgentClient | undefined {
    return this.profiles.get(profileOrInstanceId)?.runtime.client ?? this.runtimes.get(profileOrInstanceId)?.client;
  }

  getClientForProfile(profileId: string): AgentClient | undefined {
    return this.profiles.get(profileId)?.runtime.client;
  }

  getProfile(profileId: string): AgentProfileConfig | undefined {
    return this.configs.get(profileId);
  }

  getRuntime(instanceId: string): InstanceRuntime | undefined {
    return this.runtimes.get(instanceId);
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
    const seen = new Set<InstanceRuntime>();
    const disposers: (() => void)[] = [];
    for (const runtime of this.runtimes.values()) {
      if (seen.has(runtime)) {
        continue;
      }
      seen.add(runtime);
      disposers.push(runtime.client.onEvent(listener));
    }
    return () => disposers.forEach((dispose) => dispose());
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
        this.removeWaiter(waiter);
        if (waiter.options.sessionId) {
          this.sticky.set(waiter.options.sessionId, waiter.entry.config.id);
        }
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          releaseProfile();
          releaseGlobal();
          this.pump();
        };
        waiter.resolve({
          leaseId: randomUUID(),
          profileId: waiter.entry.config.id,
          instanceId: waiter.entry.config.instanceId,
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
      this.logger.warn('agent instance health changed', {
        instanceId: runtime.instanceId,
        healthy: runtime.healthy,
        breaker: runtime.breaker.state,
      });
    }
  }

  recordFailure(profileOrInstanceId: string): void {
    const runtime = this.profiles.get(profileOrInstanceId)?.runtime ?? this.runtimes.get(profileOrInstanceId);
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
    const runtime = this.profiles.get(profileOrInstanceId)?.runtime ?? this.runtimes.get(profileOrInstanceId);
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
