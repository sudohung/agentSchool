import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { OpencodeClient, type OpencodeEvent } from '../src/pool/opencodeClient';

interface V2Fake {
  url: string;
  prompts: { sessionId: string; body: unknown }[];
  sessions: unknown[];
  permissionReplies: unknown[];
  formReplies: unknown[];
  aborted: string[];
  eventClients(): number;
  close(): Promise<void>;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
});

async function startV2(formFields: Record<string, unknown>[] = [{ key: 'choice', type: 'select', options: [{ label: 'Yes', value: 'yes' }] }]): Promise<V2Fake> {
  const sse = new Set<ServerResponse>();
  const prompts: V2Fake['prompts'] = [];
  const sessions: unknown[] = [];
  const permissionReplies: unknown[] = [];
  const formReplies: unknown[] = [];
  const aborted: string[] = [];
  const expected = `Basic ${Buffer.from('opencode:secret').toString('base64')}`;

  let eventSeq = 0;
  const send = (event: unknown) => {
    const frame = `id: evt-${++eventSeq}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of sse) client.write(frame);
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    if (req.headers.authorization !== expected) {
      return json(res, 401, { error: 'unauthorized' });
    }
    if (method === 'GET' && url.pathname === '/api/info') {
      return json(res, 200, { version: '2.1.0' });
    }
    if (method === 'GET' && url.pathname === '/api/project') {
      return json(res, 200, { data: [{ id: 'project-1', name: 'Demo', canonical: '/workspace/demo' }] });
    }
    if (method === 'GET' && url.pathname === '/api/worktree') {
      return json(res, 200, { data: [{ directory: '/workspace/demo-worktree' }] });
    }
    if (method === 'GET' && url.pathname === '/api/model') {
      return json(res, 200, {
        data: [
          { id: 'auto', modelID: 'auto', providerID: 'qwenplatform', name: 'Auto', type: 'chat' },
          { id: 'seaglass-alpha-free', modelID: 'seaglass-alpha-free', providerID: 'opencode', name: 'Seaglass Alpha Free', type: 'chat' },
        ],
      });
    }
    if (method === 'GET' && url.pathname === '/api/config/providers') {
      return json(res, 200, {
        data: {
          providers: [
            {
              id: 'qwenplatform',
              name: 'Qwen Platform',
              models: [{ id: 'auto', name: 'Auto' }],
            },
          ],
        },
      });
    }
    if (method === 'GET' && url.pathname === '/api/agent') {
      return json(res, 200, { data: [{ id: 'decision', name: 'Decision', mode: 'primary' }] });
    }
    if (method === 'GET' && url.pathname === '/api/event') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sse.add(res);
      req.on('close', () => sse.delete(res));
      return;
    }
    if (method === 'POST' && url.pathname === '/api/session') {
      const body = await readBody(req);
      sessions.push(body);
      return json(res, 200, { data: { id: 'v2-session-1' } });
    }
    const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
    if (method === 'POST' && promptMatch) {
      const sessionId = decodeURIComponent(promptMatch[1]);
      prompts.push({ sessionId, body: await readBody(req) });
      json(res, 200, { data: { ok: true } });
      setTimeout(() => {
        send({ type: 'session.reasoning.delta', data: { sessionID: sessionId, messageID: 'm1', delta: 'think ' } });
        send({ type: 'session.text.delta', data: { sessionID: sessionId, messageID: 'm1', delta: 'v2 ' } });
        send({ type: 'session.text.delta', data: { sessionID: sessionId, messageID: 'm1', delta: 'reply' } });
        send({ type: 'session.idle', data: { sessionID: sessionId } });
      }, 5);
      return;
    }
    const abortMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/);
    if (method === 'POST' && abortMatch) {
      aborted.push(decodeURIComponent(abortMatch[1]));
      return json(res, 200, {});
    }
    const permissionMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/);
    if (method === 'POST' && permissionMatch) {
      permissionReplies.push(await readBody(req));
      return json(res, 200, {});
    }
    const formMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/form\/([^/]+)$/);
    if (method === 'GET' && formMatch) {
      return json(res, 200, {
        data: {
          fields: formFields,
        },
      });
    }
    const formReplyMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/form\/([^/]+)\/reply$/);
    if (method === 'POST' && formReplyMatch) {
      formReplies.push(await readBody(req));
      return json(res, 200, {});
    }
    return json(res, 404, { error: 'not found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    prompts,
    sessions,
    permissionReplies,
    formReplies,
    aborted,
    eventClients: () => sse.size,
    async close() {
      for (const client of sse) client.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('opencode v2 client', () => {
  it('submits every field in a multi-field form reply', async () => {
    const fake = await startV2([
      { key: 'env', type: 'select', required: true, options: [{ label: 'Production', value: 'prod' }, { label: 'Staging', value: 'stage' }] },
      { key: 'services', type: 'multiselect', options: [{ label: 'API', value: 'api' }, { label: 'Worker', value: 'worker' }] },
      { key: 'notes', type: 'text', required: true },
    ]);
    cleanups.push(() => fake.close());
    const client = new OpencodeClient({ baseUrl: fake.url, password: 'secret' });
    await client.answerQuestion('v2-session-1', 'form-1', {
      answers: {
        env: 'Production',
        services: ['API', 'Worker'],
        notes: 'please continue',
      },
    });
    expect(fake.formReplies[0]).toEqual({
      answer: {
        env: 'prod',
        services: ['api', 'worker'],
        notes: 'please continue',
      },
    });
  });

  it('auto-detects v2, uses Basic auth, maps events and supports form/permission replies', async () => {
    const fake = await startV2();
    cleanups.push(() => fake.close());
    const client = new OpencodeClient({ baseUrl: fake.url, password: 'secret' });
    const events: OpencodeEvent[] = [];
    client.onEvent((event) => events.push(event));

    expect(await client.health()).toBe(true);
    const catalog = await client.catalog();
    expect(catalog.models).toContainEqual({ value: 'qwenplatform/auto', label: 'qwenplatform / Auto', provider: 'qwenplatform' });
    expect(catalog.models.map((item) => item.value)).toContain('opencode/seaglass-alpha-free');
    expect(catalog.agents).toEqual([{ value: 'decision', label: 'Decision (primary)' }]);
    expect(catalog.paths.map((item) => item.value)).toEqual(expect.arrayContaining(['/workspace/demo', '/workspace/demo-worktree']));
    client.startEvents();
    await waitFor(() => fake.eventClients() > 0, 2000, 'v2 event stream');

    const created = await client.createSession({ title: 'demo', model: 'provider/model' });
    expect(created.id).toBe('v2-session-1');
    expect(fake.sessions[0]).toMatchObject({
      title: 'demo',
      model: { providerID: 'provider', id: 'model' },
    });

    await client.prompt(created.id, 'hello');
    await waitFor(
      () => events.some((event) => event.type === 'session.idle'),
      2000,
      'v2 idle event',
    );
    const parts = events
      .filter((event) => event.type === 'message.part.updated')
      .map((event) => event.properties?.part as { type: string; text: string });
    expect(events.every((event) => typeof event.id === 'string' && event.id.startsWith('evt-'))).toBe(true);
    expect(parts.map((part) => part.text).join('')).toBe('think v2 reply');
    expect(parts.find((part) => part.type === 'reasoning')?.text).toBe('think ');
    expect(fake.prompts[0]).toMatchObject({ sessionId: 'v2-session-1', body: { text: 'hello' } });

    await client.replyPermission(created.id, 'perm-1', 'always');
    expect(fake.permissionReplies[0]).toEqual({ decision: 'always' });

    await client.answerQuestion(created.id, 'form-1', 'Yes');
    expect(fake.formReplies[0]).toEqual({ answer: { choice: 'yes' } });

    await client.abort(created.id);
    expect(fake.aborted).toEqual(['v2-session-1']);
    client.stopEvents();
  });
});

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(text);
      }
    });
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function waitFor(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
