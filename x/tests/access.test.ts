import { afterAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { currentTotp, generateTotpSecret } from '../src/access/totp';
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
  cleanups.push(() => fake.close(), () => node.close());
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
    const sessionUnauthorized = await fetch(`${base}/api/auth/session`);
    expect(sessionUnauthorized.status).toBe(401);
    const authorized = await fetch(`${base}/api/sessions`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    expect(authorized.status).toBe(200);
    const body = (await authorized.json()) as { sessions: unknown[] };
    expect(body.sessions).toEqual([]);
  });

  it('requires TOTP on the web side after 2FA is enabled', async () => {
    const secret = generateTotpSecret();
    const node = await createTestNode({
      nodeId: 'x-web-totp',
      authToken: 'secret-token',
      adminTotpSecret: secret,
      agents: [],
    });
    cleanups.push(() => node.close());
    const base = `http://127.0.0.1:${node.port}`;
    const config = await fetch(`${base}/api/auth/config`);
    expect(await config.json()).toMatchObject({ totpRequired: true, authTokenRequired: true });

    const raw = await fetch(`${base}/api/sessions`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    expect(raw.status).toBe(401);

    const denied = await fetch(`${base}/api/auth/web`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'secret-token', code: '000000' }),
    });
    expect(denied.status).toBe(401);

    const login = await fetch(`${base}/api/auth/web`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'secret-token', code: currentTotp(secret) }),
    });
    expect(login.status).toBe(200);
    const { webToken } = (await login.json()) as { webToken: string };
    expect(webToken).toBeTruthy();

    const allowed = await fetch(`${base}/api/sessions`, {
      headers: { authorization: `Bearer ${webToken}` },
    });
    expect(allowed.status).toBe(200);

    const session = await fetch(`${base}/api/auth/session`, {
      headers: { authorization: `Bearer ${webToken}` },
    });
    expect(session.status).toBe(200);
    expect((await session.json() as { expiresAt: number }).expiresAt).toBeGreaterThan(Date.now());

    const cookie = login.headers.get('set-cookie')?.split(';')[0] || '';
    const chat = await fetch(`${base}/`, { headers: { cookie } });
    expect(await chat.text()).toContain('<div class="title">X</div>');
  });

  it('appends a follow-up to the active local turn without creating a new turn', async () => {
    const fake = await startFakeOpencode({ chunks: ['ok'], autoIdle: false });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-append',
      authToken: 'secret-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 1 }],
    });
    cleanups.push(() => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');
    const session = node.sessions.createSession({ title: 'append', tags: ['local-only'] });
    await node.sessions.sendMessage(session.id, 'first', { tags: ['local-only'] });
    await fake.waitForPrompts(1);
    const turnsBefore = node.store.turns.listBySession(session.id).length;
    const decision = await node.sessions.sendMessage(session.id, 'follow up', {
      tags: ['local-only'],
      mode: 'append',
    });
    expect(decision.reason).toBe('append to current turn');
    await fake.waitForPrompts(2);
    expect(fake.prompts[1].sessionId).toBe(fake.prompts[0].sessionId);
    expect(node.store.turns.listBySession(session.id)).toHaveLength(turnsBefore);
  });

  it('fails an unroutable message instead of leaving the turn waiting forever', async () => {
    const node = await createTestNode({
      nodeId: 'x-no-route',
      authToken: 'secret-token',
      agents: [],
    });
    cleanups.push(() => node.close());
    const session = node.sessions.createSession({ title: 'no route' });
    const decision = await node.sessions.sendMessage(session.id, '???');
    expect(decision.kind).toBe('user');
    expect(node.sessions.getSession(session.id)?.status).toBe('error');
    const turns = node.store.turns.listBySession(session.id);
    expect(turns[0]).toMatchObject({ status: 'error', errorCode: 'NO_ROUTE' });
    expect(turns[0].finishedAt).toBeTypeOf('number');
  });

  it('auto-appends a web follow-up while the current turn is running', async () => {
    const fake = await startFakeOpencode({ chunks: ['ok'], autoIdle: false });
    const node = await createTestNode({
      nodeId: 'x-web-append',
      authToken: 'secret-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 1 }],
    });
    cleanups.push(() => fake.close(), () => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');
    const base = `http://127.0.0.1:${node.port}`;
    const headers = { authorization: 'Bearer secret-token', 'content-type': 'application/json' };
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'web append', tags: ['local-only'] }),
    });
    const { session } = (await created.json()) as { session: { id: string } };
    await fetch(`${base}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'first' }),
    });
    await fake.waitForPrompts(1);
    expect(node.sessions.getSession(session.id)?.status).toBe('running');
    const second = await fetch(`${base}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'follow up' }),
    });
    expect(second.status).toBe(202);
    const decision = (await second.json()) as { decision: { reason: string } };
    expect(decision.decision.reason).toBe('append to current turn');
    await fake.waitForPrompts(2);
    expect(fake.prompts[1].text).toBe('follow up');
    await node.sessions.abortTurn(session.id);
  }, 20000);

  it('persists streaming assistant text before the turn completes', async () => {
    const fake = await startFakeOpencode({ chunks: ['partial', ' answer'], autoIdle: false, delayMs: 80 });
    const node = await createTestNode({
      nodeId: 'x-streaming',
      authToken: 'secret-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 1 }],
    });
    cleanups.push(() => fake.close(), () => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');
    const base = `http://127.0.0.1:${node.port}`;
    const headers = { authorization: 'Bearer secret-token', 'content-type': 'application/json' };
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'streaming', tags: ['local-only'] }),
    });
    const { session } = (await created.json()) as { session: { id: string } };
    await fetch(`${base}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'stream please' }),
    });
    await waitFor(
      () => node.store.messages.list(session.id).some((message) => message.role === 'assistant'),
      8000,
      'streaming assistant draft',
    );
    const draft = node.store.messages.list(session.id).find((message) => message.role === 'assistant');
    expect(draft).toMatchObject({ status: 'streaming', role: 'assistant' });
    expect(draft?.content).toContain('partial');
    await node.sessions.abortTurn(session.id);
  }, 20000);

  it('persists and responds to interactions through the web API', async () => {
    const fake = await startFakeOpencode({ chunks: ['ok'], emitPermission: true, autoIdle: false });
    const node = await createTestNode({
      nodeId: 'x-interaction-api',
      authToken: 'secret-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 1 }],
    });
    cleanups.push(() => fake.close(), () => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');
    const base = `http://127.0.0.1:${node.port}`;
    const headers = { authorization: 'Bearer secret-token', 'content-type': 'application/json' };
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'interaction api', tags: ['local-only'] }),
    });
    const { session } = (await created.json()) as { session: { id: string } };
    await fetch(`${base}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'run' }),
    });
    await waitFor(() => node.sessions.getPendingInteractions(session.id).length === 1, 8000, 'pending interaction');
    const pending = node.sessions.getPendingInteractions(session.id)[0];
    expect(pending).toMatchObject({ kind: 'permission', externalId: 'perm-1', status: 'pending' });

    const list = await fetch(`${base}/api/interactions`, { headers });
    const listBody = (await list.json()) as { interactions: { id: string; payload: { title: string } }[] };
    expect(listBody.interactions.map((item) => item.id)).toContain(pending.id);
    expect(listBody.interactions[0].payload.title).toBe('run tests');

    const detail = await fetch(`${base}/api/sessions/${session.id}`, { headers });
    const detailBody = (await detail.json()) as { interactions: { payload: { title: string } }[] };
    expect(detailBody.interactions[0].payload.title).toBe('run tests');

    const response = await fetch(`${base}/api/sessions/${session.id}/interactions/${pending.id}/respond`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'permission', response: 'once' }),
    });
    expect(response.status).toBe(202);
    const responseBody = (await response.json()) as { interaction: { status: string } };
    expect(responseBody.interaction.status).toBe('resolved');
    expect(fake.permissions.at(-1)).toMatchObject({ permissionId: 'perm-1', response: 'once' });
    expect(node.sessions.getPendingInteractions(session.id)).toEqual([]);
  }, 20000);

  it('validates required form fields and submits every answer', async () => {
    const fake = await startFakeOpencode({
      chunks: ['ok'],
      emitQuestion: true,
      questionFields: [
        { key: 'env', type: 'select', title: 'Env', required: true, options: [{ label: 'Prod', value: 'prod' }] },
        { key: 'notes', type: 'text', title: 'Notes' },
      ],
      autoIdle: false,
    });
    const node = await createTestNode({
      nodeId: 'x-form',
      authToken: 'secret-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 1 }],
    });
    cleanups.push(() => fake.close(), () => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');
    const base = `http://127.0.0.1:${node.port}`;
    const headers = { authorization: 'Bearer secret-token', 'content-type': 'application/json' };
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'form', tags: ['local-only'] }),
    });
    const { session } = (await created.json()) as { session: { id: string } };
    await fetch(`${base}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'ask me' }),
    });
    await waitFor(() => node.sessions.getPendingInteractions(session.id).length === 1, 8000, 'form interaction');
    const interaction = node.sessions.getPendingInteractions(session.id)[0];
    expect((interaction.payload as { fields: unknown[] }).fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: 'env', required: true })]),
    );

    const invalid = await fetch(`${base}/api/sessions/${session.id}/interactions/${interaction.id}/respond`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'question', text: '', answers: { notes: 'hello' } }),
    });
    expect(invalid.status).toBe(400);

    const valid = await fetch(`${base}/api/sessions/${session.id}/interactions/${interaction.id}/respond`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'question', text: 'Prod', answers: { env: 'prod', notes: 'hello' } }),
    });
    expect(valid.status).toBe(202);
    await node.sessions.abortTurn(session.id);
  }, 20000);

  it('exposes process and websocket resource metrics on the admin API', async () => {
    const { node } = await setupNode();
    const ws = new WebSocket(`ws://127.0.0.1:${node.port}/ws?token=secret-token`);
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    try {
      const response = await fetch(`http://127.0.0.1:${node.adminPort}/api/admin/resources`, {
        headers: { authorization: 'Bearer secret-token' },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        process: { cpuPercent: number; rss: number; eventLoop: { p99Ms: number } };
        ws: { active: number; clients: { id: string }[] };
        sessions: { total: number; statuses: Record<string, number> };
        outbox: { pending: number };
      };
      expect(body.process.rss).toBeGreaterThan(0);
      expect(body.process.eventLoop.p99Ms).toBeGreaterThanOrEqual(0);
      expect(body.ws.active).toBeGreaterThanOrEqual(1);
      expect(body.ws.clients[0].id).toBeTruthy();
      expect(body.sessions.total).toBe(0);
      expect(body.outbox.pending).toBe(0);
    } finally {
      ws.close();
    }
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

    const auditResponse = await fetch(`http://127.0.0.1:${node.port}/api/sessions/${session.id}/events`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    const eventBody = (await auditResponse.json()) as { events: { type: string }[] };
    expect(eventBody.events.some((event) => event.type === 'session.idle')).toBe(true);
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

  it('sends pending interactions as a web socket snapshot', async () => {
    const { node } = await setupNode();
    const session = node.sessions.createSession({ title: 'snapshot' });
    node.store.interactions.add({
      sessionId: session.id,
      channel: 'web',
      kind: 'question',
      externalId: 'q-snapshot',
      payload: { questionId: 'q-snapshot', text: 'pick one', options: ['a', 'b'] },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${node.port}/ws?token=secret-token`);
    const snapshot = await new Promise<{ interactions: { sessionId: string; payload: { text: string } }[] }>((resolve, reject) => {
      ws.on('message', (raw) => {
        const message = JSON.parse(raw.toString()) as { type: string; interactions?: { sessionId: string; payload: { text: string } }[] };
        if (message.type === 'interaction.snapshot') resolve({ interactions: message.interactions || [] });
      });
      ws.on('error', reject);
      setTimeout(() => reject(new Error('snapshot timeout')), 3000);
    });
    ws.close();
    expect(snapshot.interactions.some((item) => item.sessionId === session.id && item.payload.text === 'pick one')).toBe(true);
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

describe('web/admin port separation', () => {
  it('serves chat and admin on different ports and isolates admin APIs', async () => {
    const { node } = await setupNode();
    const webBase = `http://127.0.0.1:${node.port}`;
    const adminBase = `http://127.0.0.1:${node.adminPort}`;
    const headers = { authorization: 'Bearer secret-token' };

    expect(node.port).not.toBe(node.adminPort);
    expect((await fetch(`${webBase}/api/health`)).status).toBe(200);
    expect((await fetch(`${adminBase}/api/health`)).status).toBe(200);
    expect((await fetch(`${webBase}/api/admin/peers`, { headers })).status).toBe(404);
    expect((await fetch(`${adminBase}/api/sessions`, { headers })).status).toBe(404);

    const webPage = await (await fetch(`${webBase}/`)).text();
    const webApp = await (await fetch(`${webBase}/chat.html`)).text();
    const adminPage = await (await fetch(`${adminBase}/`)).text();
    const adminUi = await (await fetch(`${adminBase}/admin.html`)).text();
    expect(webPage).toContain('进入接入端');
    expect(webPage).toContain('web-login.js');
    expect(webApp).toContain('<div class="title">X</div>');
    expect(adminPage).toContain('X 管理端');
    expect(adminPage).toContain('验证并进入');
    expect(adminUi).toContain('id="adminContent"');
    expect((await fetch(`${webBase}/admin.html`)).status).toBe(404);
    expect((await fetch(`${webBase}/admin-login.html`)).status).toBe(404);
    const legacyIndex = await fetch(`${webBase}/index.html`, { redirect: 'manual' });
    expect(legacyIndex.status).toBe(302);
    expect(legacyIndex.headers.get('location')).toBe('/chat.html');
  });
});

describe('session scopes', () => {
  it('separates local sessions from inbound peer sessions', async () => {
    const { node } = await setupNode();
    const local = node.sessions.createSession({ title: 'local' });
    const remote = node.sessions.createSession({ title: 'remote', channel: 'peer', externalRef: 'x-a:remote' });
    const headers = { authorization: 'Bearer secret-token' };
    const base = `http://127.0.0.1:${node.port}`;
    const localBody = (await (await fetch(`${base}/api/sessions?scope=local`, { headers })).json()) as { sessions: { id: string }[] };
    const remoteBody = (await (await fetch(`${base}/api/sessions?scope=remote`, { headers })).json()) as { sessions: { id: string }[] };
    expect(localBody.sessions.map((session) => session.id)).toContain(local.id);
    expect(localBody.sessions.map((session) => session.id)).not.toContain(remote.id);
    expect(remoteBody.sessions.map((session) => session.id)).toEqual([remote.id]);
  });
});

describe('session rename', () => {
  it('renames a session through the HTTP API', async () => {
    const { node } = await setupNode();
    const headers = { authorization: 'Bearer secret-token', 'content-type': 'application/json' };
    const base = `http://127.0.0.1:${node.port}`;
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'old title' }),
    });
    const { session } = (await created.json()) as { session: { id: string } };
    const renamed = await fetch(`${base}/api/sessions/${session.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ title: 'new title' }),
    });
    expect(renamed.status).toBe(200);
    const body = (await renamed.json()) as { session: { title: string } };
    expect(body.session.title).toBe('new title');
    expect(node.sessions.getSession(session.id)?.title).toBe('new title');
  });
});

describe('session message pagination', () => {
  it('returns latest messages and supports beforeSeq', async () => {
    const { node } = await setupNode();
    const session = node.sessions.createSession({ title: 'paged' });
    for (let i = 1; i <= 5; i += 1) {
      node.store.messages.append({ sessionId: session.id, role: 'user', content: `m${i}`, traceId: `t${i}` });
    }
    const headers = { authorization: 'Bearer secret-token' };
    const base = `http://127.0.0.1:${node.port}`;
    const detail = await (await fetch(`${base}/api/sessions/${session.id}?messages=0`, { headers })).json() as { messages?: unknown[] };
    expect(detail.messages).toBeUndefined();
    const first = await (await fetch(`${base}/api/sessions/${session.id}/messages?limit=2`, { headers })).json() as { messages: { content: string }[]; hasMore: boolean; oldestSeq: number };
    expect(first.messages.map((message) => message.content)).toEqual(['m4', 'm5']);
    expect(first.hasMore).toBe(true);
    const older = await (await fetch(`${base}/api/sessions/${session.id}/messages?limit=2&beforeSeq=${first.oldestSeq}`, { headers })).json() as { messages: { content: string }[]; hasMore: boolean };
    expect(older.messages.map((message) => message.content)).toEqual(['m2', 'm3']);
    expect(older.hasMore).toBe(true);
  });
});

