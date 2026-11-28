import { afterAll, describe, expect, it } from 'vitest';
import { createTestNode, waitFor, sleep } from './helpers/testNode';
import { generateIdentity } from '../src/connection/crypto';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
});

describe('peer PSK handshake', () => {
  it('connects when both sides have the same PSK', async () => {
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-psk-b',
      identity: identityB,
      agents: [],
      peerPsk: 'shared-secret',
      peerPskId: 'p1',
      peers: [{ id: 'x-psk-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-psk-a',
      identity: identityA,
      agents: [],
      peerPsk: 'shared-secret',
      peerPskId: 'p1',
      peers: [{ id: 'x-psk-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.peers.isActive('x-psk-b'), 8000, 'PSK link active');
    expect(nodeA.peers.isReady('x-psk-b')).toBe(true);
  });

  it('does not connect with different PSKs', async () => {
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-psk-b2',
      identity: identityB,
      agents: [],
      peerPsk: 'secret-b',
      peerPskId: 'p1',
      peers: [{ id: 'x-psk-a2', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-psk-a2',
      identity: identityA,
      agents: [],
      peerPsk: 'secret-a',
      peerPskId: 'p1',
      peers: [{ id: 'x-psk-b2', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await sleep(500);
    expect(nodeA.peers.isActive('x-psk-b2')).toBe(false);
  });
});
