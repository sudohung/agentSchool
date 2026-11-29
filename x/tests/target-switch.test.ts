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
    expect(fake.prompts[1].text).toContain('【历史对话】');
    expect(fake.prompts[1].text).toContain('user: first');
    expect(fake.prompts[1].text).toContain('【当前消息】');
  }, 20000);
});