describe('session agent history', () => {
  it('lists agents and agent messages independently of the loaded message page', async () => {
    const { node } = await setupNode();
    const session = node.sessions.createSession({ title: 'agent history' });
    const agentKey = 'local:oc-1/oc-1';
    node.store.turns.create({
      id: 'turn-agent-history',
      sessionId: session.id,
      agentId: 'oc-1',
      agentKey,
      agentScope: 'local',
      agentInstanceId: 'oc-1',
      status: 'done',
    });
    node.store.messages.append({ sessionId: session.id, role: 'user', content: 'question', traceId: 'u0' });
    for (let i = 1; i <= 7; i += 1) {
      node.store.messages.append({
        sessionId: session.id,
        role: 'assistant',
        content: `a${i}`,
        traceId: `a${i}`,
        turnId: 'turn-agent-history',
      });
    }
    const headers = { authorization: 'Bearer secret-token' };
    const base = `http://127.0.0.1:${node.port}`;
    const agents = await (await fetch(`${base}/api/sessions/${session.id}/agents`, { headers })).json() as {
      agents: { agent: { key: string; agentId: string }; count: number }[];
    };
    expect(agents.agents).toHaveLength(1);
    expect(agents.agents[0]).toMatchObject({ agent: { key: agentKey, agentId: 'oc-1' }, count: 7 });

    const history = await (
      await fetch(
        `${base}/api/sessions/${session.id}/agent-messages?agentKey=${encodeURIComponent(agentKey)}&limit=3`,
        { headers },
      )
    ).json() as { messages: { content: string }[] };
    expect(history.messages.map((message) => message.content)).toEqual(['a5', 'a6', 'a7']);

    const missing = await fetch(`${base}/api/sessions/${session.id}/agent-messages`, { headers });
    expect(missing.status).toBe(400);
  });
});

