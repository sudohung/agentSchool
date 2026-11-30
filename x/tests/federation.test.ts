import { afterAll, describe, expect, it } from 'vitest';
import { startFakeOpencode, type FakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor, sleep, type TestNode } from './helpers/testNode';
import { generateIdentity } from '../src/connection/crypto';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
});

async function waitForEventStream(fake: FakeOpencode): Promise<void> {
  await waitFor(() => fake.eventClientCount() > 0, 5000, 'opencode event stream');
}

describe('local execution', () => {
  it('streams a local agent reply through the session manager', async () => {
    const fake = await startFakeOpencode({ chunks: ['Hello', ' local'], reasoning: ['thinking...'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-local',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 2 }],
    });
    cleanups.push(() => node.close());
    await waitForEventStream(fake);

    const session = node.sessions.createSession({ title: 'local', tags: ['local-only'] });
    const events: string[] = [];
    node.sessions.subscribe((event) => events.push(event.type));
    const decision = await node.sessions.sendMessage(session.id, 'hello there', { tags: ['local-only'] });
    expect(decision.kind).toBe('local');
    const text = await node.sessions.waitForCompletion(session.id, 10000);
    expect(text).toBe('Hello local');
    expect(events).toContain('chunk');
    expect(events).toContain('done');
    expect(fake.prompts[0].text).toBe('hello there');
    const messages = node.sessions.getMessages(session.id);
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Hello local' });
    expect(node.sessions.getSession(session.id)?.status).toBe('done');

    await node.sessions.sendMessage(session.id, 'second turn');
    expect(await node.sessions.waitForCompletion(session.id, 10000)).toBe('Hello local');
    expect(fake.prompts).toHaveLength(2);
    expect(fake.prompts[1].sessionId).toBe(fake.prompts[0].sessionId);
  });

  it('delivers permission events and records approvals', async () => {
    const fake = await startFakeOpencode({ chunks: ['ok'], emitPermission: true, autoIdle: false });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-perm',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 1 }],
    });
    cleanups.push(() => node.close());
    await waitForEventStream(fake);

    const session = node.sessions.createSession({ title: 'perm' });
    const permission = new Promise<{ permissionId: string }>((resolve) => {
      node.sessions.subscribe((event) => {
        if (event.type === 'permission' && event.sessionId === session.id) {
          resolve(event.data as { permissionId: string });
        }
      });
    });
    await node.sessions.sendMessage(session.id, 'run', { tags: ['local-only'] });
    const payload = await permission;
    expect(payload.permissionId).toBe('perm-1');
    const pending = node.sessions.getPendingInteractions(session.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ kind: 'permission', externalId: 'perm-1', status: 'pending' });
    const resolved = await node.sessions.respondInteraction(session.id, pending[0].id, {
      kind: 'permission',
      response: 'once',
    });
    expect(resolved.status).toBe('resolved');
    expect(fake.permissions.at(-1)).toMatchObject({ permissionId: 'perm-1', response: 'once' });
    expect(node.store.interactions.listBySession(session.id)).toHaveLength(0);
  });
});

