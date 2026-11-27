import { randomUUID } from 'node:crypto';
import type { AgentInstanceConfig } from '../config/config';
import { createLogger, silentLogger, type Logger } from '../logger';
import type { CapabilityEntry } from '../protocol/types';
import { CircuitBreaker } from './circuitBreaker';
import { OpencodeClient, type OpencodeEvent } from './opencodeClient';
import { Semaphore } from './semaphore';

export interface AgentClient {
  health(): Promise<boolean>;
  createSession(input?: { title?: string; directory?: string }): Promise<{ id: string }>;
  prompt(sessionId: string, text: string, input?: { agent?: string; model?: string }): Promise<unknown>;
  abort(sessionId: string): Promise<void>;
  replyPermission(sessionId: string, permissionId: string, response: 'once' | 'always' | 'reject'): Promise<void>;
  answerQuestion(sessionId: string, questionId: string, text: string): Promise<void>;
  onEvent(listener: (event: OpencodeEvent) => void): () => void;
  startEvents(): void;
  stopEvents(): void;
}

export class NoAgentAvailableError extends Error {
  constructor(message = 'no agent available') {
    super(message);
    this.name = 'NoAgentAvailableError';
  }
}

interface PoolEntry {
  config: AgentInstanceConfig;
  client: AgentClient;
  breaker: CircuitBreaker;
  semaphore: Semaphore;
  healthy: boolean;
  version: number;
}

export interface Lease {
  leaseId: string;
  instanceId: string;
  client: AgentClient;
  release: () => void;
}

export interface AcquireOptions {
  tags?: string[];
  instanceId?: string;
  sessionId?: string;
  timeoutMs?: number;
}

export interface PoolStatus {
  id: string;
  tags: string[];
  model?: string;
  healthy: boolean;
  active: number;
  queued: number;
  breaker: string;
  maxConcurrency: number;
}

export interface AgentPoolOptions {
  instances: AgentInstanceConfig[];
  globalConcurrency?: number;
  logger?: Logger;
  clientFactory?: (config: AgentInstanceConfig, logger: Logger) => AgentClient;
  healthIntervalMs?: number;
  healthTimeoutMs?: number;
  acquireTimeoutMs?: number;
}

export class AgentPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly global: Semaphore;
  private readonly logger: Logger;
  private readonly sticky = new Map<string, string>();
  private readonly healthIntervalMs: number;
  private readonly healthTimeoutMs: number;
  private readonly acquireTimeoutMs: number;
  private healthTimer?: NodeJS.Timeout;
  private started = false;

  constructor(private readonly options: AgentPoolOptions) {
    this.logger = (options.logger ?? silentLogger).child({ component: 'pool' });
    this.global = new Semaphore(options.globalConcurrency ?? 4);
    this.healthIntervalMs = options.healthIntervalMs ?? 15000;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 5000;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? 60000;
    for (const config of options.instances) {
      if (!config.enabled) {
        continue;
      }
      const client =
        options.clientFactory?.(config, this.logger) ??
        new OpencodeClient({ baseUrl: config.baseUrl, token: config.token, logger: this.logger });
      this.entries.set(config.id, {
        config,
        client,
        breaker: new CircuitBreaker(),
        semaphore: new Semaphore(config.maxConcurrency),
        healthy: true,
        version: 1,
      });
    }
  }

  get instanceIds(): string[] {
    return [...this.entries.keys()];
  }

  getClient(instanceId: string): AgentClient | undefined {
    return this.entries.get(instanceId)?.client;
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    for (const entry of this.entries.values()) {
      entry.client.startEvents();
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
    for (const entry of this.entries.values()) {
      entry.client.stopEvents();
    }
  }

  onEvent(listener: (event: OpencodeEvent) => void): () => void {
    const disposers = [...this.entries.values()].map((entry) => entry.client.onEvent(listener));
    return () => disposers.forEach((dispose) => dispose());
  }

  bindSession(sessionId: string, instanceId: string): void {
    this.sticky.set(sessionId, instanceId);
  }

  choose(options: AcquireOptions = {}): PoolEntry | undefined {
    const candidates = [...this.entries.values()].filter((entry) => entry.healthy && entry.breaker.allow());
    if (options.instanceId) {
      const exact = candidates.find((entry) => entry.config.id === options.instanceId);
      return exact;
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
      const load = a.semaphore.activeCount + a.semaphore.queuedCount - (b.semaphore.activeCount + b.semaphore.queuedCount);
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
        options.tags?.length ? `no agent matches tags [${options.tags.join(',')}]` : 'no healthy agent instance',
      );
    }
    const timeout = options.timeoutMs ?? this.acquireTimeoutMs;
    const releaseGlobal = await this.global.acquire(timeout);
    let releaseInstance: () => void;
    try {
      releaseInstance = await entry.semaphore.acquire(timeout);
    } catch (error) {
      releaseGlobal();
      throw error;
    }
    if (options.sessionId) {
      this.sticky.set(options.sessionId, entry.config.id);
    }
    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      releaseInstance();
      releaseGlobal();
    };
    return { leaseId: randomUUID(), instanceId: entry.config.id, client: entry.client, release };
  }

  localCapabilities(): CapabilityEntry[] {
    return [...this.entries.values()].map((entry) => ({
      agentId: entry.config.id,
      instanceId: entry.config.id,
      tags: entry.config.tags,
      model: entry.config.model,
      maxConcurrency: entry.config.maxConcurrency,
      status: entry.healthy ? (entry.breaker.state === 'closed' ? 'healthy' : 'degraded') : 'down',
      source: 'local',
      version: entry.version,
    }));
  }

  status(): PoolStatus[] {
    return [...this.entries.values()].map((entry) => ({
      id: entry.config.id,
      tags: entry.config.tags,
      model: entry.config.model,
      healthy: entry.healthy,
      active: entry.semaphore.activeCount,
      queued: entry.semaphore.queuedCount,
      breaker: entry.breaker.state,
      maxConcurrency: entry.config.maxConcurrency,
    }));
  }

  async healthCheckOnce(): Promise<void> {
    await Promise.all(
      [...this.entries.values()].map(async (entry) => {
        let ok = false;
        try {
          ok = await withTimeout(entry.client.health(), this.healthTimeoutMs);
        } catch {
          ok = false;
        }
        const wasHealthy = entry.healthy;
        if (ok) {
          entry.breaker.success();
          entry.healthy = true;
        } else {
          entry.breaker.failure();
          entry.healthy = entry.breaker.allow();
        }
        if (wasHealthy !== entry.healthy) {
          entry.version += 1;
          this.logger.warn('agent health changed', { instanceId: entry.config.id, healthy: entry.healthy, breaker: entry.breaker.state });
        }
      }),
    );
  }

  recordFailure(instanceId: string): void {
    const entry = this.entries.get(instanceId);
    if (entry) {
      entry.breaker.failure();
      if (entry.breaker.state === 'open') {
        entry.healthy = false;
      }
    }
  }

  recordSuccess(instanceId: string): void {
    const entry = this.entries.get(instanceId);
    if (entry) {
      entry.breaker.success();
      entry.healthy = true;
    }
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
