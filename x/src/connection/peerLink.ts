import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Identity } from '../config/config';
import { createLogger, errorFields, type Logger } from '../logger';
import { Deduplicator, type DeduplicatorOptions } from '../protocol/dedupe';
import { encodeEnvelope, parseEnvelope, isHandshakeType, ProtocolError } from '../protocol/envelope';
import type {
  ChallengePayload,
  PskSealedPayload,
  Envelope,
  HelloPayload,
  MessageType,
  PayloadByType,
  SealedPayload,
} from '../protocol/types';
import { PROTOCOL_VERSION } from '../protocol/types';
import { decodeFrame, encodeAckFrame, encodeBatchFrame } from '../protocol/frames';
import { decodeSecureFrame, encodeSecureFrame } from '../protocol/secureFrame';
import { InitiatorHandshake, ResponderHandshake, HandshakeError } from './handshake';
import type { NonceStore } from './nonceStore';
import { LinkStateMachine, type LinkState } from './stateMachine';

export interface SocketLike {
  readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type SecureFrameMode = 'off' | 'preferred' | 'required';

export interface PeerLinkOptions {
  role: 'initiator' | 'responder';
  localId: string;
  peerId: string;
  identity: Identity;
  peerPublicKey: string;
  socket: SocketLike;
  nonceStore: NonceStore;
  heartbeatMs?: number;
  missLimit?: number;
  logger?: Logger;
  dedupe?: DeduplicatorOptions;
  now?: () => number;
  kind?: string;
  features?: string[];
  psk?: string;
  pskId?: string;
  secureFrame?: SecureFrameMode;
}

export interface SendMeta {
  corrId?: string;
  traceId?: string;
  origin?: string;
  depth?: number;
}

export class PeerLink extends EventEmitter {
  readonly peerId: string;
  readonly role: 'initiator' | 'responder';
  private readonly socket: SocketLike;
  private readonly localId: string;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly dedupe: Deduplicator;
  private readonly initiator?: InitiatorHandshake;
  private readonly responder?: ResponderHandshake;
  private readonly fsm: LinkStateMachine;
  private readonly heartbeatMs: number;
  private readonly missLimit: number;
  private heartbeatTimer?: NodeJS.Timeout;
  private lastPongAt = 0;
  private closedEmitted = false;
  private linkEpoch = '';
  private negotiatedProtocol = 1;
  private negotiatedFeatures: string[] = [];
  private remoteKind: string | undefined;
  private readonly localFeatures: string[];
  private readonly localKind: string;
  private readonly localPskId?: string;
  private readonly secureMode: SecureFrameMode;
  private secure = false;
  private txKey?: Buffer;
  private rxKey?: Buffer;
  private txSeq = 0;
  private rxSeq = 0;

  constructor(options: PeerLinkOptions) {
    super();
    this.peerId = options.peerId;
    this.role = options.role;
    this.localId = options.localId;
    this.socket = options.socket;
    this.logger = (options.logger ?? createLogger()).child({ peerId: options.peerId, role: options.role });
    this.now = options.now ?? Date.now;
    this.dedupe = new Deduplicator({ now: this.now, ...options.dedupe });
    this.heartbeatMs = options.heartbeatMs ?? 15000;
    this.missLimit = options.missLimit ?? 3;
    this.secureMode = options.secureFrame ?? 'off';
    const defaults = ['streaming', 'question', 'permission', 'close', 'ack', 'resume', 'describe', 'interaction-ack', 'batch', 'compact', 'msgpack'];
    if (this.secureMode !== 'off') defaults.push('secure-frame');
    this.localFeatures = options.features ?? defaults;
    this.localKind = options.kind ?? 'x';
    this.localPskId = options.psk ? options.pskId ?? 'default' : undefined;
    const onChange = (_from: LinkState, to: LinkState) => this.emit('state', to);
    this.fsm = new LinkStateMachine('CONNECTING', onChange);

    if (options.role === 'initiator') {
      this.initiator = new InitiatorHandshake(options.identity, options.peerPublicKey, {
        psk: options.psk,
        pskId: options.pskId,
      });
    } else {
      this.responder = new ResponderHandshake(options.identity, options.peerPublicKey, options.nonceStore, {
        psk: options.psk,
        pskId: options.pskId,
      });
    }

    this.socket.on('message', (data: unknown, isBinary?: unknown) =>
      this.handleRaw(data as Buffer | string, Boolean(isBinary)),
    );
    this.socket.on('close', (code?: unknown, reason?: unknown) => {
      this.handleSocketClose(
        typeof reason === 'string' && reason
          ? `socket closed (${String(code ?? '')}): ${reason}`
          : `socket closed${code === undefined ? '' : ` (${String(code)})`}`,
      );
    });
    this.socket.on('error', (error: unknown) => {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.logger.warn('peer socket error', {
        ...errorFields(normalized),
        state: this.fsm.state,
        epoch: this.linkEpoch || undefined,
        readyState: this.socket.readyState,
      });
      this.emit('linkError', normalized);
    });
  }

