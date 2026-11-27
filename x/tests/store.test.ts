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

  it('tracks pending events until delivered', () => {
    const id = store.pending.add({ sessionId: 's', seq: 1, payload: { a: 1 } });
    expect(store.pending.listPending('s')).toHaveLength(1);
    store.pending.markDelivered(id);
    expect(store.pending.listPending('s')).toHaveLength(0);
  });
});
