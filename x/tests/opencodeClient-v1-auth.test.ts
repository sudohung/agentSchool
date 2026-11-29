import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { OpencodeClient } from '../src/pool/opencodeClient';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve())).catch(() => undefined);
  }
});

function startBasicServer(): Promise<{ url: string; seen: string[]; bodies: { path: string; body: unknown }[] }> {
  const seen: string[] = [];
  const bodies: { path: string; body: unknown }[] = [];
  const expected = `Basic ${Buffer.from('opencode:secret').toString('base64')}`;
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      seen.push(String(req.headers.authorization ?? ''));
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) bodies.push({ path: req.url ?? '', body: JSON.parse(raw) });
      if (req.headers.authorization !== expected) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.url === '/api/info') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '1.19.4' }));
        return;
      }
      if (req.url === '/session?limit=1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }
      if (req.url?.startsWith('/config/providers')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          providers: [{ id: 'qwenplatform', name: 'Qwen', models: { auto: { id: 'auto', name: 'Auto' } } }],
        }));
        return;
      }
      if (req.url === '/agent') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ id: 'build', name: 'Build' }]));
        return;
      }
      if (req.method === 'POST' && /^\/session\/[^/]+\/message$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ info: { id: 'msg_1' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, seen, bodies });
    });
  });
}

describe('opencode 1.x Basic auth', () => {
  it('uses password as Basic auth for v1 requests', async () => {
    const fake = await startBasicServer();
    const client = new OpencodeClient({ baseUrl: fake.url, version: 'v1', password: 'secret' });
    expect(await client.health()).toBe(true);
    const catalog = await client.catalog();
    expect(catalog.models).toContainEqual({ value: 'qwenplatform/auto', label: 'Qwen / Auto', provider: 'qwenplatform' });
    expect(catalog.agents).toEqual([{ value: 'build', label: 'Build' }]);
    expect(fake.seen.every((header) => header.startsWith('Basic '))).toBe(true);
  });

  it('sends the model as an object when prompting a v1 session', async () => {
    const fake = await startBasicServer();
    const client = new OpencodeClient({ baseUrl: fake.url, version: 'v1', password: 'secret' });
    await client.prompt('ses_1', 'hi', { agent: 'build', model: 'qwenplatform/auto' });
    const request = fake.bodies.find((item) => item.path === '/session/ses_1/message');
    expect(request?.body).toEqual({
      parts: [{ type: 'text', text: 'hi' }],
      agent: 'build',
      model: { providerID: 'qwenplatform', modelID: 'auto' },
    });
  });
});
