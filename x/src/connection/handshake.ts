import { createHash, randomBytes } from 'node:crypto';
import type { ChallengePayload, HelloPayload, PskSealedPayload, SealedPayload } from '../protocol/types';
import { PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '../protocol/types';
import type { Identity } from '../config/config';
import { CryptoError, deriveFrameKeys, fingerprintOfPublicKey, open, openPsk, seal, sealPsk, type FrameKeyPair } from './crypto';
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
  key?: string;
}

interface AuthOkMessage {
  nonceA: string;
  nonceB: string;
  key?: string;
}

export interface HandshakeKeys {
  txKey: Buffer;
  rxKey: Buffer;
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
  keys?: HandshakeKeys;
}

export interface HandshakeOptions {
  psk?: string;
  pskId?: string;
}

function isPskPayload(payload: unknown): payload is PskSealedPayload {
  return Boolean(payload && typeof payload === 'object' && 'v' in payload && (payload as { v?: unknown }).v === 1 && 'iv' in payload);
}

function unwrapPsk(secret: string, payload: unknown, nonce: string, role: 'initiator' | 'responder', keyId?: string): SealedPayload {
  if (!isPskPayload(payload)) {
    throw new HandshakeError('expected PSK sealed payload', 'PSK_REQUIRED');
  }
  const raw = openPsk(secret, payload, nonce, role, keyId);
  const inner = parseJson<SealedPayload>(raw);
  if (!inner?.sealed) throw new HandshakeError('PSK payload missing RSA envelope', 'BAD_PSK_PAYLOAD');
  return inner;
}

/** The side that dials out. */
export class InitiatorHandshake {
  private nonceA = '';
  private nonceB = '';
  private keyA = '';
  private link = '';
  remoteProtocol = 1;
  remoteFeatures: string[] = [];
  remoteKind?: string;

  private readonly psk?: string;
  private readonly pskId?: string;

  constructor(
    private readonly identity: Identity,
    private readonly pinnedPeerPublicKey: string,
    options: HandshakeOptions = {},
  ) {
    this.psk = options.psk;
    this.pskId = options.pskId;
  }

  hello(): HelloPayload {
    return { nodeId: '', protocol: PROTOCOL_VERSION, pskId: this.psk ? this.pskId ?? 'default' : undefined };
  }

  handleChallenge(payload: ChallengePayload): SealedPayload | PskSealedPayload {
    if (!payload?.nonce) {
      throw new HandshakeError('challenge missing nonce', 'BAD_CHALLENGE');
    }
    if (this.psk && payload.pskId !== (this.pskId ?? 'default')) {
      throw new HandshakeError('peer PSK id mismatch', 'PSK_MISMATCH');
    }
    if (!this.psk && payload.pskId) {
      throw new HandshakeError('remote requires PSK but local PSK is not configured', 'PSK_MISMATCH');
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
    this.keyA = randomBytes(32).toString('base64');
    const message: ChallengeMessage = {
      nonceB: this.nonceB,
      publicKey: this.identity.publicKey,
      nonceA: this.nonceA,
      key: this.keyA,
    };
    const sealed = seal(this.pinnedPeerPublicKey, JSON.stringify(message));
    if (!this.psk) return { sealed };
    return sealPsk(
      this.psk,
      JSON.stringify({ sealed }),
      this.nonceA,
      'initiator',
      this.pskId ?? 'default',
    );
  }

  get linkId(): string {
    return this.link;
  }

  handleAuthOk(payload: SealedPayload | PskSealedPayload, pinnedPeerPublicKey = this.pinnedPeerPublicKey): HandshakeResult {
    let sealed: SealedPayload;
    if (this.psk) {
      sealed = unwrapPsk(this.psk, payload, this.nonceA, 'responder', this.pskId ?? 'default');
    } else {
      if (!('sealed' in (payload ?? {}))) {
        throw new HandshakeError('auth_ok missing sealed payload', 'BAD_AUTH_OK');
      }
      sealed = payload as SealedPayload;
    }
    const raw = open(this.identity.privateKey, sealed.sealed);
    const message = parseJson<AuthOkMessage>(raw);
    if (message.nonceA !== this.nonceA) {
      throw new HandshakeError('responder echoed wrong nonceA', 'NONCE_MISMATCH');
    }
    if (message.nonceB !== this.nonceB) {
      throw new HandshakeError('responder echoed wrong nonceB', 'NONCE_MISMATCH');
    }
    const pair = this.keyA && message.key
      ? deriveFrameKeys(Buffer.from(this.keyA, 'base64'), Buffer.from(message.key, 'base64'), this.link)
      : undefined;
    return {
      peerPublicKey: pinnedPeerPublicKey,
      peerFingerprint: fingerprintOfPublicKey(pinnedPeerPublicKey),
      keys: pair ? { txKey: pair.initiatorTx, rxKey: pair.responderTx } : undefined,
    };
  }
}

/** The side that accepts inbound connections. */
export class ResponderHandshake {
  private nonceA = '';
  private link = '';
  private keyA = '';
  private keyB = '';
  keys?: HandshakeKeys;
  remoteProtocol = 1;
  remoteFeatures: string[] = [];
  remoteKind?: string;

  private readonly psk?: string;
  private readonly pskId?: string;

  constructor(
    private readonly identity: Identity,
    private readonly pinnedPeerPublicKey: string,
    private readonly nonceStore: NonceStore,
    options: HandshakeOptions = {},
  ) {
    this.psk = options.psk;
    this.pskId = options.pskId;
  }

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
    if (this.psk && hello.pskId !== (this.pskId ?? 'default')) {
      throw new HandshakeError('peer PSK id mismatch', 'PSK_MISMATCH');
    }
    if (!this.psk && hello.pskId) {
      throw new HandshakeError('remote requires PSK but local PSK is not configured', 'PSK_MISMATCH');
    }
    const ttlMs = 30000;
    this.nonceA = this.nonceStore.issue(expectedPeerId, ttlMs);
    return {
      nonce: this.nonceA,
      ttlMs,
      protocol: PROTOCOL_VERSION,
      kind: 'x',
      features: [],
      pskId: this.psk ? this.pskId ?? 'default' : undefined,
    };
  }

  get linkId(): string {
    return this.link;
  }

  handleAuth(payload: SealedPayload | PskSealedPayload, peerId: string): SealedPayload | PskSealedPayload {
    let sealed: SealedPayload;
    if (this.psk) {
      sealed = unwrapPsk(this.psk, payload, this.nonceA, 'initiator', this.pskId ?? 'default');
    } else {
      if (!('sealed' in (payload ?? {}))) {
        throw new HandshakeError('auth missing sealed payload', 'BAD_AUTH');
      }
      sealed = payload as SealedPayload;
    }
    const raw = open(this.identity.privateKey, sealed.sealed);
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
    this.keyA = message.key ?? '';
    this.keyB = randomBytes(32).toString('base64');
    const pair = this.keyA
      ? deriveFrameKeys(Buffer.from(this.keyA, 'base64'), Buffer.from(this.keyB, 'base64'), this.link)
      : undefined;
    this.keys = pair ? { txKey: pair.responderTx, rxKey: pair.initiatorTx } : undefined;
    const reply: AuthOkMessage = { nonceA: this.nonceA, nonceB: message.nonceB, key: this.keyB };
    const replySealed: SealedPayload = { sealed: seal(this.pinnedPeerPublicKey, JSON.stringify(reply)) };
    if (!this.psk) return replySealed;
    return sealPsk(
      this.psk,
      JSON.stringify(replySealed),
      this.nonceA,
      'responder',
      this.pskId ?? 'default',
    );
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
