import { describe, expect, it, vi } from 'vitest';
import { AgentPool, type AgentClient } from '../src/pool/pool';
import type { AgentInstanceConfig } from '../src/config/config';
import type { AgentEvent } from '../src/agent/types';
import { TEST_AGENT_CAPABILITIES } from './helpers/agentCapabilities';
import { silentLogger } from '../src/logger';

class FakeClient implements AgentClient {
  readonly provider = 'fake';
  readonly capabilities = TEST_AGENT_CAPABILITIES;
  healthOk = true;
  events = new Set<(event: AgentEvent) => void>();
  prompts: string[] = [];
  async health() {
    return this.healthOk;
  }
  async createSession() {
    return { id: 'oc' };
  }
  async prompt(_sessionId: string, text: string) {
    this.prompts.push(text);
    return {};
  }
  async abort() {}
  async replyPermission() {}
  async answerQuestion() {}
  onEvent(listener: (event: AgentEvent) => void) {
    this.events.add(listener);
    return () => this.events.delete(listener);
  }
  startEvents() {}
  stopEvents() {}
}

const instances: AgentInstanceConfig[] = [
  { id: 'oc-1', baseUrl: 'http://a', tags: ['java', 'code'], maxConcurrency: 1, enabled: true },
  { id: 'oc-2', baseUrl: 'http://b', tags: ['frontend'], maxConcurrency: 2, enabled: true },
];

function makePool(clients: Map<string, FakeClient>) {
  return new AgentPool({
    instances,
    globalConcurrency: 4,
    logger: silentLogger,
    clientFactory: (config) => clients.get(config.id)!,
    healthIntervalMs: 60000,
  });
}

describe('agent pool', () => {
  it('selects the least loaded agent matching tags', () => {
    const clients = new Map([
      ['oc-1', new FakeClient()],
      ['oc-2', new FakeClient()],
    ]);
    const pool = makePool(clients);
    expect(pool.choose({ tags: ['frontend'] })?.config.id).toBe('oc-2');
    expect(pool.choose({ tags: ['java'] })?.config.id).toBe('oc-1');
    expect(pool.choose({ tags: ['nope'] })).toBeUndefined();
  });

  it('honours session stickiness', async () => {
    const clients = new Map([
      ['oc-1', new FakeClient()],
      ['oc-2', new FakeClient()],
    ]);
    const pool = makePool(clients);
    pool.bindSession('s1', 'oc-2');
    expect(pool.choose({ sessionId: 's1' })?.config.id).toBe('oc-2');
  });

  it('enforces per-instance concurrency', async () => {
    const clients = new Map([
      ['oc-1', new FakeClient()],
      ['oc-2', new FakeClient()],
    ]);
    const pool = makePool(clients);
    const lease1 = await pool.acquire({ instanceId: 'oc-1' });
    await expect(pool.acquire({ instanceId: 'oc-1', timeoutMs: 30 })).rejects.toThrow(/timeout/);
    lease1.release();
    const lease2 = await pool.acquire({ instanceId: 'oc-1' });
    lease2.release();
  });

  it('does not hold a global slot while waiting for a busy profile', async () => {
    const clients = new Map([
      ['oc-1', new FakeClient()],
      ['oc-2', new FakeClient()],
    ]);
    const pool = new AgentPool({
      instances,
      globalConcurrency: 2,
      logger: silentLogger,
      clientFactory: (config) => clients.get(config.id)!,
      healthIntervalMs: 60000,
    });
    const a1 = await pool.acquire({ profileId: 'oc-1' });
    const waitingA = pool.acquire({ profileId: 'oc-1', timeoutMs: 1000 });
    const b1 = await pool.acquire({ profileId: 'oc-2', timeoutMs: 1000 });
    expect(b1.profileId).toBe('oc-2');
    b1.release();
    a1.release();
    const a2 = await waitingA;
    expect(a2.profileId).toBe('oc-1');
    a2.release();
  });

  it('cancels a queued acquire through AbortSignal', async () => {
    const clients = new Map([['oc-1', new FakeClient()]]);
    const pool = new AgentPool({
      instances,
      globalConcurrency: 2,
      logger: silentLogger,
      clientFactory: (config) => clients.get(config.id)!,
      healthIntervalMs: 60000,
    });
    const lease = await pool.acquire({ profileId: 'oc-1' });
    const controller = new AbortController();
    const queued = pool.acquire({ profileId: 'oc-1', signal: controller.signal, timeoutMs: 1000 });
    controller.abort();
    await expect(queued).rejects.toThrow(/aborted/);
    lease.release();
    const after = await pool.acquire({ profileId: 'oc-1', timeoutMs: 1000 });
    expect(after.profileId).toBe('oc-1');
    after.release();
  });

  it('bounds the global wait queue', async () => {
    const clients = new Map([['oc-1', new FakeClient()]]);
    const pool = new AgentPool({
      instances,
      globalConcurrency: 2,
      maxQueueSize: 1,
      logger: silentLogger,
      clientFactory: (config) => clients.get(config.id)!,
      healthIntervalMs: 60000,
    });
    const lease = await pool.acquire({ profileId: 'oc-1' });
    const controller = new AbortController();
    const queued = pool.acquire({ profileId: 'oc-1', signal: controller.signal, timeoutMs: 1000 });
    await expect(pool.acquire({ profileId: 'oc-1', timeoutMs: 1000 })).rejects.toThrow(/AGENT_QUEUE_FULL/);
    controller.abort();
    await expect(queued).rejects.toThrow(/aborted/);
    lease.release();
  });

  it('opens the breaker on health failures', async () => {
    const client = new FakeClient();
    client.healthOk = false;
    const clients = new Map([['oc-1', client]]);
    const pool = makePool(clients);
    await pool.healthCheckOnce();
    await pool.healthCheckOnce();
    await pool.healthCheckOnce();
    expect(pool.status().find((s) => s.id === 'oc-1')?.healthy).toBe(false);
    const capabilities = pool.localCapabilities();
    expect(capabilities.find((c) => c.agentId === 'oc-1')?.status).toBe('down');
  });

  it('records failures and successes', () => {
    const clients = new Map([['oc-1', new FakeClient()]]);
    const pool = makePool(clients);
    vi.spyOn(clients.get('oc-1')!, 'health').mockResolvedValue(true);
    pool.recordFailure('oc-1');
    pool.recordFailure('oc-1');
    pool.recordFailure('oc-1');
    expect(pool.status().find((s) => s.id === 'oc-1')?.breaker).toBe('open');
    pool.recordSuccess('oc-1');
    expect(pool.status().find((s) => s.id === 'oc-1')?.breaker).toBe('closed');
  });
});