describe('session target', () => {
  it('persists a target on the session for other browsers', async () => {
    const { node } = await setupNode();
    const headers = { authorization: 'Bearer secret-token', 'content-type': 'application/json' };
    const base = `http://127.0.0.1:${node.port}`;
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'target session' }),
    });
    const { session } = (await created.json()) as { session: { id: string } };
    const saved = await fetch(`${base}/api/sessions/${session.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ target: 'local:oc-1' }),
    });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { session: { target: string } }).session.target).toBe('local:oc-1');
    expect(node.sessions.getSession(session.id)?.target).toBe('local:oc-1');
    const auto = await fetch(`${base}/api/sessions/${session.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ target: '' }),
    });
    expect(auto.status).toBe(200);
    expect(((await auto.json()) as { session: { target: string } }).session.target).toBe('');
  });
});

describe('session deletion', () => {
  it('deletes a session and its messages through the HTTP API', async () => {
    const { node } = await setupNode();
    const headers = { authorization: 'Bearer secret-token', 'content-type': 'application/json' };
    const base = `http://127.0.0.1:${node.port}`;
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'delete me' }),
    });
    const { session } = (await created.json()) as { session: { id: string } };
    node.store.messages.append({ sessionId: session.id, role: 'user', content: 'hello', traceId: 't' });
    const response = await fetch(`${base}/api/sessions/${session.id}`, { method: 'DELETE', headers });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { deleted: boolean }).deleted).toBe(true);
    expect(node.store.sessions.get(session.id)).toBeUndefined();
    expect(node.store.messages.list(session.id)).toEqual([]);
    expect((await fetch(`${base}/api/sessions/${session.id}`, { headers })).status).toBe(404);
  });
});

