import { createHash, randomBytes } from 'node:crypto';
import type { ChallengePayload, HelloPayload, SealedPayload } from '../protocol/types';
import { PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '../protocol/types';
import type { Identity } from '../config/config';
import { CryptoError, fingerprintOfPublicKey, open, seal } from './crypto';
import type { NonceStore } from './nonceStore';

export class HandshakeError extends Error {
  constructor(message: string, readonly code = 'HANDSHAKE_ERROR') {
    super(message);
    this.name = 'HandshakeError';
  }
}

interface ChallengeMessage {
  nonceB: string;
  publicKey: string;
  nonceA: string;
}

interface AuthOkMessage {
  nonceA: string;
  nonceB: string;
}

function parseJson<T>(raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new HandshakeError('handshake payload is not valid JSON', 'BAD_PAYLOAD');
  }
}

export interface HandshakeResult {
  peerPublicKey: string;
  peerFingerprint: string;
}

/** The side that dials out. */
export class InitiatorHandshake {
  private nonceA = '';
  private nonceB = '';
  private link = '';
  remoteProtocol = 1;
  remoteFeatures: string[] = [];
  remoteKind?: string;

  constructor(
    private readonly identity: Identity,
    private readonly pinnedPeerPublicKey: string,
  ) {}

  hello(): HelloPayload {
    return { nodeId: '', protocol: PROTOCOL_VERSION };
  }

  handleChallenge(payload: ChallengePayload): SealedPayload {
    if (!payload?.nonce) {
      throw new HandshakeError('challenge missing nonce', 'BAD_CHALLENGE');
    }
    this.nonceA = payload.nonce;
    this.nonceB = randomBytes(24).toString('base64url');
    this.remoteProtocol =
      payload.protocol && (SUPPORTED_PROTOCOL_VERSIONS as readonly number[]).includes(payload.protocol)
        ? payload.protocol
        : 1;
    this.remoteFeatures = payload.features ?? [];
    this.remoteKind = payload.kind;
    this.link = linkId(this.nonceA, this.nonceB);
    const message: ChallengeMessage = {
      nonceB: this.nonceB,
      publicKey: this.identity.publicKey,
      nonceA: this.nonceA,
    };
    return { sealed: seal(this.pinnedPeerPublicKey, JSON.stringify(message)) };
  }

  get linkId(): string {
    return this.link;
  }

  handleAuthOk(payload: SealedPayload, pinnedPeerPublicKey = this.pinnedPeerPublicKey): HandshakeResult {
    if (!payload?.sealed) {
      throw new HandshakeError('auth_ok missing sealed payload', 'BAD_AUTH_OK');
    }
    const raw = open(this.identity.privateKey, payload.sealed);
    const message = parseJson<AuthOkMessage>(raw);
    if (message.nonceA !== this.nonceA) {
      throw new HandshakeError('responder echoed wrong nonceA', 'NONCE_MISMATCH');
    }
    if (message.nonceB !== this.nonceB) {
      throw new HandshakeError('responder echoed wrong nonceB', 'NONCE_MISMATCH');
    }
    return {
      peerPublicKey: pinnedPeerPublicKey,
      peerFingerprint: fingerprintOfPublicKey(pinnedPeerPublicKey),
    };
  }
}

/** The side that accepts inbound connections. */
export class ResponderHandshake {
  private nonceA = '';
  private link = '';
  remoteProtocol = 1;
  remoteFeatures: string[] = [];
  remoteKind?: string;

  constructor(
    private readonly identity: Identity,
    private readonly pinnedPeerPublicKey: string,
    private readonly nonceStore: NonceStore,
  ) {}

  handleHello(hello: HelloPayload, expectedPeerId: string): ChallengePayload {
    if (!hello || hello.nodeId !== expectedPeerId) {
      throw new HandshakeError('hello nodeId does not match configured peer', 'PEER_MISMATCH');
    }
    const offered = hello.protocols ?? [hello.protocol];
    if (!offered.some((version) => (SUPPORTED_PROTOCOL_VERSIONS as readonly number[]).includes(version))) {
      throw new HandshakeError(`unsupported protocol version ${hello.protocol}`, 'PROTOCOL_MISMATCH');
    }
    this.remoteProtocol = Math.max(...offered.filter((version) => (SUPPORTED_PROTOCOL_VERSIONS as readonly number[]).includes(version)));
    this.remoteFeatures = hello.features ?? [];
    this.remoteKind = hello.kind;
    const ttlMs = 30000;
    this.nonceA = this.nonceStore.issue(expectedPeerId, ttlMs);
    return {
      nonce: this.nonceA,
      ttlMs,
      protocol: PROTOCOL_VERSION,
      kind: 'x',
      features: [],
    };
  }

  get linkId(): string {
    return this.link;
  }

  handleAuth(payload: SealedPayload, peerId: string): SealedPayload {
    if (!payload?.sealed) {
      throw new HandshakeError('auth missing sealed payload', 'BAD_AUTH');
    }
    const raw = open(this.identity.privateKey, payload.sealed);
    const message = parseJson<ChallengeMessage>(raw);
    if (!message.nonceA || !message.nonceB || !message.publicKey) {
      throw new HandshakeError('auth payload incomplete', 'BAD_AUTH');
    }
    if (!this.nonceStore.consume(peerId, message.nonceA)) {
      throw new HandshakeError('invalid, expired or replayed nonce', 'NONCE_INVALID');
    }
    this.nonceA = message.nonceA;
    this.link = linkId(this.nonceA, message.nonceB);
    const actual = fingerprintOfPublicKey(message.publicKey);
    const expected = fingerprintOfPublicKey(this.pinnedPeerPublicKey);
    if (actual !== expected) {
      throw new HandshakeError('peer public key fingerprint mismatch', 'FINGERPRINT_MISMATCH');
    }
    const reply: AuthOkMessage = { nonceA: this.nonceA, nonceB: message.nonceB };
    return { sealed: seal(message.publicKey, JSON.stringify(reply)) };
  }
}

export function linkId(nonceA: string, nonceB: string): string {
  return createHash('sha256').update(`${nonceA}|${nonceB}`).digest('base64url').slice(0, 22);
}

export function assertSealedPayload(payload: unknown): SealedPayload {
  const p = payload as SealedPayload;
  if (!p || typeof p.sealed !== 'string') {
    throw new HandshakeError('expected sealed payload', 'BAD_PAYLOAD');
  }
  return p;
}

export { CryptoError };
