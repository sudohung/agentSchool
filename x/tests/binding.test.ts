import { afterAll, describe, expect, it } from 'vitest';
import { startFakeOpencode, type FakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor, type TestNode } from './helpers/testNode';
import { generateIdentity } from '../src/connection/crypto';
import { DEFAULT_BINDINGS } from '../src/config/config';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
});

const bindings = { ...DEFAULT_BINDINGS, enabled: true, multi: true };

async function waitForEventStream(fake: FakeOpencode): Promise<void> {
  await waitFor(() => fake.eventClientCount() > 0, 5000, 'opencode event stream');
}

describe('binding lifecycle (local)', () => {
  it('parks the previous target and reuses its opencode session when switching back', async () => {
    const fake = await startFakeOpencode({ chunks: ['ok'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-binding-local',
      agents: [
        { id: 'oc-1', baseUrl: fake.url, tags: ['one'], maxConcurrency: 1 },
        { id: 'oc-2', baseUrl: fake.url, tags: ['two'], maxConcurrency: 1 },
      ],
      bindings,
    });
    cleanups.push(() => node.close());
    await waitForEventStream(fake);

    const session = node.sessions.createSession({ title: 'bindings' });
    await node.sessions.sendMessage(session.id, 'first', { target: 'local:oc-1' });
    await node.sessions.waitForCompletion(session.id, 10000);
    await node.sessions.sendMessage(session.id, 'second', { target: 'local:oc-2' });
    await node.sessions.waitForCompletion(session.id, 10000);

    const afterSwitch = node.store.bindings.listBySession(session.id);
    expect(afterSwitch).toHaveLength(2);
    expect(afterSwitch.find((binding) => binding.executor.agentId === 'oc-1')?.state).toBe('parked');

    await node.sessions.sendMessage(session.id, 'third', { target: 'local:oc-1' });
    await node.sessions.waitForCompletion(session.id, 10000);

    expect(fake.prompts).toHaveLength(3);
    expect(fake.prompts[2].sessionId).toBe(fake.prompts[0].sessionId);
    expect(fake.prompts[2].text).toBe('third');
    const bindingsAfter = node.store.bindings.listBySession(session.id);
    expect(bindingsAfter.find((binding) => binding.executor.agentId === 'oc-1')?.state).toBe('idle');
    const parked = bindingsAfter.find((binding) => binding.executor.agentId === 'oc-2');
    expect(parked?.state).toBe('parked');

    await node.sessions.activateBinding(parked!.id);
    expect(node.sessions.getSession(session.id)?.target).toBe('local:oc-2');
    await node.sessions.releaseBinding(parked!.id);
    expect(node.store.bindings.get(parked!.id)?.state).toBe('closed');
  }, 20000);
});

describe('binding observability', () => {
  it('exposes bindings API and metrics', async () => {
    const fake = await startFakeOpencode({ chunks: ['ok'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-binding-metrics',
      authToken: 'test-token',
      agents: [
        { id: 'oc-1', baseUrl: fake.url, tags: ['one'], maxConcurrency: 1 },
        { id: 'oc-2', baseUrl: fake.url, tags: ['two'], maxConcurrency: 1 },
      ],
      bindings,
    });
    cleanups.push(() => node.close());
    await waitForEventStream(fake);

    const session = node.sessions.createSession({ title: 'metrics' });
    await node.sessions.sendMessage(session.id, 'first', { target: 'local:oc-1' });
    await node.sessions.waitForCompletion(session.id, 10000);
    await node.sessions.sendMessage(session.id, 'second', { target: 'local:oc-2' });
    await node.sessions.waitForCompletion(session.id, 10000);

    const headers = { authorization: 'Bearer test-token' };
    const bindingsResponse = await fetch(
      `http://127.0.0.1:${node.port}/api/sessions/${encodeURIComponent(session.id)}/bindings`,
      { headers },
    );
    expect(bindingsResponse.status).toBe(200);
    const bindingsBody = (await bindingsResponse.json()) as { bindings: { id: string; state: string }[]; activeBindingId?: string };
    expect(bindingsBody.bindings).toHaveLength(2);
    expect(bindingsBody.activeBindingId).toBeTruthy();

    const missing = await fetch(
      `http://127.0.0.1:${node.port}/api/sessions/does-not-exist/bindings`,
      { headers },
    );
    expect(missing.status).toBe(404);

    const metricsResponse = await fetch(`http://127.0.0.1:${node.adminPort}/api/metrics`, { headers });
    expect(metricsResponse.status).toBe(200);
    const metrics = (await metricsResponse.json()) as {
      bindings: {
        summary: { total: number; active: number; parked: number; byState: Record<string, number> };
        counters: { acquired: number; resumed: number };
      };
    };
    expect(metrics.bindings.summary.total).toBe(2);
    expect((metrics.bindings.summary.byState.idle ?? 0) + (metrics.bindings.summary.byState.parked ?? 0)).toBe(2);
    expect(metrics.bindings.counters.acquired).toBeGreaterThanOrEqual(2);

    const resourcesResponse = await fetch(`http://127.0.0.1:${node.adminPort}/api/admin/resources`, { headers });
    expect(resourcesResponse.status).toBe(200);
    const resources = (await resourcesResponse.json()) as { bindings?: { summary?: { total?: number }; enabled?: boolean } };
    expect(resources.bindings?.summary?.total).toBe(2);
    expect(resources.bindings?.enabled).toBe(true);

    const prometheus = await fetch(`http://127.0.0.1:${node.adminPort}/metrics`, { headers });
    expect(prometheus.status).toBe(200);
    const prometheusText = await prometheus.text();
    expect(prometheusText).toContain('x_bindings_total 2');
    expect(prometheusText).toContain('x_binding_acquired_total');
    expect(prometheusText).toContain('x_binding_transitions_total');
  }, 20000);
});

describe('binding interactions (peer)', () => {
  it('routes a remote permission reply through the binding', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['b'], emitPermission: true, autoIdle: false });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);

    const nodeB = await createTestNode({
      nodeId: 'x-bind-perm-b',
      identity: identityB,
      agents: [{ id: 'role-p', baseUrl: fakeB.url, tags: ['role-p'], maxConcurrency: 1 }],
      peers: [{ id: 'x-bind-perm-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
      bindings,
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-bind-perm-a',
      identity: identityA,
      agents: [{ id: 'oc-a', baseUrl: fakeA.url, tags: ['local-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-bind-perm-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
      bindings,
    });
    cleanups.push(() => nodeA.close());

    await waitFor(
      () => nodeA.registry.snapshot().some((entry) => entry.peerId === 'x-bind-perm-b' && entry.tags.includes('role-p')),
      8000,
      'remote role capability',
    );
    await waitForEventStream(fakeB);

    const session = nodeA.sessions.createSession({ title: 'binding permission' });
    const permission = new Promise<{ permissionId: string; bindingId?: string }>((resolve) => {
      nodeA.sessions.subscribe((event) => {
        if (event.type === 'permission' && event.sessionId === session.id) {
          resolve(event.data as { permissionId: string; bindingId?: string });
        }
      });
    });
    await nodeA.sessions.sendMessage(session.id, 'need permission', { target: 'peer:x-bind-perm-b/role-p' });
    const payload = await permission;
    expect(payload.permissionId).toBe('perm-1');
    const pending = nodeA.sessions.getPendingInteractions(session.id);
    expect(pending[0]?.bindingId).toBeTruthy();
    await nodeA.sessions.respondInteraction(session.id, pending[0].id, {
      kind: 'permission',
      response: 'once',
    });
    await waitFor(() => fakeB.permissions.length > 0, 5000, 'permission reply');
    expect(fakeB.permissions.at(-1)).toMatchObject({ permissionId: 'perm-1', response: 'once' });
    await nodeA.sessions.abortTurn(session.id);
  }, 30000);

  it('cancels a peer turn through the binding id', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['b'], autoIdle: false });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);

    const nodeB = await createTestNode({
      nodeId: 'x-bind-cancel-b',
      identity: identityB,
      agents: [{ id: 'role-c', baseUrl: fakeB.url, tags: ['role-c'], maxConcurrency: 1 }],
      peers: [{ id: 'x-bind-cancel-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
      bindings,
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-bind-cancel-a',
      identity: identityA,
      agents: [{ id: 'oc-a', baseUrl: fakeA.url, tags: ['local-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-bind-cancel-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
      bindings,
    });
    cleanups.push(() => nodeA.close());

    await waitFor(
      () => nodeA.registry.snapshot().some((entry) => entry.peerId === 'x-bind-cancel-b' && entry.tags.includes('role-c')),
      8000,
      'remote role capability',
    );
    await waitForEventStream(fakeB);

    const session = nodeA.sessions.createSession({ title: 'binding cancel' });
    await nodeA.sessions.sendMessage(session.id, 'long task', { target: 'peer:x-bind-cancel-b/role-c' });
    await fakeB.waitForPrompts(1);
    const remoteSession = fakeB.prompts[0].sessionId;
    await nodeA.sessions.abortTurn(session.id);
    await fakeB.waitForPrompts(1);
    await waitFor(() => fakeB.aborted.includes(remoteSession), 5000, 'remote abort');
  }, 30000);
});

describe('binding lifecycle (peer)', () => {
  it('opens a distinct remote session per role and reuses it when switching back', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['remote'] });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);

    const nodeB = await createTestNode({
      nodeId: 'x-bind-b',
      identity: identityB,
      agents: [
        { id: 'role-a', baseUrl: fakeB.url, tags: ['role-a'], maxConcurrency: 1 },
        { id: 'role-b', baseUrl: fakeB.url, tags: ['role-b'], maxConcurrency: 1 },
      ],
      peers: [
        {
          id: 'x-bind-a',
          url: 'ws://127.0.0.1:1/peer',
          publicKey: identityA.publicKey,
          direction: 'inbound',
          enabled: true,
        },
      ],
      bindings,
    });
    cleanups.push(() => nodeB.close());

    const nodeA = await createTestNode({
      nodeId: 'x-bind-a',
      identity: identityA,
      agents: [{ id: 'oc-a', baseUrl: fakeA.url, tags: ['local-only'], maxConcurrency: 1 }],
      peers: [
        {
          id: 'x-bind-b',
          url: `ws://127.0.0.1:${nodeB.port}/peer`,
          publicKey: identityB.publicKey,
          direction: 'outbound',
          enabled: true,
        },
      ],
      bindings,
    });
    cleanups.push(() => nodeA.close());

    await waitFor(
      () => nodeA.registry.snapshot().filter((entry) => entry.peerId === 'x-bind-b').length >= 2,
      8000,
      'remote capabilities',
    );
    await waitForEventStream(fakeB);

    const session = nodeA.sessions.createSession({ title: 'peer bindings' });
    await nodeA.sessions.sendMessage(session.id, 'first role', { target: 'peer:x-bind-b/role-a' });
    await nodeA.sessions.waitForCompletion(session.id, 10000);
    await nodeA.sessions.sendMessage(session.id, 'second role', { target: 'peer:x-bind-b/role-b' });
    await nodeA.sessions.waitForCompletion(session.id, 10000);

    expect(fakeB.prompts).toHaveLength(2);
    expect(fakeB.prompts[1].sessionId).not.toBe(fakeB.prompts[0].sessionId);
    const bindingsAfter = nodeA.store.bindings.listBySession(session.id);
    expect(bindingsAfter).toHaveLength(2);
    expect(bindingsAfter.find((binding) => binding.executor.agentId === 'role-a')?.state).toBe('parked');

    await nodeA.sessions.sendMessage(session.id, 'back to role a', { target: 'peer:x-bind-b/role-a' });
    await nodeA.sessions.waitForCompletion(session.id, 10000);

    expect(fakeB.prompts).toHaveLength(3);
    expect(fakeB.prompts[2].sessionId).toBe(fakeB.prompts[0].sessionId);
    expect(fakeB.prompts[2].text).toBe('back to role a');
    expect(nodeA.store.bindings.listBySession(session.id).find((b) => b.executor.agentId === 'role-a')?.state).toBe('idle');
  }, 30000);
});
