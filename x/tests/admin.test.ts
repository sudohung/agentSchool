import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor, sleep, type TestNode } from './helpers/testNode';
import { generateIdentity } from '../src/connection/crypto';
import { currentTotp } from '../src/access/totp';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
});

function apiBase(node: TestNode): string {
  return `http://127.0.0.1:${node.adminPort}`;
}

function authHeaders(token = 'admin-token'): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

describe('admin console API', () => {
  it('exposes a topology flow cursor without leaking data before authorization', async () => {
    const node = await createTestNode({ nodeId: 'x-flow', authToken: 'admin-token', agents: [] });
    cleanups.push(() => node.close());
    expect((await fetch(`${apiBase(node)}/api/admin/topology/flows`)).status).toBe(401);
    const response = await fetch(`${apiBase(node)}/api/admin/topology/flows`, { headers: authHeaders() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ events: [], latestId: 0 });
  });

  it('lists, adds, disconnects, reconnects and removes peers', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['b'] });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);

    const nodeB = await createTestNode({
      nodeId: 'x-b',
      identity: identityB,
      authToken: 'admin-token',
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['b'], maxConcurrency: 1 }],
      peers: [
        { id: 'x-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true },
      ],
    });
    cleanups.push(() => nodeB.close());

    const nodeA = await createTestNode({
      nodeId: 'x-a',
      identity: identityA,
      authToken: 'admin-token',
      agents: [{ id: 'oc-a', baseUrl: fakeA.url, tags: ['a'], maxConcurrency: 1 }],
      peers: [],
    });
    cleanups.push(() => nodeA.close());

    // unauthorized
    expect((await fetch(`${apiBase(nodeA)}/api/admin/peers`)).status).toBe(401);

    const empty = await fetch(`${apiBase(nodeA)}/api/admin/peers`, { headers: authHeaders() });
    const emptyBody = (await empty.json()) as { peers: unknown[]; identity: { fingerprint: string } };
    expect(empty.status).toBe(200);
    expect(emptyBody.peers).toEqual([]);
    expect(emptyBody.identity.fingerprint).toBe(identityA.fingerprint);

    const add = await fetch(`${apiBase(nodeA)}/api/admin/peers`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        id: 'x-b',
        url: `ws://127.0.0.1:${nodeB.port}/peer`,
        publicKey: identityB.publicKey,
        direction: 'outbound',
      }),
    });
    const addBody = (await add.json()) as { peer: { id: string; active: boolean }; fingerprint: string };
    expect(add.status).toBe(201);
    expect(addBody.fingerprint).toBe(identityB.fingerprint);

    await waitFor(() => nodeA.peers.isActive('x-b'), 8000, 'x-b active');
    await waitFor(() => nodeB.peers.isActive('x-a'), 8000, 'x-a active');

    const listed = await fetch(`${apiBase(nodeA)}/api/admin/peers`, { headers: authHeaders() });
    const listedBody = (await listed.json()) as { peers: { id: string; active: boolean }[] };
    expect(listedBody.peers.find((p) => p.id === 'x-b')?.active).toBe(true);

    const filePath = join(nodeA.config.configDir, 'peers.json');
    expect(existsSync(filePath)).toBe(true);
    expect((JSON.parse(readFileSync(filePath, 'utf8')) as { peers: { id: string }[] }).peers[0].id).toBe('x-b');

    // disconnect: link drops and must stay down
    const disconnect = await fetch(`${apiBase(nodeA)}/api/admin/peers/x-b/disconnect`, {
      method: 'POST',
      headers: authHeaders(),
    });
    const disconnectBody = (await disconnect.json()) as { peer: { manualDisconnected: boolean } };
    expect(disconnect.status).toBe(200);
    expect(disconnectBody.peer.manualDisconnected).toBe(true);
    await waitFor(() => !nodeA.peers.isActive('x-b'), 3000, 'x-b inactive');
    await sleep(400);
    expect(nodeA.peers.isActive('x-b')).toBe(false);

    // reconnect
    const connect = await fetch(`${apiBase(nodeA)}/api/admin/peers/x-b/connect`, {
      method: 'POST',
      headers: authHeaders(),
    });
    const connectBody = (await connect.json()) as { result: string };
    expect(connect.status).toBe(200);
    expect(connectBody.result).toBe('dialing');
    await waitFor(() => nodeA.peers.isActive('x-b'), 8000, 'x-b active again');

    // delete
    const removed = await fetch(`${apiBase(nodeA)}/api/admin/peers/x-b`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    expect(removed.status).toBe(200);
    await waitFor(() => !nodeA.peers.isActive('x-b'), 3000, 'x-b removed');
    const afterDelete = await fetch(`${apiBase(nodeA)}/api/admin/peers`, { headers: authHeaders() });
    const afterDeleteBody = (await afterDelete.json()) as { peers: unknown[] };
    expect(afterDeleteBody.peers).toEqual([]);
    expect((JSON.parse(readFileSync(filePath, 'utf8')) as { peers: unknown[] }).peers).toEqual([]);
  }, 40000);

  it('rejects invalid peer input', async () => {
    const fake = await startFakeOpencode({ chunks: ['x'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-a',
      authToken: 'admin-token',
      agents: [{ id: 'oc-a', baseUrl: fake.url, tags: ['a'], maxConcurrency: 1 }],
      peers: [],
    });
    cleanups.push(() => node.close());

    const cases = [
      {},
      { id: 'x-b', url: 'http://not-ws', publicKey: 'bad' },
      { id: 'x-a', url: 'ws://h/peer', publicKey: generateIdentity(1024).publicKey },
      { id: 'x-b', url: 'ws://h/peer', publicKey: 'not-a-key' },
    ];
    for (const body of cases) {
      const response = await fetch(`${apiBase(node)}/api/admin/peers`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
  });

  it('starts even when configured peers are unreachable', async () => {
    const fake = await startFakeOpencode({ chunks: ['x'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-a',
      authToken: 'admin-token',
      agents: [{ id: 'oc-a', baseUrl: fake.url, tags: ['a'], maxConcurrency: 1 }],
      peers: [
        {
          id: 'x-down',
          url: 'ws://127.0.0.1:1/peer',
          publicKey: generateIdentity(1024).publicKey,
          direction: 'outbound',
          enabled: true,
        },
      ],
    });
    cleanups.push(() => node.close());

    const health = await fetch(`${apiBase(node)}/api/health`);
    expect(health.status).toBe(200);
    await sleep(400);
    const list = await fetch(`${apiBase(node)}/api/admin/peers`, { headers: authHeaders() });
    const body = (await list.json()) as {
      peers: {
        id: string;
        active: boolean;
        attempts: number;
        lastError?: { message: string; source: string; at: number };
      }[];
    };
    const peer = body.peers.find((p) => p.id === 'x-down');
    expect(peer?.active).toBe(false);
    expect(peer?.attempts).toBeGreaterThan(0);
    expect(peer?.lastError).toMatchObject({ source: 'dial' });
    expect(peer?.lastError?.message).toBeTruthy();
    expect(peer?.lastError?.at).toBeTypeOf('number');
  });
});

describe('admin topology API', () => {
  it('returns local agents, ports and peers for the X-Route graph', async () => {
    const fake = await startFakeOpencode({ chunks: ['x'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-topology',
      authToken: 'admin-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['java'], maxConcurrency: 1 }],
    });
    cleanups.push(() => node.close());

    const response = await fetch(`${apiBase(node)}/api/admin/topology`, { headers: authHeaders() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      node: { id: string; webPort: number; adminPort: number };
      access: { webPort: number; adminPort: number; websocketClients: number };
      pool: { profiles: number };
      localAgents: { id: string }[];
      localInstances: { instanceId: string; profiles: unknown[] }[];
      endpoints: { endpointId: string; profiles: string[]; streamHealthy: boolean }[];
      eventHub: { endpoints: number; received: number };
      peers: unknown[];
    };
    expect(body.node.id).toBe('x-topology');
    expect(body.node.webPort).toBe(node.port);
    expect(body.node.adminPort).toBe(node.adminPort);
    expect(body.access).toMatchObject({ webPort: node.port, adminPort: node.adminPort });
    expect(body.pool.profiles).toBeGreaterThan(0);
    expect(body.localAgents.map((agent) => agent.id)).toContain('oc-1');
    expect(body.localInstances.some((instance) => instance.instanceId === 'oc-1')).toBe(true);
    expect(body.endpoints.some((endpoint) => endpoint.profiles.includes('oc-1'))).toBe(true);
    expect(body.eventHub.endpoints).toBeGreaterThanOrEqual(1);
    expect(body.peers).toEqual([]);
  });
});


describe('admin agent instance guard', () => {
  it('rejects duplicate instance ids and silent create-over-existing', async () => {
    const fake = await startFakeOpencode({ chunks: ['x'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-agent-guard',
      authToken: 'admin-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local'], maxConcurrency: 1 }],
    });
    cleanups.push(() => node.close());
    const base = apiBase(node);

    const duplicateInstance = await fetch(`${base}/api/admin/agents`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ id: 'oc-2', mode: 'create', baseUrl: fake.url, instanceId: 'oc-1' }),
    });
    expect(duplicateInstance.status).toBe(409);
    expect(((await duplicateInstance.json()) as { error: string }).error).toContain('instance id oc-1');

    const duplicateProfile = await fetch(`${base}/api/admin/agents`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ id: 'oc-1', mode: 'create', baseUrl: fake.url }),
    });
    expect(duplicateProfile.status).toBe(409);

    const update = await fetch(`${base}/api/admin/agents`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ id: 'oc-1', mode: 'update', baseUrl: fake.url, instanceId: 'oc-1' }),
    });
    expect(update.status).toBe(201);

    const create = await fetch(`${base}/api/admin/agents`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ id: 'oc-2', mode: 'create', baseUrl: fake.url, instanceId: 'oc-2' }),
    });
    expect(create.status).toBe(201);
  }, 20000);
});

