import { describe, expect, it } from 'vitest';
import { generateIdentity, seal } from '../src/connection/crypto';
import { InitiatorHandshake, ResponderHandshake } from '../src/connection/handshake';
import { NonceStore } from '../src/connection/nonceStore';
import { PROTOCOL_VERSION } from '../src/protocol/types';

function setup(pinnedForResponder?: { publicKey: string }) {
  const a = generateIdentity(1024);
  const b = generateIdentity(1024);
  const store = new NonceStore();
  const initiator = new InitiatorHandshake(a, b.publicKey);
  const responder = new ResponderHandshake(b, (pinnedForResponder ?? a).publicKey, store);
  return { a, b, store, initiator, responder };
}

describe('handshake', () => {
  it('completes a mutual challenge-response', () => {
    const { a, b, initiator, responder } = setup();
    const hello = { ...initiator.hello(), nodeId: 'x-a' };
    const challenge = responder.handleHello(hello, 'x-a');
    const auth = initiator.handleChallenge(challenge);
    const reply = responder.handleAuth(auth, 'x-a');
    const result = initiator.handleAuthOk(reply);
    expect(result.peerFingerprint).toBe(b.fingerprint);
    expect(result.peerPublicKey).toBe(b.publicKey);
    // sanity: pubkeys differ
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it('rejects replayed nonces', () => {
    const { initiator, responder } = setup();
    const challenge = responder.handleHello({ ...initiator.hello(), nodeId: 'x-a' }, 'x-a');
    const auth = initiator.handleChallenge(challenge);
    responder.handleAuth(auth, 'x-a');
    expect(() => responder.handleAuth(auth, 'x-a')).toThrow(/nonce/);
  });

  it('rejects a peer public key that does not match the pinned fingerprint', () => {
    const mystery = generateIdentity(1024);
    const { initiator, responder } = setup(mystery);
    const challenge = responder.handleHello({ ...initiator.hello(), nodeId: 'x-a' }, 'x-a');
    const auth = initiator.handleChallenge(challenge);
    expect(() => responder.handleAuth(auth, 'x-a')).toThrow(/fingerprint/);
  });

  it('rejects protocol and peer mismatches', () => {
    const { initiator, responder } = setup();
    expect(() =>
      responder.handleHello({ nodeId: 'x-b', protocol: PROTOCOL_VERSION }, 'x-a'),
    ).toThrow(/does not match/);
    expect(() =>
      responder.handleHello({ nodeId: 'x-a', protocol: 99 }, 'x-a'),
    ).toThrow(/protocol/);
    expect(() => initiator.handleChallenge({ nonce: '', ttlMs: 1 })).toThrow(/missing nonce/);
  });

  it('rejects a responder that echoes the wrong nonce', () => {
    const { a, initiator } = setup();
    initiator.handleChallenge({ nonce: 'server-nonce', ttlMs: 1000 });
    const forged = seal(a.publicKey, JSON.stringify({ nonceA: 'wrong', nonceB: 'wrong' }));
    expect(() => initiator.handleAuthOk({ sealed: forged })).toThrow(/nonce/i);
  });
});

describe('handshake with PSK', () => {
  function pskSetup(initiatorPsk: string, responderPsk: string) {
    const a = generateIdentity(1024);
    const b = generateIdentity(1024);
    const store = new NonceStore();
    const initiator = new InitiatorHandshake(a, b.publicKey, { psk: initiatorPsk, pskId: 'test-psk' });
    const responder = new ResponderHandshake(b, a.publicKey, store, { psk: responderPsk, pskId: 'test-psk' });
    const challenge = responder.handleHello({ ...initiator.hello(), nodeId: 'x-a' }, 'x-a');
    return { a, b, initiator, responder, challenge };
  }

  it('completes the PSK-wrapped mutual handshake', () => {
    const { initiator, responder, challenge, b } = pskSetup('correct-secret', 'correct-secret');
    const auth = initiator.handleChallenge(challenge);
    expect('sealed' in auth).toBe(false);
    const reply = responder.handleAuth(auth, 'x-a');
    expect('sealed' in reply).toBe(false);
    const result = initiator.handleAuthOk(reply);
    expect(result.peerFingerprint).toBe(b.fingerprint);
  });

  it('rejects a wrong PSK', () => {
    const { initiator, responder, challenge } = pskSetup('correct-secret', 'wrong-secret');
    const auth = initiator.handleChallenge(challenge);
    expect(() => responder.handleAuth(auth, 'x-a')).toThrow(/PSK/);
  });

  it('rejects a peer that omits the PSK id when PSK is required', () => {
    const a = generateIdentity(1024);
    const b = generateIdentity(1024);
    const responder = new ResponderHandshake(b, a.publicKey, new NonceStore(), { psk: 'secret', pskId: 'p1' });
    expect(() => responder.handleHello({ nodeId: 'x-a', protocol: 2 }, 'x-a')).toThrow(/PSK/);
  });
});
