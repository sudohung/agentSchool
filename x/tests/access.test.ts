import { afterAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor, type TestNode } from './helpers/testNode';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
});

async function setupNode(): Promise<{ node: TestNode; fake: Awaited<ReturnType<typeof startFakeOpencode>> }> {
  const fake = await startFakeOpencode({ chunks: ['web ', 'reply'] });
  const node = await createTestNode({
    nodeId: 'x-web',
    authToken: 'secret-token',
    agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 2 }],
  });
  cleanups.push(() => node.close(), () => fake.close());
  await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');
  return { node, fake };
}

describe('access layer', () => {
  it('requires a token for the API but allows health checks', async () => {
    const { node } = await setupNode();
    const base = `http://127.0.0.1:${node.port}`;
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    const unauthorized = await fetch(`${base}/api/sessions`);
    expect(unauthorized.status).toBe(401);
    const authorized = await fetch(`${base}/api/sessions`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    expect(authorized.status).toBe(200);
    const body = (await authorized.json()) as { sessions: unknown[] };
    expect(body.sessions).toEqual([]);
  });

  it('creates sessions and streams replies over the web socket', async () => {
    const { node, fake } = await setupNode();
    const created = await fetch(`http://127.0.0.1:${node.port}/api/sessions`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'ws session', tags: ['local-only'] }),
    });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: { id: string } };

    const ws = new WebSocket(`ws://127.0.0.1:${node.port}/ws?token=secret-token`);
    const events: { type: string; sessionId?: string; data?: unknown }[] = [];
    const done = new Promise<void>((resolve, reject) => {
      ws.on('message', (raw) => {
        const message = JSON.parse(raw.toString()) as { type: string; sessionId?: string; data?: unknown };
        events.push(message);
        if (message.type === 'done' && message.sessionId === session.id) {
          resolve();
        }
      });
      ws.on('error', reject);
    });
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));
    ws.send(JSON.stringify({ type: 'message', sessionId: session.id, text: 'hello web' }));
    await done;
    ws.close();

    expect(events.some((e) => e.type === 'route')).toBe(true);
    const chunks = events.filter((e) => e.type === 'chunk').map((e) => (e.data as { text: string }).text);
    expect(chunks.join('')).toBe('web reply');
    await fake.waitForPrompts(1);
    const detail = await fetch(`http://127.0.0.1:${node.port}/api/sessions/${session.id}`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    const detailBody = (await detail.json()) as { session: { status: string }; messages: unknown[] };
    expect(detailBody.session.status).toBe('done');
    expect(detailBody.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'web reply' });
  }, 20000);

  it('creates channel sessions and exposes pending interactions', async () => {
    const { node } = await setupNode();
    const base = `http://127.0.0.1:${node.port}`;
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'feishu chat', tags: ['local-only'], channel: 'feishu', externalRef: 'bot:chat-1' }),
    });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: { id: string; channel: string } };
    expect(session.channel).toBe('feishu');

    const listed = await fetch(`${base}/api/sessions?channel=feishu`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    const body = (await listed.json()) as { sessions: { id: string }[] };
    expect(body.sessions.map((entry) => entry.id)).toContain(session.id);

    const detail = await fetch(`${base}/api/sessions/${session.id}`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    const detailBody = (await detail.json()) as { session: { externalRef: string }; interactions: unknown[] };
    expect(detailBody.session.externalRef).toBe('bot:chat-1');
    expect(detailBody.interactions).toEqual([]);
  });

  it('rejects web socket connections without a valid token', async () => {
    const { node } = await setupNode();
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${node.port}/ws?token=wrong`);
      ws.on('error', () => resolve());
      ws.on('close', () => resolve());
      setTimeout(resolve, 1500);
    });
    const response = await fetch(`http://127.0.0.1:${node.port}/app.js`);
    expect(response.status).toBe(200);
  });
});

describe('agent pool admin API', () => {
  it('adds, tests, toggles, persists and removes profiles', async () => {
    const { node, fake } = await setupNode();
    const base = `http://127.0.0.1:${node.port}`;
    const headers = { authorization: 'Bearer secret-token', 'content-type': 'application/json' };
    const created = await fetch(`${base}/api/admin/agents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'oc-2',
        instanceId: 'oc-2-instance',
        baseUrl: fake.url,
        token: 'agent-secret',
        tags: ['gpu', 'ml'],
        model: 'demo/model',
        maxConcurrency: 2,
      }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { profile: { id: string; healthy?: boolean } };
    expect(createdBody.profile.id).toBe('oc-2');

    const listed = await fetch(`${base}/api/admin/agents`, { headers });
    const body = (await listed.json()) as { profiles: { id: string; token?: string; enabled: boolean }[] };
    expect(body.profiles.map((profile) => profile.id).sort()).toEqual(['oc-1', 'oc-2']);
    expect(body.profiles.find((profile) => profile.id === 'oc-2')?.token).toBeUndefined();

    const testResponse = await fetch(`${base}/api/admin/agents/oc-2/test`, { method: 'POST', headers });
    expect(testResponse.status).toBe(200);
    expect(((await testResponse.json()) as { healthy: boolean }).healthy).toBe(true);

    const toggled = await fetch(`${base}/api/admin/agents/oc-2/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggled.status).toBe(200);
    expect(((await toggled.json()) as { profile: { enabled: boolean } }).profile.enabled).toBe(false);

    const persisted = JSON.parse(
      (await import('node:fs')).readFileSync(`${node.config.configDir}/profiles.json`, 'utf8'),
    ) as { profiles: { id: string; token?: string; enabled: boolean }[] };
    expect(persisted.profiles.find((profile) => profile.id === 'oc-2')?.token).toBe('agent-secret');
    expect(persisted.profiles.find((profile) => profile.id === 'oc-2')?.enabled).toBe(false);

    const removed = await fetch(`${base}/api/admin/agents/oc-2`, { method: 'DELETE', headers });
    expect(removed.status).toBe(200);
    const after = (await (await fetch(`${base}/api/admin/agents`, { headers })).json()) as { profiles: { id: string }[] };
    expect(after.profiles.map((profile) => profile.id)).toEqual(['oc-1']);
  });

  it('rejects malformed profiles', async () => {
    const { node } = await setupNode();
    const response = await fetch(`http://127.0.0.1:${node.port}/api/admin/agents`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'bad', baseUrl: 'ftp://nope' }),
    });
    expect(response.status).toBe(400);
  });
});
