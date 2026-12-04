import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, closeDatabase, type Database } from '../src/store/db';
import { Store } from '../src/store/dao';

describe('store', () => {
  let db: Database;
  let store: Store;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
  });

  afterEach(() => closeDatabase(db));

  it('upserts peers and tracks status', () => {
    store.peers.upsert({ id: 'x-b', baseUrl: 'ws://b/peer', publicKeyFp: 'fp', status: 'unknown', lastSeen: 0 });
    store.peers.setStatus('x-b', 'active', 123);
    const peer = store.peers.get('x-b');
    expect(peer).toMatchObject({ id: 'x-b', status: 'active', lastSeen: 123 });
    expect(store.peers.list()).toHaveLength(1);
  });

  it('replaces local and remote capabilities independently', () => {
    store.capabilities.replaceSource('local', [
      { agentId: 'oc-1', instanceId: 'oc-1', tags: ['a'], maxConcurrency: 1, status: 'healthy', source: 'local', version: 1 },
    ]);
    store.capabilities.replaceSource(
      'peer',
      [{ agentId: 'oc-9', instanceId: 'oc-9', tags: ['b'], maxConcurrency: 2, status: 'healthy', source: 'peer', peerId: 'x-b', version: 2 }],
      'x-b',
    );
    expect(store.capabilities.list()).toHaveLength(2);
    store.capabilities.replaceSource(
      'peer',
      [{ agentId: 'oc-10', instanceId: 'oc-10', tags: ['c'], maxConcurrency: 2, status: 'healthy', source: 'peer', peerId: 'x-b', version: 3 }],
      'x-b',
    );
    const peers = store.capabilities.list().filter((c) => c.source === 'peer');
    expect(peers).toHaveLength(1);
    expect(peers[0].agentId).toBe('oc-10');
    store.capabilities.removePeer('x-b');
    expect(store.capabilities.list().filter((c) => c.source === 'peer')).toHaveLength(0);
  });

  it('creates sessions with channel and external reference', () => {
    const session = store.sessions.create({
      ownerNode: 'x-a',
      title: 't',
      tags: ['x'],
      status: 'routing',
      channel: 'feishu',
      externalRef: 'bot:chat',
      profileId: 'p1',
      origin: 'x-a',
      depth: 1,
    });
    expect(store.sessions.findByExternalRef('feishu', 'bot:chat')?.id).toBe(session.id);
    store.sessions.update(session.id, { agentSessionId: 'oc-s', provider: 'custom', queueState: 'running' });
    const updated = store.sessions.get(session.id)!;
    expect(updated.channel).toBe('feishu');
    expect(updated.agentSessionId).toBe('oc-s');
    expect(updated.provider).toBe('custom');
    expect(updated.queueState).toBe('running');
  });

  it('creates sessions and updates them', () => {
    const session = store.sessions.create({ ownerNode: 'x-a', title: 't', tags: ['x'], status: 'routing' });
    expect(store.sessions.get(session.id)?.status).toBe('routing');
    store.sessions.update(session.id, { status: 'done', peerId: 'x-b', remoteSessionId: 'r1' });
    const updated = store.sessions.get(session.id)!;
    expect(updated.status).toBe('done');
    expect(updated.peerId).toBe('x-b');
    expect(updated.tags).toEqual(['x']);
    expect(store.sessions.list()).toHaveLength(1);
  });

  it('appends messages with increasing sequence numbers', () => {
    const session = store.sessions.create({ ownerNode: 'x-a' });
    const first = store.messages.append({ sessionId: session.id, role: 'user', content: 'hi', traceId: 't' });
    const second = store.messages.append({ sessionId: session.id, role: 'assistant', content: 'hello', traceId: 't' });
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(store.messages.list(session.id).map((m) => m.content)).toEqual(['hi', 'hello']);
  });

  it('orders display messages by turn start and final update time', async () => {
    const session = store.sessions.create({ ownerNode: 'x-a' });
    const first = store.turns.create({ id: 'turn-1', sessionId: session.id });
    store.messages.append({ sessionId: session.id, role: 'user', content: 'u1', traceId: 't', turnId: first.id });
    const assistant = store.messages.append({ sessionId: session.id, role: 'assistant', content: 'a1', traceId: 't', turnId: first.id, status: 'streaming' });
    store.messages.append({ sessionId: session.id, role: 'user', content: 'u2', traceId: 't', turnId: first.id });
    await new Promise((resolve) => setTimeout(resolve, 2));
    store.messages.updateContent(assistant.id, { status: 'done' });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const second = store.turns.create({ id: 'turn-2', sessionId: session.id });
    store.messages.append({ sessionId: session.id, role: 'user', content: 'u3', traceId: 't', turnId: second.id });
    const secondAssistant = store.messages.append({ sessionId: session.id, role: 'assistant', content: 'a2', traceId: 't', turnId: second.id });
    await new Promise((resolve) => setTimeout(resolve, 2));
    store.messages.updateContent(secondAssistant.id, { status: 'done' });

    expect(store.messages.list(session.id).map((message) => message.content)).toEqual(['u1', 'a1', 'u2', 'u3', 'a2']);
    expect(store.messages.listForDisplay(session.id).map((message) => message.content)).toEqual(['u1', 'u2', 'a1', 'u3', 'a2']);
  });

  it('keeps assistant after a later appended user message in the same turn', async () => {
    const session = store.sessions.create({ ownerNode: 'x-a' });
    const turn = store.turns.create({ id: 'turn-final-before-append', sessionId: session.id });
    store.messages.append({ sessionId: session.id, role: 'user', content: 'u1', traceId: 't', turnId: turn.id });
    store.messages.append({ sessionId: session.id, role: 'assistant', content: 'a1', traceId: 't', turnId: turn.id, status: 'done' });
    await new Promise((resolve) => setTimeout(resolve, 2));
    store.messages.append({ sessionId: session.id, role: 'user', content: 'u2', traceId: 't', turnId: turn.id });
    expect(store.messages.listForDisplay(session.id).map((message) => message.content)).toEqual(['u1', 'u2', 'a1']);
  });

  it('keeps the longest turn output and clears parts only explicitly', () => {
    store.turnOutputs.upsertPart({
      sessionId: 's1',
      turnId: 'turn-output',
      messageId: 'turn',
      partId: 'aggregate',
      kind: 'text',
      ordinal: 1,
      text: 'long full answer',
      status: 'done',
    });
    store.turnOutputs.finalize({ sessionId: 's1', turnId: 'turn-output', text: 'long full answer', status: 'done' });
    store.turnOutputs.finalize({ sessionId: 's1', turnId: 'turn-output', text: 'short', status: 'done' });
    expect(store.turnOutputs.get('turn-output')?.text).toBe('long full answer');
    expect(store.turnOutputs.listParts('turn-output')[0].text).toBe('long full answer');
    store.turnOutputs.clearParts('turn-output', 123);
    expect(store.turnOutputs.get('turn-output')?.partsClearedAt).toBe(123);
    expect(store.turnOutputs.listParts('turn-output')[0].text).toBeUndefined();
  });

  it('returns full agent identity on display messages', () => {
    const session = store.sessions.create({ ownerNode: 'x-a' });
    const turn = store.turns.create({
      id: 'turn-agent',
      sessionId: session.id,
      agentId: 'main',
      agentKey: 'peer:x-a/inst-main/main',
      agentScope: 'peer',
      agentInstanceId: 'inst-main',
      agentPeerId: 'x-a',
      agentPeerName: 'x-a',
    });
    store.messages.append({ sessionId: session.id, role: 'assistant', content: 'hello', traceId: 't', turnId: turn.id });
    expect(store.messages.listForDisplay(session.id)[0].agent).toEqual({
      key: 'peer:x-a/inst-main/main',
      scope: 'peer',
      agentId: 'main',
      instanceId: 'inst-main',
      peerId: 'x-a',
      peerName: 'x-a',
    });
  });

  it('stores turns, outbox, inbound seq and pending interactions', () => {
    const session = store.sessions.create({ ownerNode: 'x-b', channel: 'peer', peerId: 'x-a' });
    store.turns.create({ id: 'turn-1', sessionId: session.id, promptId: 'p1' });
    store.turns.update('turn-1', { status: 'done', finishedAt: 123 });
    expect(store.turns.get('turn-1')?.status).toBe('done');

    store.outbox.add({ peerId: 'x-a', sessionId: session.id, turnId: 'turn-1', seq: 1, type: 'chunk', payload: { a: 1 } });
    expect(store.outbox.listPending('x-a')).toHaveLength(1);
    store.outbox.markAcked('x-a', session.id, 'turn-1', 1);
    expect(store.outbox.listPending('x-a')).toHaveLength(0);

    expect(store.inboundSeq.accept('x-a', session.id, 'turn-1', 1)).toBe(true);
    expect(store.inboundSeq.accept('x-a', session.id, 'turn-1', 1)).toBe(false);
    expect(store.inboundSeq.lastSeq('x-a', session.id, 'turn-1')).toBe(1);
    expect(store.inboundSeq.accept('x-a', session.id, 'legacy', 0)).toBe(true);

    const interactionId = store.interactions.add({
      sessionId: session.id,
      channel: 'peer',
      kind: 'question',
      externalId: 'q1',
      payload: { text: 'which?' },
    });
    expect(store.interactions.add({
      sessionId: session.id,
      channel: 'peer',
      kind: 'question',
      externalId: 'q1',
      payload: { text: 'which?' },
    })).toBe(interactionId);
    expect(store.interactions.listBySession(session.id)).toHaveLength(1);
    store.interactions.resolve(session.id, 'question', 'q1');
    expect(store.interactions.listBySession(session.id)).toHaveLength(0);

    store.capabilities.replaceSource('peer', [
      { agentId: 'oc-1', instanceId: 'i-1', tags: ['java'], maxConcurrency: 1, status: 'healthy', source: 'peer', peerId: 'x-a', version: 1 },
      { agentId: 'oc-1', instanceId: 'i-1', tags: ['java'], maxConcurrency: 1, status: 'healthy', source: 'peer', peerId: 'x-a', version: 1 },
    ], 'x-a');
    expect(store.capabilities.list().filter((entry) => entry.peerId === 'x-a')).toHaveLength(1);
  });

  it('returns complete turns when message pages are cut by seq', () => {
    const session = store.sessions.create({ ownerNode: 'x-test', title: 'turn pages' });
    store.turns.create({ id: 'turn-a', sessionId: session.id, status: 'done' });
    store.db.prepare('UPDATE turns SET started_at=? WHERE id=?').run(1000, 'turn-a');
    // assistant 的 seq 在流式开始时分配，早于同 turn 内后续追加的 user 消息；
    // 但展示顺序要求 assistant 在本 turn 的用户消息之后。
    store.messages.append({ sessionId: session.id, role: 'assistant', content: 'assistant A', traceId: 't1', turnId: 'turn-a', status: 'done' });
    store.messages.append({ sessionId: session.id, role: 'user', content: 'append A2', traceId: 't2', turnId: 'turn-a' });
    store.messages.append({ sessionId: session.id, role: 'user', content: 'append A3', traceId: 't3', turnId: 'turn-a' });
    store.turns.create({ id: 'turn-b', sessionId: session.id, status: 'done' });
    store.db.prepare('UPDATE turns SET started_at=? WHERE id=?').run(2000, 'turn-b');
    store.messages.append({ sessionId: session.id, role: 'user', content: 'user B', traceId: 't4', turnId: 'turn-b' });
    store.messages.append({ sessionId: session.id, role: 'assistant', content: 'assistant B', traceId: 't5', turnId: 'turn-b' });

    const page = store.messages.listPage(session.id, 3);
    expect(page.messages.map((message) => message.content)).toEqual([
      'append A2',
      'append A3',
      'assistant A',
      'user B',
      'assistant B',
    ]);
    expect(page.hasMore).toBe(false);
  });

  it('tracks pending events until delivered', () => {
    const id = store.pending.add({ sessionId: 's', seq: 1, payload: { a: 1 } });
    expect(store.pending.listPending('s')).toHaveLength(1);
    store.pending.markDelivered(id);
    expect(store.pending.listPending('s')).toHaveLength(0);
  });
});
