import { afterAll, describe, expect, it } from 'vitest';
import { createTestNode, waitFor, sleep } from './helpers/testNode';
import { generateIdentity } from '../src/connection/crypto';
import { startFakeOpencode } from './helpers/fakeOpencode';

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
    await waitFor(() => nodeA.peers.isReady('x-psk-b'), 8000, 'PSK link ready');
  });

  it('negotiates encrypted business frames when enabled', async () => {
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-frame-b',
      identity: identityB,
      agents: [],
      peerFrameEncryption: 'preferred',
      peers: [{ id: 'x-frame-a', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-frame-a',
      identity: identityA,
      agents: [],
      peerFrameEncryption: 'preferred',
      peers: [{ id: 'x-frame-b', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.peers.isReady('x-frame-b'), 8000, 'secure-frame link ready');
    expect(nodeA.peers.getFeatures('x-frame-b')).toContain('secure-frame');
    expect(nodeB.peers.getFeatures('x-frame-a')).toContain('secure-frame');
  });

  it('transfers chunks over secure frames', async () => {
    const fake = await startFakeOpencode({ chunks: ['secure ', 'chunk'] });
    cleanups.push(() => fake.close());
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-frame-b3',
      identity: identityB,
      agents: [{ id: 'oc-b', baseUrl: fake.url, tags: ['secure-only'], maxConcurrency: 1 }],
      peerFrameEncryption: 'preferred',
      peers: [{ id: 'x-frame-a3', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-frame-a3',
      identity: identityA,
      agents: [],
      peerFrameEncryption: 'preferred',
      peers: [{ id: 'x-frame-b3', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await waitFor(() => nodeA.peers.isReady('x-frame-b3'), 8000, 'secure-frame link ready');
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'opencode event stream');
    await waitFor(
      () => nodeA.registry.snapshot().some((entry) => entry.source === 'peer' && entry.tags.includes('secure-only')),
      8000,
      'remote capability',
    );
    const session = nodeA.sessions.createSession({ title: 'secure transfer', tags: ['secure-only'] });
    const decision = await nodeA.sessions.sendMessage(session.id, 'run secure');
    expect(decision.kind).toBe('peer');
    expect(await nodeA.sessions.waitForCompletion(session.id, 10000)).toBe('secure chunk');
  });

  it('rejects a plaintext peer when required', async () => {
    const identityA = generateIdentity(1024);
    const identityB = generateIdentity(1024);
    const nodeB = await createTestNode({
      nodeId: 'x-frame-b4',
      identity: identityB,
      agents: [],
      peerFrameEncryption: 'off',
      peers: [{ id: 'x-frame-a4', url: 'ws://127.0.0.1:1/peer', publicKey: identityA.publicKey, direction: 'inbound', enabled: true }],
    });
    cleanups.push(() => nodeB.close());
    const nodeA = await createTestNode({
      nodeId: 'x-frame-a4',
      identity: identityA,
      agents: [],
      peerFrameEncryption: 'required',
      peers: [{ id: 'x-frame-b4', url: `ws://127.0.0.1:${nodeB.port}/peer`, publicKey: identityB.publicKey, direction: 'outbound', enabled: true }],
    });
    cleanups.push(() => nodeA.close());
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(nodeA.peers.isReady('x-frame-b4')).toBe(false);
    expect(nodeB.peers.isReady('x-frame-a4')).toBe(false);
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