  get state(): LinkState {
    return this.fsm.state;
  }

  get isActive(): boolean {
    return this.fsm.state === 'ACTIVE';
  }

  get epoch(): string {
    return this.linkEpoch;
  }

  get protocolVersion(): number {
    return this.negotiatedProtocol;
  }

  get features(): string[] {
    return [...this.negotiatedFeatures];
  }

  get peerKind(): string | undefined {
    return this.remoteKind;
  }

  supports(feature: string): boolean {
    return this.negotiatedFeatures.includes(feature);
  }

  start(): void {
    if (this.role === 'initiator') {
      this.sendHandshake('hello', {
        nodeId: this.localId,
        protocol: 1,
        protocols: [1, PROTOCOL_VERSION],
        kind: this.localKind,
        features: this.localFeatures,
        pskId: this.localPskId,
      });
      this.fsm.transition('CHALLENGE_SENT');
    }
  }

  /** Used by the inbound gateway to inject the already-read hello envelope. */
  feed(envelope: Envelope): void {
    this.processEnvelope(envelope);
  }

  send<T extends MessageType>(type: T, payload: PayloadByType[T], meta: SendMeta = {}): void {
    if (!this.isActive) {
      this.logger.debug('peer send skipped: link not active', {
        type,
        state: this.fsm.state,
        epoch: this.linkEpoch || undefined,
        readyState: this.socket.readyState,
        traceId: meta.traceId,
      });
      throw new Error(`cannot send ${type}: link ${this.peerId} is ${this.fsm.state}`);
    }
    if (type === 'chunk.batch' && this.supports('batch')) {
      const mode = this.supports('msgpack') ? 'msgpack' : this.supports('compact') ? 'compact' : undefined;
      if (mode) {
        const data = encodeBatchFrame(payload as PayloadByType['chunk.batch'], this.linkEpoch, mode);
        this.sendEncoded(data, meta.traceId);
        return;
      }
    }
    if (type === 'chunk_ack' && this.supports('ack')) {
      const mode = this.supports('msgpack') ? 'msgpack' : this.supports('compact') ? 'compact' : undefined;
      if (mode) {
        const data = encodeAckFrame(payload as PayloadByType['chunk_ack'], this.linkEpoch, mode);
        this.sendEncoded(data, meta.traceId);
        return;
      }
    }
    this.sendRaw({
      v: PROTOCOL_VERSION,
      id: randomUUID(),
      type,
      ts: this.now(),
      from: this.localId,
      to: this.peerId,
      traceId: meta.traceId ?? randomUUID(),
      corrId: meta.corrId,
      epoch: this.linkEpoch || undefined,
      origin: meta.origin,
      depth: meta.depth,
      payload,
    });
  }

  close(reason = 'closed'): void {
    if (this.fsm.state === 'CLOSED') {
      return;
    }
    try {
      if (this.fsm.state === 'ACTIVE') {
        this.fsm.transition('DRAINING');
      }
      this.fsm.transition('CLOSED');
    } catch (error) {
      this.logger.debug('peer link state transition during close failed', {
        ...errorFields(error),
        state: this.fsm.state,
        epoch: this.linkEpoch || undefined,
      });
    }
    this.stopHeartbeat();
    try {
      this.socket.close(1000, reason);
    } catch (error) {
      this.logger.debug('peer socket close failed', {
        ...errorFields(error),
        state: this.fsm.state,
        epoch: this.linkEpoch || undefined,
        readyState: this.socket.readyState,
      });
    }
    this.emitClosed(reason);
  }

