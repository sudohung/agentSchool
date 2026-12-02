import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { startFakeOpencode, type FakeOpencode } from './helpers/fakeOpencode';
import { waitFor } from './helpers/testNode';
import { deriveProfiles, type AgentInstanceConfig, type XConfig } from '../src/config/config';
import { DEFAULT_BINDINGS } from '../src/config/config';
import { generateIdentity } from '../src/connection/crypto';
import { createXNode, type XNode } from '../src/core/node';
import { openDatabase, closeDatabase } from '../src/store/db';
import { Store } from '../src/store/dao';
import { silentLogger } from '../src/logger';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
});

interface RestartableNode {
  node: XNode;
  store: Store;
  close(): Promise<void>;
}

function openNode(dbPath: string, nodeId: string, fakeUrl: string): RestartableNode {
  const db = openDatabase(dbPath);
  const store = new Store(db);
  const agents: AgentInstanceConfig[] = [
    { id: 'oc-1', baseUrl: fakeUrl, tags: ['one'], maxConcurrency: 1, enabled: true },
    { id: 'oc-2', baseUrl: fakeUrl, tags: ['two'], maxConcurrency: 1, enabled: true },
  ];
  const config: XConfig = {
    nodeId,
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dataDir: dirname(dbPath),
    configDir: dirname(dbPath),
    maxGlobalConcurrency: 4,
    contextBudgetTokens: 32000,
    heartbeatMs: 15000,
    handshakeNonceTtlMs: 30000,
    maxHop: 1,
    maxDepth: 3,
    agents,
    profiles: deriveProfiles(agents),
    peers: [],
    identity: generateIdentity(1024),
    bindings: { ...DEFAULT_BINDINGS, enabled: true, multi: true },
  };
  const node = createXNode(config, { store, logger: silentLogger });
  node.start();
  return {
    node,
    store,
    async close() {
      await node.stop();
      closeDatabase(db);
    },
  };
}

async function waitForStream(fake: FakeOpencode): Promise<void> {
  await waitFor(() => fake.eventClientCount() > 0, 5000, 'opencode event stream');
}

describe('binding restart recovery', () => {
  it('reuses the parked target opencode session after a node restart', async () => {
    const fake = await startFakeOpencode({ chunks: ['ok'] });
    cleanups.push(() => fake.close());
    const dir = mkdtempSync(join(tmpdir(), 'x-binding-restart-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'x.db');

    const first = openNode(dbPath, 'x-restart', fake.url);
    cleanups.push(() => first.close());
    await waitForStream(fake);
    const session = first.node.sessions.createSession({ title: 'restart reuse' });
    await first.node.sessions.sendMessage(session.id, 'first', { target: 'local:oc-1' });
    await first.node.sessions.waitForCompletion(session.id, 10000);
    await first.node.sessions.sendMessage(session.id, 'second', { target: 'local:oc-2' });
    await first.node.sessions.waitForCompletion(session.id, 10000);
    const firstSessionId = fake.prompts[0].sessionId;
    await first.close();

    const second = openNode(dbPath, 'x-restart', fake.url);
    cleanups.push(() => second.close());
    await waitForStream(fake);
    await second.node.sessions.sendMessage(session.id, 'third', { target: 'local:oc-1' });
    await second.node.sessions.waitForCompletion(session.id, 10000);

    expect(fake.prompts).toHaveLength(3);
    expect(fake.prompts[2].sessionId).toBe(firstSessionId);
    expect(fake.prompts[2].text).toBe('third');
  }, 30000);
});
