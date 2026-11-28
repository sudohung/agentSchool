import { afterAll, describe, expect, it } from 'vitest';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor, type TestNode } from './helpers/testNode';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
});

describe('session turn queue', () => {
  it('serializes turns within a session', async () => {
    const fake = await startFakeOpencode({ echo: true, delayMs: 40 });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-queue',
      agents: [{ id: 'oc-q', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 2 }],
    });
    cleanups.push(() => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');

    const session = node.sessions.createSession({ title: 'queue', tags: ['local-only'] });
    await node.sessions.sendMessage(session.id, 'first', { tags: ['local-only'] });
    await node.sessions.sendMessage(session.id, 'second', { tags: ['local-only'] });
    await waitFor(() => fake.prompts.length === 2, 10000, 'two prompts');
    await waitFor(() => node.sessions.getMessages(session.id).filter((m) => m.role === 'assistant').length === 2, 10000, 'two replies');

    expect(fake.prompts.map((entry) => entry.text)).toEqual(['first', 'second']);
    expect(fake.maxActivePrompts()).toBe(1);
    const assistant = node.sessions.getMessages(session.id).filter((m) => m.role === 'assistant').map((m) => m.content);
    expect(assistant).toEqual(['first', 'second']);
  }, 20000);
});

describe('session queue limit', () => {
  it('rejects only the overflow turn and keeps the current turn running', async () => {
    const fake = await startFakeOpencode({ echo: true, delayMs: 60 });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-queue-limit',
      agents: [{ id: 'oc-limit', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 1 }],
    });
    cleanups.push(() => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');

    const session = node.sessions.createSession({ title: 'limit', tags: ['local-only'] });
    let rejected = 0;
    for (let i = 0; i < 18; i += 1) {
      try {
        await node.sessions.sendMessage(session.id, `msg-${i}`, { tags: ['local-only'] });
      } catch (error) {
        rejected += 1;
        expect((error as Error).message).toMatch(/QUEUE_FULL/);
      }
    }
    expect(rejected).toBe(1);
    expect(fake.prompts.length).toBeLessThanOrEqual(2);
    expect(node.sessions.getSession(session.id)?.status).toBe('running');
  }, 20000);
});