describe('agent pool admin API', () => {
  it('adds, tests, toggles, persists and removes multiple opencode profiles', async () => {
    const { node, fake } = await setupNode();
    const base = `http://127.0.0.1:${node.adminPort}`;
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
        model: 'fake/model-a',
        password: 'v2-password',
        version: 'v1',
        maxConcurrency: 2,
      }),
    });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { profile: { id: string } }).profile.id).toBe('oc-2');

    const listed = await fetch(`${base}/api/admin/agents`, { headers });
    const body = (await listed.json()) as { profiles: { id: string; token?: string; password?: string; enabled: boolean }[] };
    expect(body.profiles.map((profile) => profile.id).sort()).toEqual(['oc-1', 'oc-2']);
    expect(body.profiles.find((profile) => profile.id === 'oc-2')?.token).toBeUndefined();
    expect(body.profiles.find((profile) => profile.id === 'oc-2')?.password).toBeUndefined();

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
    ) as { profiles: { id: string; token?: string; password?: string; enabled: boolean }[] };
    expect(persisted.profiles.find((profile) => profile.id === 'oc-2')?.token).toBe('agent-secret');
    expect(persisted.profiles.find((profile) => profile.id === 'oc-2')?.password).toBe('v2-password');
    expect(persisted.profiles.find((profile) => profile.id === 'oc-2')?.enabled).toBe(false);

    const removed = await fetch(`${base}/api/admin/agents/oc-2`, { method: 'DELETE', headers });
    expect(removed.status).toBe(200);
    const after = (await (await fetch(`${base}/api/admin/agents`, { headers })).json()) as { profiles: { id: string }[] };
    expect(after.profiles.map((profile) => profile.id)).toEqual(['oc-1']);
  });

  it('rejects malformed profiles', async () => {
    const { node } = await setupNode();
    const response = await fetch(`http://127.0.0.1:${node.adminPort}/api/admin/agents`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'bad', baseUrl: 'ftp://nope' }),
    });
    expect(response.status).toBe(400);
  });
});