describe('federation', () => {
  it('appends a follow-up prompt while a remote turn is still running', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['remote'], autoIdle: false });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-append-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-append-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-append-a',
      identity: identityA,
      agents: [{ id: 'oc-a', baseUrl: fakeA.url, tags: ['local-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-append-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.registry.snapshot().some((entry) => entry.tags.includes('remote-only')), 8000, 'remote capability');
    await waitFor(() => fakeB.eventClientCount() > 0, 5000, 'B event stream');

    const session = nodeA.sessions.createSession({ title: 'remote append', tags: ['remote-only'] });
    await nodeA.sessions.sendMessage(session.id, 'first remote prompt');
    await fakeB.waitForPrompts(1);
    await waitFor(() => nodeA.sessions.getSession(session.id)?.status === 'running', 5000, 'A running');
    const decision = await nodeA.sessions.sendMessage(session.id, 'follow up while running', { mode: 'append' });
    expect(decision.reason).toBe('append to current turn');
    await fakeB.waitForPrompts(2);
    expect(fakeB.prompts[1].text).toBe('follow up while running');
    await nodeA.sessions.abortTurn(session.id);
  }, 20000);

  it('routes a remote permission interaction back to the owner node', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['b'], emitPermission: true, autoIdle: false });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-int-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-int-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-int-a',
      identity: identityA,
      agents: [],
      peers: [{ id: 'x-int-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.registry.snapshot().some((entry) => entry.tags.includes('remote-only')), 8000, 'remote capability');
    await waitFor(() => fakeB.eventClientCount() > 0, 5000, 'B event stream');
    const session = nodeA.sessions.createSession({ title: 'remote permission', tags: ['remote-only'] });
    await nodeA.sessions.sendMessage(session.id, 'ask permission');
    await waitFor(() => nodeA.sessions.getPendingInteractions(session.id).length === 1, 8000, 'remote interaction');
    const interaction = nodeA.sessions.getPendingInteractions(session.id)[0];
    expect(interaction).toMatchObject({ kind: 'permission', source: 'peer', status: 'pending' });
    await nodeA.sessions.respondInteraction(session.id, interaction.id, { kind: 'permission', response: 'once' });
    await waitFor(() => fakeB.permissions.length === 1, 5000, 'remote permission reply');
    await waitFor(() => nodeA.sessions.getPendingInteractions(session.id).length === 0, 5000, 'remote interaction resolved');
    const inbound = nodeB.sessions.listSessions('peer')[0];
    expect(inbound).toBeTruthy();
    expect(nodeB.store.turns.listBySession(inbound.id).length).toBeGreaterThan(0);
    expect(await nodeB.sessions.deleteSession(inbound.id)).toBe(true);
    await waitFor(() => fakeB.aborted.length === 1, 5000, 'inbound execution aborted');
    expect(nodeB.sessions.getSession(inbound.id)).toBeUndefined();
  }, 20000);

  it('forwards a session from node A to node B and streams the reply back', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['local reply'] });
    const fakeB = await startFakeOpencode({ chunks: ['Hello ', 'remote ', 'world'] });
    cleanups.push(() => fakeA.close(), () => fakeB.close());

    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);

    const nodeB = await createTestNode({
      nodeId: 'x-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 2 }],
      peers: [
        {
          id: 'x-a',
          url: 'ws://127.0.0.1:1/peer',
          publicKey: identityA.publicKey,
          direction: 'inbound',
          enabled: true,
        },
      ],
    });
    cleanups.push(() => nodeB.close());

    const nodeA = await createTestNode({
      nodeId: 'x-a',
      identity: identityA,
      agents: [{ id: 'oc-a', baseUrl: fakeA.url, tags: ['local-only'], maxConcurrency: 2 }],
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

    await waitForEventStream(fakeA);
    await waitForEventStream(fakeB);
    await waitFor(() => nodeA.peers.isActive('x-b'), 8000, 'A->B link');
    await waitFor(
      () => nodeA.registry.snapshot().some((entry) => entry.source === 'peer' && entry.tags.includes('remote-only')),
      8000,
      'B capabilities on A',
    );
    expect(nodeA.peers.isReady('x-b')).toBe(true);
    expect(nodeB.peers.isReady('x-a')).toBe(true);
    expect(nodeA.peers.getDescriptor('x-b')?.id).toBe('x-b');
    expect(nodeB.peers.getDescriptor('x-a')?.id).toBe('x-a');
    expect(nodeA.peers.getDescriptor('x-b')?.tags).toContain('remote-only');
    expect(nodeB.peers.getDescriptor('x-a')?.tags).toContain('local-only');
    expect(nodeA.store.descriptors.get('x-b')?.hash).toBeTruthy();
    expect(nodeA.peers.getProtocol('x-b')).toBe(2);
    expect(nodeB.peers.getProtocol('x-a')).toBe(2);
    expect(nodeA.peers.getEpoch('x-b')).toBeTruthy();
    expect(nodeA.peers.getEpoch('x-b')).toBe(nodeB.peers.getEpoch('x-a'));
    expect(nodeA.peers.getFeatures('x-b')).toEqual(expect.arrayContaining(['ack', 'resume', 'close', 'batch', 'msgpack']));

    const localSession = nodeA.sessions.createSession({ title: 'local-only-session' });
    nodeB.peers.sendTo('x-a', 'done', {
      sessionId: localSession.id,
      turnId: 'evil-turn',
      seq: 1,
      text: 'injected by peer',
    });
    nodeB.peers.sendTo('x-a', 'cancel', { sessionId: localSession.id });
    await sleep(150);
    expect(nodeA.sessions.getSession(localSession.id)?.status).not.toBe('cancelled');
    expect(nodeA.sessions.getMessages(localSession.id).some((message) => message.content.includes('injected'))).toBe(false);

    const session = nodeA.sessions.createSession({ title: 'remote task', tags: ['remote-only'] });
    const chunks: string[] = [];
    nodeA.sessions.subscribe((event) => {
      if (event.type === 'chunk' && event.sessionId === session.id) {
        chunks.push((event.data as { text: string }).text);
      }
    });

    const decision = await nodeA.sessions.sendMessage(session.id, 'please do remote work', { tags: ['remote-only'] });
    expect(decision.kind).toBe('peer');
    expect(decision.peerId).toBe('x-b');

    const text = await nodeA.sessions.waitForCompletion(session.id, 15000);
    expect(text).toBe('Hello remote world');
    expect(chunks.join('')).toBe('Hello remote world');
    await fakeB.waitForPrompts(1);
    expect(fakeB.prompts[0].text).toContain('please do remote work');
    expect(fakeA.prompts).toHaveLength(0);
    expect(nodeA.sessions.getSession(session.id)?.status).toBe('done');
    const messages = nodeA.sessions.getMessages(session.id);
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Hello remote world' });
    await waitFor(() => nodeB.store.outbox.listPending('x-a').length === 0, 5000, 'outbox acked');
    await waitFor(
      () => nodeA.store.outbox.listBySession('x-b', session.id).every((row) => row.status === 'acked'),
      5000,
      'A outbound open/prompt acked',
    );
    const aOutbox = nodeA.store.outbox.listBySession('x-b', session.id);
    expect(aOutbox.map((row) => row.type)).toEqual(expect.arrayContaining(['session.open', 'prompt']));
    expect(aOutbox.every((row) => row.status === 'acked')).toBe(true);
    const outboxTypes = nodeB.store.outbox.listBySession('x-a', session.id).map((row) => row.type);
    expect(outboxTypes).toContain('chunk.batch');
    expect(outboxTypes).not.toContain('chunk');

    const inbound = nodeB.sessions.listSessions('peer').find((entry) => entry.remoteSessionId === session.id);
    expect(inbound).toBeTruthy();
    expect(inbound?.channel).toBe('peer');
    await expect(nodeB.sessions.sendMessage(inbound!.id, 'not a manual reply', { target: 'peer:x-a' })).rejects.toThrow(
      /REMOTE_SESSION_USE_MANUAL_REPLY/,
    );
    const beforeA = nodeA.sessions.listSessions(undefined, 1000).length;
    await nodeB.sessions.replyRemoteSession(inbound!.id, 'manual answer from B');
    await waitFor(
      () => nodeA.sessions.getMessages(session.id).some((message) => message.role === 'peer' && message.content === 'manual answer from B'),
      5000,
      'A received manual reply',
    );
    expect(nodeA.sessions.listSessions(undefined, 1000).length).toBe(beforeA);
    expect(nodeB.sessions.getMessages(inbound!.id).some((message) => message.content === 'manual answer from B')).toBe(true);
    await waitFor(() => nodeB.store.outbox.listPending('x-a').length === 0, 5000, 'manual reply acked');

    const replaySession = nodeA.sessions.createSession({ title: 'replay' });
    nodeA.store.sessions.update(replaySession.id, { peerId: 'x-b', status: 'running', channel: 'web' });
    nodeB.store.outbox.add({
      peerId: 'x-a',
      sessionId: replaySession.id,
      turnId: 'replay-turn',
      seq: 1,
      type: 'chunk',
      payload: { sessionId: replaySession.id, turnId: 'replay-turn', seq: 1, kind: 'text', text: 'replayed' },
    });
    nodeB.sessions.onPeerActive('x-a');
    await waitFor(() => nodeB.store.outbox.listPending('x-a').length === 0, 8000, 'replayed outbox acked');

    await nodeA.sessions.sendMessage(session.id, 'second remote turn');
    expect(await nodeA.sessions.waitForCompletion(session.id, 15000)).toBe('Hello remote world');
    await fakeB.waitForPrompts(2);
    expect(fakeB.prompts[1].sessionId).toBe(fakeB.prompts[0].sessionId);
    expect(fakeA.prompts).toHaveLength(0);

    await nodeA.sessions.deleteSession(session.id);
    await waitFor(
      () => nodeB.sessions.getSession(`x-a~${session.id}`)?.status === 'frozen',
      5000,
      'remote session frozen',
    );
    await expect(nodeB.sessions.replyRemoteSession(inbound!.id, 'should be blocked')).rejects.toThrow(/FROZEN/);
    expect(await nodeB.sessions.deleteSession(inbound!.id)).toBe(true);
    expect(nodeB.sessions.getSession(inbound!.id)).toBeUndefined();
  }, 30000);

  it('reopens a remote session after cancel by reusing the persisted agent session', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['b'] });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-cancel-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-cancel-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-cancel-a',
      identity: identityA,
      agents: [],
      peers: [{ id: 'x-cancel-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.registry.snapshot().some((entry) => entry.tags.includes('remote-only')), 8000, 'remote capability');
    await waitFor(() => fakeB.eventClientCount() > 0, 5000, 'B event stream');
    const session = nodeA.sessions.createSession({ title: 'cancel reopen', tags: ['remote-only'] });
    await nodeA.sessions.sendMessage(session.id, 'first');
    expect(await nodeA.sessions.waitForCompletion(session.id, 10000)).toBe('b');
    const firstRemote = nodeA.sessions.getSession(session.id)?.remoteSessionId;
    await nodeA.sessions.cancel(session.id);
    await waitFor(() => nodeA.sessions.getSession(session.id)?.status === 'cancelled', 3000, 'local cancelled');
    expect(nodeA.store.outbox.listPending('x-cancel-b')).toEqual([]);
    await nodeA.sessions.sendMessage(session.id, 'second');
    expect(await nodeA.sessions.waitForCompletion(session.id, 10000)).toBe('b');
    await fakeB.waitForPrompts(2);
    expect(fakeB.prompts).toHaveLength(2);
    expect(nodeA.sessions.getSession(session.id)?.remoteSessionId).toBe(firstRemote);
  }, 30000);

  it('appends a follow-up to the active remote turn', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['b'], autoIdle: false });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-append-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-append-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-append-a',
      identity: identityA,
      agents: [],
      peers: [{ id: 'x-append-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.registry.snapshot().some((entry) => entry.tags.includes('remote-only')), 8000, 'remote capability');
    await waitFor(() => fakeB.eventClientCount() > 0, 5000, 'B event stream');
    const session = nodeA.sessions.createSession({ title: 'remote append', tags: ['remote-only'] });
    await nodeA.sessions.sendMessage(session.id, 'first');
    await fakeB.waitForPrompts(1);
    const turnsBefore = nodeA.store.turns.listBySession(session.id).length;
    const decision = await nodeA.sessions.sendMessage(session.id, 'follow up', { mode: 'append' });
    expect(decision.reason).toBe('append to current turn');
    await fakeB.waitForPrompts(2, 5000);
    expect(fakeB.prompts[1].sessionId).toBe(fakeB.prompts[0].sessionId);
    expect(nodeA.store.turns.listBySession(session.id)).toHaveLength(turnsBefore);
  }, 20000);

  it('times out an unresponsive remote turn and unlocks the queue', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['b'], autoIdle: false });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-timeout-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-timeout-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-timeout-a',
      identity: identityA,
      agents: [],
      executionTimeoutMs: 300,
      peers: [{ id: 'x-timeout-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.registry.snapshot().some((entry) => entry.tags.includes('remote-only')), 8000, 'remote capability');
    await waitFor(() => fakeB.eventClientCount() > 0, 5000, 'B event stream');
    const session = nodeA.sessions.createSession({ title: 'remote timeout', tags: ['remote-only'] });
    await nodeA.sessions.sendMessage(session.id, 'first');
    await waitFor(() => nodeA.sessions.getSession(session.id)?.status === 'error', 3000, 'remote timeout');
    await nodeA.sessions.sendMessage(session.id, 'second');
    await fakeB.waitForPrompts(2, 5000);
    expect(fakeB.prompts).toHaveLength(2);
  }, 20000);

  it('aborts a remote turn while keeping the remote binding', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['b'], autoIdle: false });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-abort-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-abort-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-abort-a',
      identity: identityA,
      agents: [],
      peers: [{ id: 'x-abort-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.registry.snapshot().some((entry) => entry.tags.includes('remote-only')), 8000, 'remote capability');
    await waitFor(() => fakeB.eventClientCount() > 0, 5000, 'B event stream');
    const session = nodeA.sessions.createSession({ title: 'abort turn', tags: ['remote-only'] });
    await nodeA.sessions.sendMessage(session.id, 'first');
    await fakeB.waitForPrompts(1);
    const firstRemote = nodeA.sessions.getSession(session.id)?.remoteSessionId;
    const aborting = nodeA.sessions.abortTurn(session.id);
    const next = nodeA.sessions.sendMessage(session.id, 'second');
    await Promise.all([aborting, next]);
    await waitFor(() => fakeB.aborted.length === 1, 5000, 'remote turn aborted');
    await fakeB.waitForPrompts(2);
    expect(nodeA.sessions.getSession(session.id)?.remoteSessionId).toBe(firstRemote);
    expect(fakeB.prompts).toHaveLength(2);
  }, 30000);

  it('reuses a persisted inbound agent session after an X restart', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['remote'] });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-restart-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-restart-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-restart-a',
      identity: identityA,
      agents: [{ id: 'oc-a', baseUrl: fakeA.url, tags: ['local-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-restart-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.peers.isActive('x-restart-b'), 8000, 'link');
    await waitFor(
      () => nodeB.registry.local().some((entry) => entry.tags.includes('remote-only') && entry.status !== 'down'),
      5000,
      'B agent ready',
    );
    await waitFor(
      () => nodeB.pool.listProfiles().some((profile) => profile.tags.includes('remote-only') && profile.healthy === true),
      5000,
      'B agent healthy',
    );
    await waitForEventStream(fakeB);
    let healthy = false;
    for (let attempt = 0; attempt < 5 && !healthy; attempt += 1) {
      healthy = await nodeB.pool.testProfile('oc-b');
      if (!healthy) await sleep(100);
    }
    expect(healthy).toBe(true);

    const localId = 'x-restart-a~restart-session';
    nodeB.store.sessions.create({
      id: localId,
      ownerNode: 'x-restart-a',
      peerId: 'x-restart-a',
      remoteSessionId: 'restart-session',
      title: 'restart',
      channel: 'peer',
      externalRef: 'x-restart-a:restart-session',
      status: 'done',
      profileId: 'oc-b',
      provider: 'opencode',
      agentSessionId: 'oc-existing-session',
    });

    await nodeB.sessions.handlePeerEnvelope(
      {
        v: 2,
        id: 'restart-open',
        type: 'session.open',
        ts: Date.now(),
        from: 'x-restart-a',
        to: 'x-restart-b',
        traceId: 'restart',
        epoch: nodeB.peers.getEpoch('x-restart-a'),
        payload: {
          sessionId: 'restart-session',
          openId: 'restart-open-id',
          context: [{ role: 'user', content: 'old context' }],
          budgetTokens: 100,
          tags: ['remote-only'],
          origin: 'x-restart-b',
          depth: 0,
        },
      },
      'x-restart-a',
    );

    const accepted = JSON.parse(nodeB.store.inbox.get('x-restart-a', 'session.open', 'restart-open-id') ?? '{}');
    expect(accepted.remoteSessionId).toBe('oc-existing-session');
    expect(nodeB.store.sessions.get(localId)?.agentSessionId).toBe('oc-existing-session');

    await nodeB.sessions.handlePeerEnvelope(
      {
        v: 2,
        id: 'restart-prompt',
        type: 'prompt',
        ts: Date.now(),
        from: 'x-restart-a',
        to: 'x-restart-b',
        traceId: 'restart',
        epoch: nodeB.peers.getEpoch('x-restart-a'),
        payload: {
          sessionId: 'restart-session',
          text: 'follow-up',
          promptId: 'restart-prompt-id',
          turnId: 'restart-turn',
          origin: 'x-restart-b',
          depth: 0,
        },
      },
      'x-restart-a',
    );
    await fakeB.waitForPrompts(1, 5000);
    expect(fakeB.prompts[0]).toMatchObject({ sessionId: 'oc-existing-session', text: 'follow-up' });
  }, 25000);

  it('rejects an inbound session that exceeds call depth', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['b'] });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-a',
      identity: identityA,
      agents: [{ id: 'oc-a', baseUrl: fakeA.url, tags: ['local-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.peers.isActive('x-b'), 8000, 'link');
    await nodeB.sessions.handlePeerEnvelope(
      {
        v: 2,
        id: 'loop-open',
        type: 'session.open',
        ts: Date.now(),
        from: 'x-a',
        to: 'x-b',
        traceId: 'loop',
        epoch: nodeB.peers.getEpoch('x-a'),
        payload: {
          sessionId: 'loop-session',
          openId: 'loop-open-id',
          context: [],
          budgetTokens: 100,
          tags: ['remote-only'],
          origin: 'x-b',
          depth: 3,
        },
      },
      'x-a',
    );
    await sleep(200);
    expect(nodeB.sessions.getSession('x-a~loop-session')).toBeUndefined();
  }, 25000);

  it('rejects inbound sessions blocked by peer policy', async () => {
    const fakeA = await startFakeOpencode({ chunks: ['a'] });
    const fakeB = await startFakeOpencode({ chunks: ['b'] });
    cleanups.push(() => fakeA.close(), () => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 1 }],
      peers: [
        {
          id: 'x-a',
          url: 'ws://127.0.0.1:1/peer',
          publicKey: identityA.publicKey,
          direction: 'inbound',
          enabled: true,
          policy: { allowedTags: ['blocked-only'] },
        },
      ],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-a',
      identity: identityA,
      agents: [{ id: 'oc-a', baseUrl: fakeA.url, tags: ['local-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.peers.isActive('x-b'), 8000, 'link');
    await waitFor(
      () => nodeA.registry.snapshot().some((entry) => entry.source === 'peer' && entry.tags.includes('remote-only')),
      8000,
      'capabilities',
    );
    const session = nodeA.sessions.createSession({ title: 'blocked', tags: ['remote-only'] });
    await nodeA.sessions.sendMessage(session.id, 'do it', { tags: ['remote-only'] });
    await waitFor(() => nodeA.sessions.getSession(session.id)?.status === 'error', 8000, 'policy rejection');
    expect(fakeB.prompts).toHaveLength(0);
  }, 25000);

  it('rejects a peer whose public key does not match the pinned fingerprint', async () => {
    const fakeB = await startFakeOpencode({ chunks: ['x'] });
    cleanups.push(() => fakeB.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const wrongKey = generateIdentity(1024);

    const nodeB = await createTestNode({
      nodeId: 'x-b',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fakeB.url, tags: ['remote-only'], maxConcurrency: 1 }],
      peers: [{ id: 'x-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());

    const nodeA = await createTestNode({
      nodeId: 'x-a',
      identity: identityA,
      agents: [{ id: 'oc-a', baseUrl: fakeB.url, tags: ['local-only'], maxConcurrency: 1 }],
      peers: [
        {
          id: 'x-b',
          url: `ws://127.0.0.1:${nodeB.port}/peer`,
          publicKey: wrongKey.publicKey,
          direction: 'outbound',
          enabled: true,
        },
      ],
    });
    cleanups.push(() => nodeA.close());

    await sleep(1200);
    expect(nodeA.peers.isActive('x-b')).toBe(false);
    expect(nodeB.peers.isActive('x-a')).toBe(false);
  }, 20000);
});
