import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

export interface FakeOpencodeOptions {
  chunks?: string[];
  reasoning?: string[];
  emitPermission?: boolean;
  emitQuestion?: boolean;
  questionFields?: Record<string, unknown>[];
  delayMs?: number;
  autoIdle?: boolean;
  idleEvent?: 'idle' | 'status' | 'none';
  emitMessageUpdated?: boolean;
  echo?: boolean;
}

export interface FakePromptRecord {
  sessionId: string;
  text: string;
}

export interface FakeOpencode {
  url: string;
  port: number;
  prompts: FakePromptRecord[];
  aborted: string[];
  permissions: { sessionId: string; permissionId: string; response: string }[];
  answers: string[];
  maxActivePrompts(): number;
  close(): Promise<void>;
  waitForPrompts(count: number, timeoutMs?: number): Promise<void>;
  eventClientCount(): number;
}

export async function startFakeOpencode(options: FakeOpencodeOptions = {}): Promise<FakeOpencode> {
  const clients = new Set<ServerResponse>();
  const prompts: FakePromptRecord[] = [];
  const aborted: string[] = [];
  const permissions: { sessionId: string; permissionId: string; response: string }[] = [];
  const answers: string[] = [];
  const chunks = options.chunks ?? ['Hello', ' world'];
  const reasoning = options.reasoning ?? [];
  const delay = options.delayMs ?? 5;
  let sessionCounter = 0;
  let activePrompts = 0;
  let maxActive = 0;

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    const body = await readBody(req);

    if (method === 'GET' && url.pathname === '/session') {
      return json(res, 200, []);
    }
    if (method === 'GET' && url.pathname === '/config/providers') {
      return json(res, 200, {
        providers: [
          {
            id: 'fake',
            name: 'Fake Provider',
            models: {
              'model-a': { id: 'model-a', name: 'Model A' },
              'model-b': { id: 'model-b', name: 'Model B' },
            },
          },
        ],
      });
    }
    if (method === 'GET' && url.pathname === '/agent') {
      return json(res, 200, [
        { id: 'build', name: 'Build', mode: 'primary' },
        { id: 'review', name: 'Review', mode: 'subagent' },
      ]);
    }
    if (method === 'GET' && url.pathname === '/event') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (method === 'POST' && url.pathname === '/session') {
      sessionCounter += 1;
      return json(res, 200, { id: `oc-session-${sessionCounter}` });
    }
    const messageMatch = url.pathname.match(/^\/session\/([^/]+)\/message$/);
    if (method === 'POST' && messageMatch) {
      const sessionId = decodeURIComponent(messageMatch[1]);
      const text = extractText(body);
      prompts.push({ sessionId, text });
      activePrompts += 1;
      maxActive = Math.max(maxActive, activePrompts);
      json(res, 200, { info: { id: `msg-${randomUUID()}` } });
      void emitSequence(sessionId, options.echo ? [text] : undefined);
      return;
    }
    const abortMatch = url.pathname.match(/^\/session\/([^/]+)\/abort$/);
    if (method === 'POST' && abortMatch) {
      aborted.push(decodeURIComponent(abortMatch[1]));
      return json(res, 200, {});
    }
    const permissionMatch = url.pathname.match(/^\/session\/([^/]+)\/permissions\/([^/]+)$/);
    if (method === 'POST' && permissionMatch) {
      permissions.push({
        sessionId: decodeURIComponent(permissionMatch[1]),
        permissionId: decodeURIComponent(permissionMatch[2]),
        response: String((body as { response?: string }).response ?? ''),
      });
      return json(res, 200, {});
    }
    return json(res, 404, { error: 'not found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  async function emitSequence(sessionId: string, overrideChunks?: string[]): Promise<void> {
    const output = overrideChunks ?? chunks;
    const messageID = `msg-${randomUUID()}`;
    let text = '';
    let reasoningText = '';
    for (const delta of reasoning) {
      reasoningText += delta;
      send({
        type: 'message.part.updated',
        properties: { part: { id: 'r1', sessionID: sessionId, messageID, type: 'reasoning', text: reasoningText } },
      });
      await sleep(delay);
    }
    for (const delta of output) {
      text += delta;
      send({
        type: 'message.part.updated',
        properties: { part: { id: 'p1', sessionID: sessionId, messageID, type: 'text', text } },
      });
      await sleep(delay);
    }
    if (options.emitMessageUpdated) {
      send({
        type: 'message.updated',
        properties: {
          info: {
            id: messageID,
            sessionID: sessionId,
            role: 'assistant',
            finish: 'stop',
            time: { created: Date.now(), completed: Date.now() },
          },
        },
      });
    }
    if (options.emitPermission) {
      send({ type: 'permission.asked', properties: { id: 'perm-1', sessionID: sessionId, title: 'run tests' } });
    }
    if (options.emitQuestion) {
      send({
        type: 'question.asked',
        properties: { id: 'q-1', sessionID: sessionId, text: 'which env?', fields: options.questionFields },
      });
    }
    const idleEvent = options.idleEvent ?? (options.autoIdle === false ? 'none' : 'idle');
    if (idleEvent === 'idle') {
      send({ type: 'session.idle', properties: { sessionID: sessionId } });
    } else if (idleEvent === 'status') {
      send({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'idle' } } });
    }
    if (idleEvent !== 'none') {
      activePrompts = Math.max(0, activePrompts - 1);
    }
  }

  function send(event: unknown): void {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of clients) {
      try {
        client.write(frame);
      } catch {
        clients.delete(client);
      }
    }
  }

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    prompts,
    aborted,
    permissions,
    answers,
    maxActivePrompts() {
      return maxActive;
    },
    async close() {
      for (const client of clients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    eventClientCount() {
      return clients.size;
    },
    async waitForPrompts(count: number, timeoutMs = 5000) {
      const started = Date.now();
      while (prompts.length < count) {
        if (Date.now() - started > timeoutMs) {
          throw new Error(`timeout waiting for ${count} prompts (got ${prompts.length})`);
        }
        await sleep(20);
      }
    },
  };
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve({});
      }
    });
  });
}

function extractText(body: unknown): string {
  const parts = (body as { parts?: { type?: string; text?: string }[] }).parts ?? [];
  return parts.filter((p) => p.type === 'text').map((p) => p.text ?? '').join('');
}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
