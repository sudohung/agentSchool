import { afterEach, describe, expect, it } from 'vitest';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor, type TestNode } from './helpers/testNode';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
});

describe('target switching', () => {
  it('locks the active target and sends history when switching to a new target', async () => {
    const fake = await startFakeOpencode({ chunks: ['ok'], autoIdle: false });
    const node: TestNode = await createTestNode({
      nodeId: 'x-target-switch',
      agents: [
        { id: 'oc-1', baseUrl: fake.url, tags: ['one'], maxConcurrency: 1 },
        { id: 'oc-2', baseUrl: fake.url, tags: ['two'], maxConcurrency: 1 },
      ],
    });
    cleanups.push(() => fake.close(), () => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');
    const session = node.sessions.createSession({ title: 'target switch' });
    await node.sessions.sendMessage(session.id, 'first', { target: 'local:oc-1' });
    await fake.waitForPrompts(1);
    await expect(
      node.sessions.sendMessage(session.id, 'blocked', { target: 'local:oc-2' }),
    ).rejects.toThrow(/TARGET_LOCKED/);

    await node.sessions.abortTurn(session.id);
    await node.sessions.sendMessage(session.id, 'second', { target: 'local:oc-2' });
    await fake.waitForPrompts(2);
    expect(fake.prompts[1].text).toBe('second');
  }, 20000);

  it('unlocks the target when v1 completes with session.status and message.updated', async () => {
    const fake = await startFakeOpencode({
      chunks: ['ok'],
      idleEvent: 'status',
      emitMessageUpdated: true,
    });
    const node = await createTestNode({
      nodeId: 'x-target-v1-status',
      agents: [
        { id: 'oc-1', baseUrl: fake.url, tags: ['one'], maxConcurrency: 1 },
        { id: 'oc-2', baseUrl: fake.url, tags: ['two'], maxConcurrency: 1 },
      ],
    });
    cleanups.push(() => fake.close(), () => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');
    const session = node.sessions.createSession({ title: 'v1 target unlock' });
    await node.sessions.sendMessage(session.id, 'first', { target: 'local:oc-1' });
    await node.sessions.waitForCompletion(session.id, 10000);

    await node.sessions.sendMessage(session.id, 'second', { target: 'local:oc-2' });
    await fake.waitForPrompts(2);
    expect(fake.prompts[1].text).toContain('【历史对话】');
    expect(fake.prompts[1].text).toContain('user: first');
  }, 20000);
});

describe('target session reuse', () => {
  it('reuses the previous target opencode session when switching back', async () => {
    const fake = await startFakeOpencode({ chunks: ['ok'] });
    const node = await createTestNode({
      nodeId: 'x-target-reuse',
      agents: [
        { id: 'oc-1', baseUrl: fake.url, tags: ['one'], maxConcurrency: 1 },
        { id: 'oc-2', baseUrl: fake.url, tags: ['two'], maxConcurrency: 1 },
      ],
    });
    cleanups.push(() => fake.close(), () => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');
    const session = node.sessions.createSession({ title: 'target reuse' });
    await node.sessions.sendMessage(session.id, 'first', { target: 'local:oc-1' });
    await node.sessions.waitForCompletion(session.id, 10000);
    await node.sessions.sendMessage(session.id, 'second', { target: 'local:oc-2' });
    await node.sessions.waitForCompletion(session.id, 10000);
    expect(fake.prompts[1].text).toContain('【历史对话】');
    expect(fake.prompts[1].text).toContain('user: first');
    await node.sessions.sendMessage(session.id, 'third', { target: 'local:oc-1' });
    await node.sessions.waitForCompletion(session.id, 10000);
    expect(fake.prompts[2].sessionId).toBe(fake.prompts[0].sessionId);
    expect(fake.prompts[2].text).toBe('third');
  }, 20000);
});