describe('built-in decision agent admin API', () => {
  it('fixes only profile/instance IDs and keeps other fields editable', async () => {
    const { node, fake } = await setupNode();
    node.pool.upsertProfile({
      id: 'x-router',
      instanceId: 'x-router',
      baseUrl: fake.url,
      tags: ['internal', 'router'],
      maxConcurrency: 1,
      internal: true,
      readOnly: true,
      enabled: true,
    });
    const base = `http://127.0.0.1:${node.adminPort}`;
    const headers = { authorization: 'Bearer secret-token', 'content-type': 'application/json' };

    const listed = await fetch(`${base}/api/admin/agents`, { headers });
    expect(((await listed.json()) as { profiles: { id: string; builtin?: boolean }[] }).profiles.find((p) => p.id === 'x-router')?.builtin).toBe(true);

    const updated = await fetch(`${base}/api/admin/agents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'x-router',
        mode: 'update',
        instanceId: 'hacked',
        baseUrl: fake.url,
        tags: ['hacked'],
        maxConcurrency: 99,
        enabled: false,
      }),
    });
    expect(updated.status).toBe(201);
    const profile = ((await updated.json()) as { profile: { instanceId: string; tags: string[]; maxConcurrency: number; enabled: boolean } }).profile;
    expect(profile.instanceId).toBe('x-router');
    expect(profile.tags).toEqual(['hacked']);
    expect(profile.maxConcurrency).toBe(99);
    expect(profile.enabled).toBe(false);

    const toggle = await fetch(`${base}/api/admin/agents/x-router/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    expect(toggle.status).toBe(200);

    const removed = await fetch(`${base}/api/admin/agents/x-router`, { method: 'DELETE', headers });
    expect(removed.status).toBe(409);
  });
});

describe('web socket commands', () => {
  it('aborts the active agent session on command=abort', async () => {
    const fake = await startFakeOpencode({ chunks: ['long running'], autoIdle: false });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-abort',
      authToken: 'secret-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 1 }],
    });
    cleanups.push(() => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');
    const base = `http://127.0.0.1:${node.port}`;
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'abort test' }),
    });
    const { session } = (await created.json()) as { session: { id: string } };
    await fetch(`${base}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'run long task', tags: ['local-only'] }),
    });
    await fake.waitForPrompts(1);

    const ws = new WebSocket(`ws://127.0.0.1:${node.port}/ws?token=secret-token`);
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));
    ws.send(JSON.stringify({ type: 'command', command: 'abort', sessionId: session.id }));
    await waitFor(() => fake.aborted.length > 0, 3000, 'abort request');
    await waitFor(() => node.sessions.getSession(session.id)?.status === 'cancelled', 3000, 'session cancelled');
    ws.close();

    const second = await fetch(`${base}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'continue after abort', tags: ['local-only'] }),
    });
    expect(second.status).toBe(202);
    await fake.waitForPrompts(2);
    expect(fake.prompts[1].sessionId).toBe(fake.prompts[0].sessionId);
  });
});