  private sendHandshake<T extends MessageType>(type: T, payload: PayloadByType[T]): void {
    this.sendData(encodeEnvelope({
      v: PROTOCOL_VERSION,
      id: randomUUID(),
      type,
      ts: this.now(),
      from: this.localId,
      to: this.peerId,
      traceId: randomUUID(),
      payload,
    }));
  }

  private sendRaw(envelope: Envelope): void {
    if (!isHandshakeEnvelope(envelope)) {
      envelope.v = this.negotiatedProtocol;
    }
    this.sendEncoded(encodeEnvelope(envelope), envelope.traceId);
  }

  private sendEncoded(data: string | Uint8Array, traceId?: string): void {
    if (this.secure && this.txKey) {
      this.txSeq += 1;
      this.sendData(encodeSecureFrame(data, this.txKey, this.linkEpoch, this.txSeq), traceId);
      return;
    }
    this.sendData(data, traceId);
  }

  private sendData(data: string | Uint8Array, traceId?: string): void {
    if (this.socket.readyState !== 1) {
      const error = new Error(`socket for peer ${this.peerId} is not open`);
      this.logger.warn('peer send failed: socket not open', {
        ...errorFields(error),
        state: this.fsm.state,
        epoch: this.linkEpoch || undefined,
        readyState: this.socket.readyState,
        traceId,
      });
      throw error;
    }
    try {
      this.socket.send(data);
    } catch (error) {
      this.logger.warn('peer send failed', {
        ...errorFields(error),
        state: this.fsm.state,
        epoch: this.linkEpoch || undefined,
        readyState: this.socket.readyState,
        traceId,
      });
      throw error;
    }
  }

  private handleRaw(rawData: Buffer | string, rawIsBinary: boolean): void {
    let data: Buffer | string = rawData;
    let isBinary = rawIsBinary;
    if (this.secure) {
      const decoded = this.rxKey ? decodeSecureFrame(rawData, this.rxKey) : undefined;
      if (!decoded || decoded.epoch !== this.linkEpoch || decoded.seq <= this.rxSeq) {
        this.fail(new ProtocolError('invalid secure frame', 'SECURE_FRAME_INVALID'));
        return;
      }
      this.rxSeq = decoded.seq;
      data = decoded.plaintext;
      isBinary = true;
    }
    const size = typeof data === 'string' ? Buffer.byteLength(data) : data.length;
    if (size > 1024 * 1024) {
      this.fail(new ProtocolError('frame too large', 'FRAME_TOO_LARGE'));
      return;
    }
    let frame = decodeFrame(data, isBinary);
    if (!frame && isBinary) {
      frame = decodeFrame(data, false);
    }
    if (frame) {
      if (!this.isActive) {
        this.logger.debug('framed message dropped: link not active', {
          type: frame.type,
          state: this.fsm.state,
          epoch: frame.epoch,
        });
        return;
      }
      if (!frame.epoch || frame.epoch !== this.linkEpoch) {
        this.logger.debug('stale frame dropped', {
          type: frame.type,
          frameEpoch: frame.epoch,
          epoch: this.linkEpoch || undefined,
        });
        this.emit('stale', frame);
        return;
      }
      const id = `${frame.type}:${frame.payload.sessionId}:${frame.payload.turnId ?? ''}:${frame.payload.seq}`;
      if (this.dedupe.seen(id)) {
        this.logger.debug('duplicate frame dropped', { id, type: frame.type });
        return;
      }
      const envelope: Envelope = {
        v: this.negotiatedProtocol,
        id,
        type: frame.type,
        ts: this.now(),
        from: this.peerId,
        to: this.localId,
        traceId: id,
        corrId: frame.payload.sessionId,
        epoch: frame.epoch,
        payload: frame.payload,
      };
      this.emit('message', envelope);
      return;
    }
    let envelope: Envelope;
    try {
      envelope = parseEnvelope(data);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error('invalid envelope'));
      return;
    }
    this.processEnvelope(envelope);
  }