describe('admin login without TOTP', () => {
  it('accepts the login-issued admin token and keeps authToken compatibility', async () => {
    const fake = await startFakeOpencode({ chunks: ['x'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-admin-login',
      authToken: 'admin-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local'], maxConcurrency: 1 }],
    });
    cleanups.push(() => node.close());
    const base = apiBase(node);
    const config = await fetch(`${base}/api/admin/auth/config`);
    expect((await config.json()) as { totpRequired: boolean; totpManagedByEnv: boolean; totpConfigured: boolean }).toEqual({ totpRequired: false, totpManagedByEnv: false, totpConfigured: false });
    const auth = await fetch(`${base}/api/admin/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'admin-token' }),
    });
    expect(auth.status).toBe(200);
    const body = (await auth.json()) as { adminToken: string };
    expect(body.adminToken).toBeTruthy();
    const sessionAllowed = await fetch(`${base}/api/admin/agents`, {
      headers: { authorization: `Bearer ${body.adminToken}` },
    });
    expect(sessionAllowed.status).toBe(200);
    const legacyAllowed = await fetch(`${base}/api/admin/agents`, { headers: authHeaders() });
    expect(legacyAllowed.status).toBe(200);
  });
});

describe('admin TOTP setup from the console', () => {
  it('generates, confirms and persists a TOTP secret from an authenticated admin session', async () => {
    const fake = await startFakeOpencode({ chunks: ['x'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-totp-setup',
      authToken: 'admin-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local'], maxConcurrency: 1 }],
    });
    cleanups.push(() => node.close());
    writeFileSync(join(node.config.configDir, 'x.json'), JSON.stringify({ nodeId: node.nodeId, authToken: 'admin-token' }));
    const base = apiBase(node);
    const login = await fetch(`${base}/api/admin/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'admin-token' }),
    });
    const loginBody = (await login.json()) as { adminToken: string };
    expect(login.status).toBe(200);
    const begin = await fetch(`${base}/api/admin/auth/totp/begin`, {
      method: 'POST',
      headers: { authorization: `Bearer ${loginBody.adminToken}` },
    });
    const beginBody = (await begin.json()) as { setupId: string; secret: string; uri: string; qrSvg: string };
    expect(begin.status).toBe(200);
    expect(beginBody.uri).toContain('otpauth://totp/');
    expect(beginBody.qrSvg).toContain('<svg');
    const confirm = await fetch(`${base}/api/admin/auth/totp/confirm`, {
      method: 'POST',
      headers: { authorization: `Bearer ${loginBody.adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ setupId: beginBody.setupId, code: currentTotp(beginBody.secret) }),
    });
    const confirmBody = (await confirm.json()) as { adminToken: string };
    expect(confirm.status).toBe(200);
    expect(confirmBody.adminToken).toBeTruthy();
    const config = await fetch(`${base}/api/admin/auth/config`);
    expect((await config.json()) as { totpRequired: boolean; totpManagedByEnv: boolean; totpConfigured: boolean }).toEqual({ totpRequired: true, totpManagedByEnv: false, totpConfigured: true });
    expect((await fetch(`${base}/api/admin/agents`, { headers: authHeaders(loginBody.adminToken) })).status).toBe(401);
    expect((await fetch(`${base}/api/admin/agents`, { headers: authHeaders(confirmBody.adminToken) })).status).toBe(200);
    const noCode = await fetch(`${base}/api/admin/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'admin-token' }),
    });
    expect(noCode.status).toBe(401);
    const withCode = await fetch(`${base}/api/admin/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'admin-token', code: currentTotp(beginBody.secret) }),
    });
    expect(withCode.status).toBe(200);
    const saved = JSON.parse(readFileSync(join(node.config.configDir, 'x.json'), 'utf8')) as { adminTotpSecret?: string; adminTotpEnabled?: boolean };
    expect(saved.adminTotpSecret).toBe(beginBody.secret);

    const disable = await fetch(`${base}/api/admin/auth/totp/disable`, {
      method: 'POST',
      headers: { authorization: `Bearer ${confirmBody.adminToken}` },
    });
    expect(disable.status).toBe(200);
    const disabledConfig = await fetch(`${base}/api/admin/auth/config`);
    expect((await disabledConfig.json()) as { totpRequired: boolean; totpConfigured: boolean; totpManagedByEnv: boolean }).toEqual({
      totpRequired: false,
      totpConfigured: true,
      totpManagedByEnv: false,
    });
    const loginWithoutCode = await fetch(`${base}/api/admin/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'admin-token' }),
    });
    expect(loginWithoutCode.status).toBe(200);
    const disabledSaved = JSON.parse(readFileSync(join(node.config.configDir, 'x.json'), 'utf8')) as {
      adminTotpSecret?: string;
      adminTotpEnabled?: boolean;
    };
    expect(disabledSaved.adminTotpSecret).toBe(beginBody.secret);
    expect(disabledSaved.adminTotpEnabled).toBe(false);
  });
});