describe('multiple primary profiles', () => {
  it('allows multiple primary opencode instances', () => {
    const pool = new AgentPool({
      instances,
      globalConcurrency: 4,
      logger: silentLogger,
      clientFactory: () => new FakeClient(),
      healthIntervalMs: 60000,
    });
    expect(pool.profileIds.sort()).toEqual(['oc-1', 'oc-2']);
  });
});

describe('agent profiles', () => {
  it('represents multiple profiles on one instance', async () => {
    const shared = new FakeClient();
    const profiles = [
      { id: 'p-fast', instanceId: 'i-1', baseUrl: 'http://a', tags: ['fast'], maxConcurrency: 1, enabled: true },
      { id: 'p-smart', instanceId: 'i-1', baseUrl: 'http://a', tags: ['smart'], maxConcurrency: 2, enabled: true },
    ];
    const pool = new AgentPool({
      profiles,
      globalConcurrency: 4,
      logger: silentLogger,
      clientFactory: () => shared,
      healthIntervalMs: 60000,
    });
    expect(pool.profileIds.sort()).toEqual(['p-fast', 'p-smart']);
    expect(pool.choose({ tags: ['smart'] })?.config.id).toBe('p-smart');
    expect(pool.status().find((entry) => entry.id === 'p-fast')?.instanceId).toBe('i-1');
    const capabilities = pool.localCapabilities();
    expect(capabilities.map((entry) => entry.agentId).sort()).toEqual(['p-fast', 'p-smart']);
    const lease = await pool.acquire({ profileId: 'p-smart' });
    expect(lease.profileId).toBe('p-smart');
    expect(lease.instanceId).toBe('i-1');
    expect(lease.client).toBe(shared);
    lease.release();
  });
});

describe('provider option hot reload', () => {
  it('recreates the client when providerOptions change', () => {
    let created = 0;
    const pool = new AgentPool({
      profiles: [{ id: 'p1', instanceId: 'i-1', provider: 'custom', providerOptions: { mode: 'a' }, baseUrl: 'http://a', tags: [], maxConcurrency: 1, enabled: true }],
      globalConcurrency: 1,
      logger: silentLogger,
      clientFactory: () => {
        created += 1;
        return new FakeClient();
      },
      healthIntervalMs: 60000,
    });
    expect(created).toBe(1);
    pool.upsertProfile({ id: 'p1', instanceId: 'i-1', provider: 'custom', providerOptions: { mode: 'b' }, baseUrl: 'http://a', tags: [], maxConcurrency: 1, enabled: true });
    expect(created).toBe(2);
  });
});

