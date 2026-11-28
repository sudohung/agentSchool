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
