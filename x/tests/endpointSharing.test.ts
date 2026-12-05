import { afterEach, describe, expect, it } from 'vitest';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor } from './helpers/testNode';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

describe('upstream endpoint sharing', () => {
  it('opens one event stream for profiles that point at the same opencode instance', async () => {
    const fake = await startFakeOpencode({ chunks: ['Hello', ' world'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-endpoint-share',
      agents: [
        { id: 'oc-a', baseUrl: fake.url, tags: ['a'], maxConcurrency: 1 },
        { id: 'oc-b', baseUrl: fake.url, tags: ['b'], maxConcurrency: 1 },
      ],
    });
    cleanups.push(() => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'event stream');

    expect(fake.eventClientCount()).toBe(1);
    const endpoints = node.pool.endpointStatus();
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0].profiles.sort()).toEqual(['oc-a', 'oc-b']);
    expect(node.pool.localCapabilities().map((entry) => entry.endpointId))
      .toEqual([endpoints[0].endpointId, endpoints[0].endpointId]);

    const session = node.sessions.createSession({ title: 'endpoint-share', tags: ['a'] });
    await node.sessions.sendMessage(session.id, 'hello', { target: 'local:oc-a' });
    await waitFor(
      () => node.sessions.getMessages(session.id).some((message) => message.role === 'assistant' && message.status === 'done'),
      10000,
      'assistant reply',
    );
    const assistant = node.sessions.getMessages(session.id)
      .filter((message) => message.role === 'assistant')
      .map((message) => message.content);
    expect(assistant).toEqual(['Hello world']);
  }, 20000);
});