describe('internal decision profile', () => {
  it('is hidden from capabilities and normal routing', async () => {
    const shared = new FakeClient();
    const pool = new AgentPool({
      profiles: [
        { id: 'oc-1', instanceId: 'i-1', baseUrl: 'http://a', tags: ['java'], maxConcurrency: 1, enabled: true },
        { id: 'x-router', instanceId: 'i-1', baseUrl: 'http://a', tags: ['internal'], maxConcurrency: 1, enabled: true, internal: true },
      ],
      globalConcurrency: 4,
      logger: silentLogger,
      clientFactory: () => shared,
      healthIntervalMs: 60000,
    });
    expect(pool.localCapabilities().map((entry) => entry.agentId)).toEqual(['oc-1']);
    expect(pool.choose({})?.config.id).toBe('oc-1');
    await expect(pool.acquire({ profileId: 'x-router', timeoutMs: 50 })).rejects.toThrow(/no healthy agent/);
    const lease = await pool.acquire({ profileId: 'x-router', includeInternal: true });
    expect(lease.profileId).toBe('x-router');
    lease.release();
    expect(pool.status().find((entry) => entry.id === 'x-router')?.internal).toBe(true);
  });
});

describe('dynamic profile management', () => {
  it('adds, updates, disables and removes opencode profiles', async () => {
    const clients = new Map<string, FakeClient>();
    const pool = new AgentPool({
      profiles: [{ id: 'oc-1', instanceId: 'i-1', baseUrl: 'http://a', tags: ['java'], maxConcurrency: 1, enabled: true }],
      globalConcurrency: 4,
      logger: silentLogger,
      clientFactory: (profile) => {
        const key = profile.instanceId;
        let client = clients.get(key);
        if (!client) {
          client = new FakeClient();
          clients.set(key, client);
        }
        return client;
      },
      healthIntervalMs: 60000,
    });

    pool.upsertProfile({
      id: 'oc-2',
      instanceId: 'i-2',
      baseUrl: 'http://b',
      tags: ['gpu'],
      model: 'gpu-model',
      maxConcurrency: 2,
      enabled: true,
    });
    expect(pool.listProfiles().map((profile) => profile.id).sort()).toEqual(['oc-1', 'oc-2']);

    pool.upsertProfile({
      id: 'oc-1',
      instanceId: 'i-1',
      baseUrl: 'http://a',
      tags: ['java', 'ml'],
      model: 'main-model',
      maxConcurrency: 2,
      enabled: true,
    });
    expect(pool.choose({ tags: ['ml'] })?.config.id).toBe('oc-1');

    pool.upsertProfile({
      id: 'oc-1',
      instanceId: 'i-1',
      baseUrl: 'http://a',
      tags: ['java', 'ml'],
      model: 'main-model',
      maxConcurrency: 2,
      enabled: false,
    });
    expect(pool.listProfiles().find((profile) => profile.id === 'oc-1')?.enabled).toBe(false);
    expect(pool.choose({ tags: ['ml'] })).toBeUndefined();

    pool.removeProfile('oc-2');
    pool.removeProfile('oc-1');
    expect(pool.listProfiles()).toEqual([]);
  });

  it('refuses to remove a profile while it is busy', async () => {
    const pool = new AgentPool({
      profiles: [{ id: 'oc-1', instanceId: 'i-1', baseUrl: 'http://a', tags: ['java'], maxConcurrency: 1, enabled: true }],
      globalConcurrency: 4,
      logger: silentLogger,
      clientFactory: () => new FakeClient(),
      healthIntervalMs: 60000,
    });
    const lease = await pool.acquire({ profileId: 'oc-1' });
    expect(() => pool.removeProfile('oc-1')).toThrow(/busy/);
    lease.release();
    pool.removeProfile('oc-1');
  });
});

describe('profile update safety', () => {
  it('keeps the pool consistent when a shared instance rejects a URL change', () => {
    const pool = new AgentPool({
      profiles: [
        { id: 'oc-1', instanceId: 'shared', baseUrl: 'http://a', tags: ['one'], maxConcurrency: 1, enabled: true },
        { id: 'oc-2', instanceId: 'shared', baseUrl: 'http://a', tags: ['two'], maxConcurrency: 1, enabled: true },
      ],
      globalConcurrency: 4,
      logger: silentLogger,
      clientFactory: () => new FakeClient(),
      healthIntervalMs: 60000,
    });
    expect(() =>
      pool.upsertProfile({
        id: 'oc-1',
        instanceId: 'shared',
        baseUrl: 'http://changed',
        tags: ['one'],
        maxConcurrency: 1,
        enabled: true,
      }),
    ).toThrow(/already configured/);
    expect(pool.getProfile('oc-1')?.baseUrl).toBe('http://a');
    expect(pool.choose({ tags: ['one'] })?.config.id).toBe('oc-1');
  });
});