  private processEnvelope(envelope: Envelope): void {
    try {
      if (envelope.from !== this.peerId) {
        throw new ProtocolError(`unexpected sender ${envelope.from}`, 'SENDER_MISMATCH');
      }
      if (envelope.to && envelope.to !== this.localId) {
        throw new ProtocolError(`message addressed to ${envelope.to}; 1-hop relay rejected`, 'HOP_LIMIT');
      }
      if (isHandshakeType(envelope.type)) {
        this.handleHandshake(envelope);
        return;
      }
      if (!this.isActive) {
        throw new ProtocolError(`received ${envelope.type} before link is active`, 'NOT_ACTIVE');
      }
      if (this.negotiatedProtocol >= 2) {
        if (!envelope.epoch || envelope.epoch !== this.linkEpoch) {
          this.logger.debug('stale or missing epoch dropped', { peerId: this.peerId, epoch: envelope.epoch });
          this.emit('stale', envelope);
          return;
        }
      } else if (envelope.epoch && this.linkEpoch && envelope.epoch !== this.linkEpoch) {
        this.logger.debug('stale epoch dropped', { peerId: this.peerId, epoch: envelope.epoch });
        this.emit('stale', envelope);
        return;
      }
      if (envelope.type === 'ping') {
        this.send('pong', { t: (envelope.payload as { t: number }).t }, { traceId: envelope.traceId });
        return;
      }
      if (envelope.type === 'pong') {
        this.lastPongAt = this.now();
        return;
      }
      if (this.dedupe.seen(envelope.id)) {
        this.logger.debug('duplicate envelope dropped', { id: envelope.id });
        return;
      }
      this.emit('message', envelope);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error('envelope processing failed'));
    }
  }

  private handleHandshake(envelope: Envelope): void {
    switch (envelope.type) {
      case 'hello': {
        if (!this.responder) {
          throw new ProtocolError('initiator received hello', 'UNEXPECTED_HELLO');
        }
        if (this.fsm.state !== 'CONNECTING') {
          throw new ProtocolError('hello received in wrong state', 'UNEXPECTED_HELLO');
        }
        const challenge = this.responder.handleHello(envelope.payload as HelloPayload, this.peerId);
        const remoteProtocol = this.responder.remoteProtocol;
        this.negotiatedProtocol = Math.min(PROTOCOL_VERSION, remoteProtocol);
        this.remoteKind = this.responder.remoteKind;
        const remoteFeatures = this.responder.remoteFeatures;
        this.negotiatedFeatures = this.localFeatures.filter((feature) => remoteFeatures.includes(feature));
        if (this.secureMode === 'required' && !this.negotiatedFeatures.includes('secure-frame')) {
          throw new ProtocolError('peer does not support secure-frame', 'SECURE_FRAME_REQUIRED');
        }
        this.sendHandshake('challenge', {
          ...challenge,
          protocol: PROTOCOL_VERSION,
          kind: this.localKind,
          features: this.localFeatures,
        });
        this.fsm.transition('CHALLENGE_SENT');
        return;
      }
      case 'challenge': {
        if (!this.initiator) {
          throw new ProtocolError('responder received challenge', 'UNEXPECTED_CHALLENGE');
        }
        if (this.fsm.state !== 'CHALLENGE_SENT') {
          throw new ProtocolError('challenge received in wrong state', 'UNEXPECTED_CHALLENGE');
        }
        const initiator = this.initiator;
        const auth = initiator.handleChallenge(envelope.payload as ChallengePayload);
        this.negotiatedProtocol = Math.min(PROTOCOL_VERSION, initiator.remoteProtocol);
        this.remoteKind = initiator.remoteKind;
        this.negotiatedFeatures = this.localFeatures.filter((feature) =>
          initiator.remoteFeatures.includes(feature),
        );
        if (this.secureMode === 'required' && !this.negotiatedFeatures.includes('secure-frame')) {
          throw new ProtocolError('peer does not support secure-frame', 'SECURE_FRAME_REQUIRED');
        }
        this.sendHandshake('auth', auth);
        this.fsm.transition('AUTH_PENDING');
        return;
      }
      case 'auth': {
        if (!this.responder) {
          throw new ProtocolError('initiator received auth', 'UNEXPECTED_AUTH');
        }
        if (this.fsm.state !== 'CHALLENGE_SENT') {
          throw new ProtocolError('auth received in wrong state', 'UNEXPECTED_AUTH');
        }
        const reply = this.responder.handleAuth(envelope.payload as SealedPayload | PskSealedPayload, this.peerId);
        this.linkEpoch = this.responder.linkId;
        this.applySecureKeys(this.responder.keys);
        this.fsm.transition('AUTH_PENDING');
        this.sendHandshake('auth_ok', reply);
        this.markActive();
        return;
      }
      case 'auth_ok': {
        if (!this.initiator) {
          throw new ProtocolError('responder received auth_ok', 'UNEXPECTED_AUTH_OK');
        }
        if (this.fsm.state !== 'AUTH_PENDING') {
          throw new ProtocolError('auth_ok received in wrong state', 'UNEXPECTED_AUTH_OK');
        }
        const result = this.initiator.handleAuthOk(envelope.payload as SealedPayload | PskSealedPayload);
        this.linkEpoch = this.initiator.linkId;
        this.applySecureKeys(result.keys);
        this.markActive();
        return;
      }
      default:
        throw new ProtocolError(`unknown handshake type ${envelope.type}`, 'UNKNOWN_HANDSHAKE');
    }
  }

  private applySecureKeys(keys: { txKey: Buffer; rxKey: Buffer } | undefined): void {
    if (this.secureMode === 'off' || !this.supports('secure-frame')) {
      this.secure = false;
      return;
    }
    if (!keys) {
      if (this.secureMode === 'required') {
        throw new ProtocolError('secure-frame keys are missing', 'SECURE_FRAME_KEYS_MISSING');
      }
      this.secure = false;
      return;
    }
    this.txKey = keys.txKey;
    this.rxKey = keys.rxKey;
    this.txSeq = 0;
    this.rxSeq = 0;
    this.secure = true;
  }

  private markActive(): void {
    if (!this.linkEpoch) {
      this.linkEpoch = `${this.peerId}-${Date.now()}`;
    }
    this.fsm.transition('ACTIVE');
    this.lastPongAt = this.now();
    this.heartbeatTimer = setInterval(() => this.heartbeatTick(), this.heartbeatMs);
    this.heartbeatTimer.unref?.();
    this.logger.info('peer link active');
    this.emit('active', this);
  }

  private heartbeatTick(): void {
    if (!this.isActive) {
      return;
    }
    if (this.now() - this.lastPongAt > this.heartbeatMs * this.missLimit) {
      this.logger.warn('heartbeat timeout', { peerId: this.peerId });
      this.emit('linkError', new Error('heartbeat timeout'));
      this.close('heartbeat timeout');
      return;
    }
    try {
      this.send('ping', { t: this.now() });
    } catch (error) {
      this.logger.debug('peer heartbeat send failed', {
        ...errorFields(error),
        state: this.fsm.state,
        epoch: this.linkEpoch || undefined,
        readyState: this.socket.readyState,
      });
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private fail(error: Error): void {
    this.logger.warn('peer link failure', {
      ...errorFields(error),
      code: error instanceof ProtocolError ? error.code : undefined,
      state: this.fsm.state,
      epoch: this.linkEpoch || undefined,
      readyState: this.socket.readyState,
    });
    this.emit('linkError', error);
    this.close(error.message);
  }

  private handleSocketClose(reason: string): void {
    this.stopHeartbeat();
    try {
      if (this.fsm.state === 'ACTIVE') {
        this.fsm.transition('DRAINING');
      }
      if (this.fsm.state !== 'CLOSED') {
        this.fsm.transition('CLOSED');
      }
    } catch (error) {
      this.logger.debug('peer link close transition failed', {
        ...errorFields(error),
        state: this.fsm.state,
        epoch: this.linkEpoch || undefined,
      });
    }
    this.logger.info('peer socket closed', {
      reason,
      state: this.fsm.state,
      epoch: this.linkEpoch || undefined,
      readyState: this.socket.readyState,
    });
    this.emitClosed(reason);
  }

  private emitClosed(reason: string): void {
    if (this.closedEmitted) {
      return;
    }
    this.closedEmitted = true;
    this.logger.info('peer link closed', { reason });
    this.emit('closed', { peerId: this.peerId, reason });
  }
}

function isHandshakeEnvelope(envelope: Envelope): boolean {
  return isHandshakeType(envelope.type);
}

export { HandshakeError };