describe('admin TOTP', () => {
  it('requires a TOTP code and issues an admin session token', async () => {
    const fake = await startFakeOpencode({ chunks: ['x'] });
    cleanups.push(() => fake.close());
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const node = await createTestNode({
      nodeId: 'x-totp',
      authToken: 'admin-token',
      adminTotpSecret: secret,
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local'], maxConcurrency: 1 }],
    });
    cleanups.push(() => node.close());
    const base = apiBase(node);
    const config = await fetch(`${base}/api/admin/auth/config`);
    expect((await config.json()) as { totpRequired: boolean; totpManagedByEnv: boolean; totpConfigured: boolean }).toEqual({ totpRequired: true, totpManagedByEnv: false, totpConfigured: true });
    const denied = await fetch(`${base}/api/admin/agents`, { headers: authHeaders() });
    expect(denied.status).toBe(401);
    const noCode = await fetch(`${base}/api/admin/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'admin-token' }),
    });
    expect(noCode.status).toBe(401);
    const auth = await fetch(`${base}/api/admin/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'admin-token', code: currentTotp(secret) }),
    });
    expect(auth.status).toBe(200);
    const body = (await auth.json()) as { adminToken: string };
    expect(body.adminToken).toBeTruthy();
    const allowed = await fetch(`${base}/api/admin/agents`, {
      headers: { authorization: `Bearer ${body.adminToken}` },
    });
    expect(allowed.status).toBe(200);
  });
});
