import { describe, expect, it, vi } from 'vitest';
import { AgentPool, type AgentClient } from '../src/pool/pool';
import type { AgentInstanceConfig } from '../src/config/config';
import type { OpencodeEvent } from '../src/pool/opencodeClient';
import { silentLogger } from '../src/logger';

class FakeClient implements AgentClient {
  healthOk = true;
  events = new Set<(event: OpencodeEvent) => void>();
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
  onEvent(listener: (event: OpencodeEvent) => void) {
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
