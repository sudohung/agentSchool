import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Identity } from '../config/config';
import { createLogger, type Logger } from '../logger';
import { Deduplicator, type DeduplicatorOptions } from '../protocol/dedupe';
import { encodeEnvelope, parseEnvelope, isHandshakeType, ProtocolError } from '../protocol/envelope';
import type {
  ChallengePayload,
  Envelope,
  HelloPayload,
  MessageType,
  PayloadByType,
  SealedPayload,
} from '../protocol/types';
import { PROTOCOL_VERSION } from '../protocol/types';
import { InitiatorHandshake, ResponderHandshake, HandshakeError, assertSealedPayload } from './handshake';
import type { NonceStore } from './nonceStore';
import { LinkStateMachine, type LinkState } from './stateMachine';

export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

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
}

export interface SendMeta {
  corrId?: string;
  traceId?: string;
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
    const onChange = (_from: LinkState, to: LinkState) => this.emit('state', to);
    this.fsm = new LinkStateMachine('CONNECTING', onChange);

    if (options.role === 'initiator') {
      this.initiator = new InitiatorHandshake(options.identity, options.peerPublicKey);
    } else {
      this.responder = new ResponderHandshake(options.identity, options.peerPublicKey, options.nonceStore);
    }

    this.socket.on('message', (data: unknown) => this.handleRaw(data as Buffer | string));
    this.socket.on('close', () => this.handleSocketClose('socket closed'));
    this.socket.on('error', (error: unknown) => {
      this.emit('linkError', error instanceof Error ? error : new Error(String(error)));
    });
  }

  get state(): LinkState {
    return this.fsm.state;
  }

  get isActive(): boolean {
    return this.fsm.state === 'ACTIVE';
  }

  start(): void {
    if (this.role === 'initiator') {
      this.sendHandshake('hello', { nodeId: this.localId, protocol: PROTOCOL_VERSION });
      this.fsm.transition('CHALLENGE_SENT');
    }
  }

  /** Used by the inbound gateway to inject the already-read hello envelope. */
  feed(envelope: Envelope): void {
    this.processEnvelope(envelope);
  }

  send<T extends MessageType>(type: T, payload: PayloadByType[T], meta: SendMeta = {}): void {
    if (!this.isActive) {
      throw new Error(`cannot send ${type}: link ${this.peerId} is ${this.fsm.state}`);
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
    } catch {
      // ignore illegal transition during teardown
    }
    this.stopHeartbeat();
    try {
      this.socket.close(1000, reason);
    } catch {
      // ignore
    }
    this.emitClosed(reason);
  }

  private sendHandshake<T extends MessageType>(type: T, payload: PayloadByType[T]): void {
    this.sendRaw({
      v: PROTOCOL_VERSION,
      id: randomUUID(),
      type,
      ts: this.now(),
      from: this.localId,
      to: this.peerId,
      traceId: randomUUID(),
      payload,
    });
  }

  private sendRaw(envelope: Envelope): void {
    if (this.socket.readyState !== 1) {
      throw new Error(`socket for peer ${this.peerId} is not open`);
    }
    this.socket.send(encodeEnvelope(envelope));
  }

  private handleRaw(data: Buffer | string): void {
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
        this.sendHandshake('challenge', challenge);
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
        const auth = this.initiator.handleChallenge(envelope.payload as ChallengePayload);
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
        const reply = this.responder.handleAuth(assertSealedPayload(envelope.payload), this.peerId);
        this.fsm.transition('AUTH_PENDING');
        this.sendHandshake('auth_ok', reply as SealedPayload);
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
        this.initiator.handleAuthOk(assertSealedPayload(envelope.payload));
        this.markActive();
        return;
      }
      default:
        throw new ProtocolError(`unknown handshake type ${envelope.type}`, 'UNKNOWN_HANDSHAKE');
    }
  }

  private markActive(): void {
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
    } catch {
      // closed underneath us; close handler will clean up
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private fail(error: Error): void {
    this.logger.warn('peer link failure', { error: error.message });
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
    } catch {
      // ignore
    }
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

export { HandshakeError };
