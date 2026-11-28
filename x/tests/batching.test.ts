import { afterAll, describe, expect, it } from 'vitest';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor } from './helpers/testNode';
import { generateIdentity } from '../src/connection/crypto';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
});

describe('peer transport batching', () => {
  it('collapses many text deltas into a small number of chunk.batch events', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: Array(100).fill('x'), delayMs: 1 });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 2 }],
      peers: [{ id: 'x-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-a',
      identity: identityA,
      agents: [{ id: 'oc-a', baseUrl: fakeA.url, tags: ['local-only'], maxConcurrency: 1 }],
      peers: [
        {
          id: 'x-b',
          url: `ws://127.0.0.1:${nodeB.port}/peer`,
          publicKey: identityB.publicKey,
          direction: 'outbound',
          enabled: true,
        },
      ],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.peers.isActive('x-b'), 8000, 'link');
    await waitFor(
      () => nodeA.registry.snapshot().some((entry) => entry.source === 'peer' && entry.tags.includes('remote-only')),
      8000,
      'capabilities',
    );

    const session = nodeA.sessions.createSession({ title: 'batch', tags: ['remote-only'] });
    await nodeA.sessions.sendMessage(session.id, 'stream', { tags: ['remote-only'] });
    const text = await nodeA.sessions.waitForCompletion(session.id, 15000);
    expect(text).toBe('x'.repeat(100));

    const rows = nodeB.store.outbox.listBySession('x-a', session.id);
    const batches = rows.filter((row) => row.type === 'chunk.batch');
    expect(rows.some((row) => row.type === 'chunk')).toBe(false);
    expect(batches.length).toBeGreaterThan(0);
    expect(batches.length).toBeLessThanOrEqual(10);
  }, 30000);
});
