import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { OpencodeClient } from '../src/pool/opencodeClient';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
});

function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; server: Server }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, server });
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('opencode client stream resilience', () => {
  it('detects a half-open event stream and reports stream failure', async () => {
    const { url, server } = await startServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '2.1.0' }));
        return;
      }
      if (req.url === '/api/event') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(': connected\n\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => close(server));
    const failures: Error[] = [];
    const client = new OpencodeClient({
      baseUrl: url,
      version: 'v2',
      eventIdleTimeoutMs: 50,
      eventReconnectBaseMs: 10,
      eventReconnectMaxMs: 20,
      onStreamFailure: (error) => failures.push(error),
    });
    client.startEvents();
    for (let i = 0; i < 100 && failures.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    client.stopEvents();
    expect(failures.some((error) => /idle timeout/.test(error.message))).toBe(true);
  });

  it('reads a completed v2 snapshot as idle and returns its text', async () => {
    const now = Date.now();
    const { url, server } = await startServer((req, res) => {
      if (req.url?.startsWith('/api/session/s/message')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { type: 'assistant', time: { created: now, completed: now }, content: [{ type: 'text', text: 'finished text' }] },
            { type: 'idle', time: { created: now } },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => close(server));
    const client = new OpencodeClient({ baseUrl: url, version: 'v2' });
    const snapshot = await client.getSessionSnapshot('s', now - 1000);
    expect(snapshot).toEqual({ state: 'idle', text: 'finished text', reason: 'idle' });
  });

  it('ignores historical errors and tool-step completion for the current turn', async () => {
    const now = Date.now();
    const { url, server } = await startServer((req, res) => {
      if (req.url?.startsWith('/api/session/s/message')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { type: 'assistant', time: { created: now - 10_000 }, finish: 'error', error: { message: 'old interrupted step' } },
            { type: 'assistant', time: { created: now, completed: now }, content: [{ type: 'text', text: 'tool step' }] },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => close(server));
    const client = new OpencodeClient({ baseUrl: url, version: 'v2' });
    const snapshot = await client.getSessionSnapshot('s', now - 1000);
    expect(snapshot).toEqual({ state: 'running' });
  });

  it('does not treat the previous turn idle event as the current turn completion', async () => {
    const now = Date.now();
    const { url, server } = await startServer((req, res) => {
      if (req.url?.startsWith('/api/session/s/message')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { type: 'idle', time: { created: now - 1000 }, outcome: 'succeeded' },
            { type: 'user', time: { created: now - 400 }, content: [{ type: 'text', text: 'next' }] },
            { type: 'assistant', time: { created: now - 300, completed: now - 200 }, content: [{ type: 'text', text: 'tool step' }] },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => close(server));
    const client = new OpencodeClient({ baseUrl: url, version: 'v2' });
    const snapshot = await client.getSessionSnapshot('s', now - 500);
    expect(snapshot).toEqual({ state: 'running' });
  });

  it('uses the latest user message anchor instead of a time window', async () => {
    const now = Date.now();
    const { url, server } = await startServer((req, res) => {
      if (req.url?.startsWith('/api/session/s/message')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'old-idle', type: 'idle', time: { created: now - 1000 }, outcome: 'succeeded' },
            { id: 'old-user', type: 'user', time: { created: now - 900 }, content: [{ type: 'text', text: 'old' }] },
            { id: 'old-assistant', type: 'assistant', finish: 'stop', time: { created: now - 800 }, content: [{ type: 'text', text: 'old answer' }] },
            { id: 'new-user', type: 'user', time: { created: now - 500 }, content: [{ type: 'text', text: 'new' }] },
            { id: 'new-idle', type: 'idle', time: { created: now - 300 }, outcome: 'succeeded' },
            { id: 'new-assistant', type: 'assistant', finish: 'stop', time: { created: now - 200 }, content: [{ type: 'text', text: 'new answer' }] },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => close(server));
    const client = new OpencodeClient({ baseUrl: url, version: 'v2' });
    const snapshot = await client.getSessionSnapshot('s', now - 2000, {
      baselineMessageIds: ['old-idle', 'old-user', 'old-assistant'],
      userMessageId: 'new-user',
    });
    expect(snapshot).toMatchObject({
      state: 'idle',
      text: 'new answer',
      reason: 'idle-stop',
      finalMessageId: 'new-assistant',
    });
    expect(snapshot.messageIds).toContain('new-assistant');
  });

  it('does not complete on an idle that arrives after the new user message but before a stop message', async () => {
    const now = Date.now();
    const { url, server } = await startServer((req, res) => {
      if (req.url?.startsWith('/api/session/s/message')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'user-1', type: 'user', time: { created: now - 600 }, content: [{ type: 'text', text: 'new' }] },
            { id: 'idle-old', type: 'idle', time: { created: now - 500 }, outcome: 'succeeded' },
            { id: 'step-1', type: 'assistant', finish: 'tool-calls', time: { created: now - 400 }, content: [{ type: 'text', text: 'tool step' }] },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => close(server));
    const client = new OpencodeClient({ baseUrl: url, version: 'v2' });
    const snapshot = await client.getSessionSnapshot('s', now - 2000, {
      baselineMessageIds: [],
      userMessageId: 'user-1',
    });
    expect(snapshot).toMatchObject({ state: 'running', reason: 'tool-step' });
  });

  it('selects only the final stop assistant text for the turn', async () => {
    const now = Date.now();
    const { url, server } = await startServer((req, res) => {
      if (req.url?.startsWith('/api/session/s/message')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'user-1', type: 'user', time: { created: now - 1000 }, content: [{ type: 'text', text: 'go' }] },
            { id: 'step-1', type: 'assistant', finish: 'tool-calls', time: { created: now - 800 }, content: [{ type: 'text', text: 'intermediate ' }] },
            { id: 'final-1', type: 'assistant', finish: 'stop', time: { created: now - 600 }, content: [{ type: 'text', text: 'final ' }, { type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'answer' }] },
            { id: 'idle-1', type: 'idle', time: { created: now - 500 }, outcome: 'succeeded' },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => close(server));
    const client = new OpencodeClient({ baseUrl: url, version: 'v2' });
    const snapshot = await client.getSessionSnapshot('s', now - 2000, {
      baselineMessageIds: [],
      userMessageId: 'user-1',
    });
    expect(snapshot).toMatchObject({
      state: 'idle',
      text: 'final answer',
      reasoning: 'thinking',
      finalMessageId: 'final-1',
    });
  });

  it('reports a current-turn error', async () => {
    const now = Date.now();
    const { url, server } = await startServer((req, res) => {
      if (req.url?.startsWith('/api/session/s/message')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { type: 'assistant', time: { created: now }, finish: 'error', error: { message: 'current error' } },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => close(server));
    const client = new OpencodeClient({ baseUrl: url, version: 'v2' });
    const snapshot = await client.getSessionSnapshot('s', now - 1000);
    expect(snapshot).toEqual({ state: 'error', error: 'current error', reason: 'current-turn-error' });
  });

  it('does not cache a 400 version probe as v1', async () => {
    let probes = 0;
    const { url, server } = await startServer((req, res) => {
      if (req.url === '/api/info') {
        probes += 1;
        res.writeHead(400);
        res.end();
        return;
      }
      if (req.url === '/session?limit=1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('[]');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => close(server));
    const client = new OpencodeClient({ baseUrl: url });
    expect(await client.health()).toBe(true);
    expect(await client.health()).toBe(true);
    expect(probes).toBe(2);
  });
});
