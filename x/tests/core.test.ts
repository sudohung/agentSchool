import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { waitFor } from './helpers/testNode';
import { generateIdentity } from '../src/connection/crypto';
import { createXNode } from '../src/core/node';
import { openDatabase, closeDatabase } from '../src/store/db';
import { Store } from '../src/store/dao';
import type { XConfig } from '../src/config/config';

const cleanups: (() => Promise<void> | void)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

describe('X Core embedding', () => {
  it('creates a node in-process and routes a Feishu session through profiles', async () => {
    const fake = await startFakeOpencode({ chunks: ['Hello ', 'core'] });
    cleanups.push(() => fake.close());
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const config: XConfig = {
      nodeId: 'x-core',
      host: '127.0.0.1',
      port: 0,
      adminPort: 0,
      dataDir: '/tmp',
      configDir: '/tmp',
      maxGlobalConcurrency: 4,
      contextBudgetTokens: 32000,
      heartbeatMs: 15000,
      handshakeNonceTtlMs: 30000,
      maxHop: 1,
      maxDepth: 3,
      agents: [],
      profiles: [
        { id: 'profile-1', instanceId: 'instance-1', baseUrl: fake.url, tags: ['echo'], maxConcurrency: 2, enabled: true },
      ],
      peers: [],
      identity: generateIdentity(1024),
    };
    const node = createXNode(config, { store });
    cleanups.push(() => node.stop());
    node.start();
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');

    const session = node.sessions.ensureSession({ channel: 'feishu', externalRef: 'bot:chat-1', tags: ['echo'] });
    const again = node.sessions.ensureSession({ channel: 'feishu', externalRef: 'bot:chat-1', tags: ['echo'] });
    expect(again.id).toBe(session.id);

    const events: { type: string; seq?: number; turnId?: string }[] = [];
    node.sessions.subscribe((event) => {
      if (event.sessionId === session.id) events.push(event);
    });

    const decision = await node.sessions.sendMessage(session.id, 'hi core', { tags: ['echo'] });
    expect(decision.kind).toBe('local');
    const text = await node.sessions.waitForCompletion(session.id, 10000);
    expect(text).toBe('Hello core');

    const stored = node.sessions.getSession(session.id)!;
    expect(stored.channel).toBe('feishu');
    expect(stored.externalRef).toBe('bot:chat-1');
    expect(stored.profileId).toBe('profile-1');
    expect(stored.agentSessionId).toBeTruthy();
    expect(stored.queueState).toBe('idle');
    expect(events.some((event) => event.type === 'done' && event.turnId && event.seq)).toBe(true);
    expect(node.sessions.getEvents(session.id).length).toBeGreaterThan(0);

    const messages = node.sessions.getMessages(session.id);
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Hello core' });
  }, 20000);

  it('loads the node xagent.md descriptor at startup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-manifest-core-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'xagent.md');
    writeFileSync(
      file,
      '---\ntags: [java]\nxagent:\n  id: x-core-md\n  name: Core MD Node\n  summary: Java specialist\n  version: 4\n---\n# body\nsecret body\n',
    );
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const config: XConfig = {
      nodeId: 'x-core-md',
      host: '127.0.0.1',
      port: 0,
      adminPort: 0,
      dataDir: '/tmp',
      configDir: dir,
      maxGlobalConcurrency: 2,
      contextBudgetTokens: 32000,
      heartbeatMs: 15000,
      handshakeNonceTtlMs: 30000,
      maxHop: 1,
      maxDepth: 3,
      agents: [],
      profiles: [],
      peers: [],
      identity: generateIdentity(1024),
      agentFile: file,
    };
    const node = createXNode(config, { store: new Store(db) });
    cleanups.push(() => node.stop());
    expect(node.manifest.descriptor.name).toBe('Core MD Node');
    expect(node.manifest.descriptor.tags).toEqual(['java']);
    expect(JSON.stringify(node.manifest.descriptor)).not.toContain('secret body');
  });
});
