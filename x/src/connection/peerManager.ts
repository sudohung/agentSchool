import WebSocket from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Identity, PeerConfig } from '../config/config';
import { createLogger, errorFields, type Logger } from '../logger';
import { parseEnvelope } from '../protocol/envelope';
import type { CapabilityEntry, Envelope, MessageType, PayloadByType, PeerDescriptorPayload } from '../protocol/types';
import { PeerLink, type SecureFrameMode, type SendMeta, type SocketLike } from './peerLink';
import type { NonceStore } from './nonceStore';

export interface PeerManagerOptions {
  nodeId: string;
  identity: Identity;
  peers: PeerConfig[];
  nonceStore: NonceStore;
  heartbeatMs?: number;
  logger?: Logger;
  localCapabilities: () => CapabilityEntry[];
  onMessage: (envelope: Envelope, link: PeerLink) => void | Promise<void>;
  onPeerActive?: (peerId: string, link: PeerLink) => void;
  onPeerClosed?: (peerId: string) => void;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  maxHop?: number;
  dialTimeoutMs?: number;
  kind?: string;
  features?: string[];
  perMessageDeflate?: boolean | Record<string, unknown>;
  psk?: string;
  pskId?: string;
  secureFrame?: SecureFrameMode;
  localDescriptor?: () => PeerDescriptorPayload;
  onDescriptor?: (peerId: string, descriptor: PeerDescriptorPayload) => void;
  onPeerReady?: (peerId: string) => void;
  describeTimeoutMs?: number;
}

interface DialState {
  timer?: NodeJS.Timeout;
  attempts: number;
  stopped: boolean;
}

interface DescribeState {
  ready: boolean;
  described: boolean;
  capabilitySent: boolean;
  descriptor?: PeerDescriptorPayload;
  attempts: number;
  timer?: NodeJS.Timeout;
}

export type PeerErrorSource = 'dial' | 'socket' | 'link' | 'handshake' | 'describe' | 'closed' | 'send' | 'policy';

export interface PeerConnectionError {
  message: string;
  at: number;
  source: PeerErrorSource;
  code?: string;
}

export interface PeerStatus {
  id: string;
  url: string;
  publicKey: string;
  direction: PeerConfig['direction'];
  enabled: boolean;
  active: boolean;
  state: 'idle' | 'disconnected' | string;
  attempts: number;
  manualDisconnected: boolean;
  lastError?: PeerConnectionError;
}

export class PeerManager {
  private readonly peers = new Map<string, PeerConfig>();
  private readonly links = new Map<string, PeerLink>();
  private readonly dials = new Map<string, DialState>();
  private readonly describeStates = new Map<string, DescribeState>();
  private readonly peerErrors = new Map<string, PeerConnectionError>();
  private readonly logger: Logger;
  private readonly options: PeerManagerOptions;
  private readonly manualStop = new Set<string>();
  private stopped = false;
  private started = false;

  constructor(options: PeerManagerOptions) {
    this.options = options;
    this.logger = (options.logger ?? createLogger()).child({ component: 'peerManager' });
    for (const peer of options.peers) {
      if (peer.enabled) {
        this.peers.set(peer.id, peer);
      }
    }
  }

  start(): void {
    this.stopped = false;
    this.started = true;
    for (const peer of this.peers.values()) {
      if (this.shouldDial(peer)) {
        this.scheduleDial(peer, 0);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    for (const state of this.dials.values()) {
      state.stopped = true;
      if (state.timer) {
        clearTimeout(state.timer);
      }
    }
    this.dials.clear();
    for (const link of [...this.links.values()]) {
      link.close('manager stopped');
    }
    this.links.clear();
  }

  getPeerIds(): string[] {
    return [...this.peers.keys()];
  }

  getActivePeerIds(): string[] {
    return [...this.links.values()].filter((l) => l.isActive).map((l) => l.peerId);
  }

  getLink(peerId: string): PeerLink | undefined {
    return this.links.get(peerId);
  }

  isActive(peerId: string): boolean {
    return this.links.get(peerId)?.isActive ?? false;
  }

  getProtocol(peerId: string): number {
    return this.links.get(peerId)?.protocolVersion ?? 1;
  }

  getFeatures(peerId: string): string[] {
    return this.links.get(peerId)?.features ?? [];
  }

  supports(peerId: string, feature: string): boolean {
    return this.getFeatures(peerId).includes(feature);
  }

  getEpoch(peerId: string): string | undefined {
    return this.links.get(peerId)?.epoch;
  }

  getKind(peerId: string): string | undefined {
    return this.links.get(peerId)?.peerKind;
  }

  getPolicy(peerId: string): PeerConfig['policy'] {
    return this.peers.get(peerId)?.policy;
  }

  isReady(peerId: string): boolean {
    return this.links.get(peerId)?.isActive === true && (this.describeStates.get(peerId)?.ready ?? false);
  }

  getDescriptor(peerId: string): PeerDescriptorPayload | undefined {
    return this.describeStates.get(peerId)?.descriptor;
  }

  broadcastDescribe(): void {
    const descriptor = this.options.localDescriptor?.();
    if (!descriptor) return;
    for (const link of this.links.values()) {
      if (!link.isActive) continue;
      if (link.supports('describe')) {
        try {
          link.send('peer.describe', descriptor);
        } catch (error) {
          this.logger.warn('failed to push peer descriptor', { peerId: link.peerId, error: (error as Error).message });
        }
      }
    }
  }

  listPeers(): PeerStatus[] {
    return [...this.peers.values()].map((peer) => this.statusOf(peer));
  }

  getPeerStatus(peerId: string): PeerStatus | undefined {
    const peer = this.peers.get(peerId);
    return peer ? this.statusOf(peer) : undefined;
  }

  /** Adds or updates a peer at runtime; persists nothing (caller owns the config file). */
  addPeer(peer: PeerConfig): void {
    const existing = this.peers.get(peer.id);
    const changed =
      !existing ||
      existing.url !== peer.url ||
      existing.publicKey !== peer.publicKey ||
      existing.direction !== peer.direction;
    if (changed) {
      this.clearDial(peer.id);
      this.links.get(peer.id)?.close('peer configuration changed');
    }
    if (!peer.enabled) {
      this.peers.delete(peer.id);
      this.disconnectPeer(peer.id);
      return;
    }
    this.peers.set(peer.id, peer);
    this.manualStop.delete(peer.id);
    if (this.started && this.shouldDial(peer)) {
      this.scheduleDial(peer, 0);
    }
  }

  removePeer(peerId: string): void {
    this.clearDial(peerId);
    this.manualStop.delete(peerId);
    this.dials.delete(peerId);
    this.peers.delete(peerId);
    this.peerErrors.delete(peerId);
    this.links.get(peerId)?.close('peer removed');
  }

  /** Stops reconnecting and drops the live link, keeping the peer configured. */
  disconnectPeer(peerId: string): void {
    this.clearDial(peerId);
    const peer = this.peers.get(peerId);
    if (peer) {
      this.manualStop.add(peerId);
    }
    this.links.get(peerId)?.close('manually disconnected');
  }

  connectPeer(peerId: string): 'dialing' | 'inbound-only' | 'not-started' | 'disabled' | 'unknown' {
    const peer = this.peers.get(peerId);
    if (!peer) {
      return 'unknown';
    }
    if (!peer.enabled) {
      return 'disabled';
    }
    this.manualStop.delete(peerId);
    this.clearDial(peerId);
    if (!this.started) {
      return 'not-started';
    }
    if (!this.shouldDial(peer)) {
      return 'inbound-only';
    }
    const state = this.dials.get(peerId);
    if (state) {
      state.attempts = 0;
    }
    this.scheduleDial(peer, 0);
    return 'dialing';
  }

  private statusOf(peer: PeerConfig): PeerStatus {
    const link = this.links.get(peer.id);
    const dial = this.dials.get(peer.id);
    const manual = this.manualStop.has(peer.id);
    return {
      id: peer.id,
      url: peer.url,
      publicKey: peer.publicKey,
      direction: peer.direction,
      enabled: peer.enabled,
      active: link?.isActive ?? false,
      state: link?.state ?? (manual ? 'disconnected' : 'idle'),
      attempts: dial?.attempts ?? 0,
      manualDisconnected: manual,
      lastError: this.peerErrors.get(peer.id),
    };
  }

  private recordPeerError(peerId: string, error: unknown, source: PeerErrorSource): void {
    if (!this.peers.has(peerId)) return;
    const normalized = error instanceof Error ? error : new Error(String(error));
    this.peerErrors.set(peerId, {
      message: normalized.message,
      at: Date.now(),
      source,
      code: typeof (normalized as { code?: unknown }).code === 'string'
        ? String((normalized as { code?: string }).code)
        : undefined,
    });
  }

  private clearDial(peerId: string): void {
    const state = this.dials.get(peerId);
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  }

  sendTo<T extends MessageType>(peerId: string, type: T, payload: PayloadByType[T], meta: SendMeta = {}): void {
    const link = this.links.get(peerId);
    if (!link || !link.isActive) {
      const error = new Error(`peer ${peerId} is not connected`);
      this.logger.warn('peer send failed', {
        ...errorFields(error),
        peerId,
        type,
        state: link?.state ?? 'missing',
        traceId: meta.traceId,
      });
      throw error;
    }
    link.send(type, payload, meta);
  }

  broadcastCapabilities(): void {
    const entries = this.options.localCapabilities();
    for (const link of this.links.values()) {
      if (!link.isActive || !(this.describeStates.get(link.peerId)?.capabilitySent ?? false)) {
        continue;
      }
      try {
        link.send('capability.update', { version: Date.now(), entries });
      } catch (error) {
        this.recordPeerError(link.peerId, error, 'send');
        this.logger.warn('failed to push capabilities', { peerId: link.peerId, ...errorFields(error) });
      }
    }
  }

  /** Accept an upgraded WebSocket. The first frame must be hello from a known peer. */
  accept(socket: WebSocket, request?: IncomingMessage): void {
    const remote = request?.socket?.remoteAddress ?? 'unknown';
    let settled = false;
    let errorPeerId: string | undefined;
    const timeout = setTimeout(() => finish(new Error('inbound handshake timeout')), 10000);
    timeout.unref?.();

    const cleanup = () => {
      settled = true;
      clearTimeout(timeout);
      socket.removeListener('message', onMessage);
      socket.removeListener('close', onClose);
      socket.removeListener('error', onError);
    };

    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      cleanup();
      if (error) {
        if (errorPeerId) this.recordPeerError(errorPeerId, error, 'handshake');
        this.logger.warn('inbound peer rejected', { remote, peerId: errorPeerId, ...errorFields(error) });
        try {
          socket.close(1008, error.message.slice(0, 100));
        } catch (closeError) {
          this.logger.debug('inbound peer close failed', { remote, ...errorFields(closeError) });
        }
      }
    };

    const onClose = () => finish(new Error('closed before hello'));

    const onError = (error: Error) => finish(error);

    const onMessage = (data: WebSocket.RawData) => {
      let envelope: Envelope;
      try {
        envelope = parseEnvelope(data as Buffer);
      } catch (error) {
        finish(error as Error);
        return;
      }
      if (envelope.type !== 'hello') {
        finish(new Error('first frame must be hello'));
        return;
      }
      const peerId = (envelope.payload as { nodeId?: string }).nodeId ?? envelope.from;
      const peer = this.peers.get(peerId);
      if (!peer) {
        finish(new Error(`unknown peer ${peerId}`));
        return;
      }
      errorPeerId = peerId;
      if (envelope.from !== peerId) {
        finish(new Error('hello sender does not match nodeId'));
        return;
      }
      if (peer.policy?.requireWss && !isSecureRequest(request)) {
        finish(new Error('peer requires wss'));
        return;
      }
      cleanup();
      const link = new PeerLink({
        role: 'responder',
        localId: this.options.nodeId,
        peerId,
        identity: this.options.identity,
        peerPublicKey: peer.publicKey,
        socket: socket as unknown as SocketLike,
        nonceStore: this.options.nonceStore,
        heartbeatMs: this.options.heartbeatMs,
        logger: this.logger,
        kind: this.options.kind,
        features: this.options.features,
        psk: this.options.psk,
        pskId: this.options.pskId,
        secureFrame: this.options.secureFrame,
      });
      this.attach(link, false);
      link.start();
      link.feed(envelope);
    };

    socket.on('message', onMessage);
    socket.on('close', onClose);
    socket.on('error', onError);
  }

  private shouldDial(peer: PeerConfig): boolean {
    if (peer.direction === 'inbound') {
      return false;
    }
    if (peer.direction === 'outbound') {
      return true;
    }
    // 'both': deterministic tie-break so only one side dials.
    return this.options.nodeId < peer.id;
  }

  private scheduleDial(peer: PeerConfig, delayMs: number): void {
    if (this.stopped || this.manualStop.has(peer.id)) {
      return;
    }
    const state = this.dials.get(peer.id) ?? { attempts: 0, stopped: false };
    state.stopped = false;
    this.dials.set(peer.id, state);
    state.timer = setTimeout(() => this.dial(peer), delayMs);
    state.timer.unref?.();
  }

  private dial(peer: PeerConfig): void {
    if (this.stopped) {
      return;
    }
    if (peer.policy?.requireWss && !peer.url.startsWith('wss://')) {
      this.logger.error('peer requires wss but url is not wss', { peerId: peer.id, url: peer.url });
      return;
    }
    const state = this.dials.get(peer.id);
    const socket = new WebSocket(peer.url, {
      perMessageDeflate: this.options.perMessageDeflate ?? false,
      handshakeTimeout: this.options.dialTimeoutMs ?? 10000,
    });
    let opened = false;

    socket.on('open', () => {
      opened = true;
      const link = new PeerLink({
        role: 'initiator',
        localId: this.options.nodeId,
        peerId: peer.id,
        identity: this.options.identity,
        peerPublicKey: peer.publicKey,
        socket: socket as unknown as SocketLike,
        nonceStore: this.options.nonceStore,
        heartbeatMs: this.options.heartbeatMs,
        logger: this.logger,
        kind: this.options.kind,
        features: this.options.features,
        psk: this.options.psk,
        pskId: this.options.pskId,
        secureFrame: this.options.secureFrame,
      });
      this.attach(link, true);
      link.start();
    });

    socket.on('error', (error) => {
      this.logger.warn(opened ? 'peer socket error' : 'dial failed', {
        ...errorFields(error),
        peerId: peer.id,
        url: peer.url,
        opened,
        readyState: socket.readyState,
      });
      this.recordPeerError(peer.id, error, opened ? 'socket' : 'dial');
    });

    socket.on('close', (code?: unknown, reason?: unknown) => {
      this.logger.debug('peer socket closed', {
        peerId: peer.id,
        code: typeof code === 'number' ? code : undefined,
        reason: typeof reason === 'string' ? reason : undefined,
        opened,
        readyState: socket.readyState,
      });
      if (!opened) {
        this.backoff(peer);
      }
    });
  }

  private backoff(peer: PeerConfig): void {
    if (this.stopped || this.manualStop.has(peer.id)) {
      return;
    }
    const state = this.dials.get(peer.id) ?? { attempts: 0, stopped: false };
    state.attempts += 1;
    const base = this.options.reconnectBaseMs ?? 1000;
    const max = this.options.reconnectMaxMs ?? 30000;
    const raw = Math.min(max, base * 2 ** Math.max(0, state.attempts - 1));
    const jitter = 0.5 + Math.random() * 0.5;
    const delay = Math.round(raw * jitter);
    this.dials.set(peer.id, state);
    this.logger.info('scheduling reconnect', { peerId: peer.id, delayMs: delay, attempt: state.attempts });
    this.scheduleDial(peer, delay);
  }

  private sendDescriptor(link: PeerLink, state: DescribeState): void {
    const descriptor = this.options.localDescriptor?.();
    if (!descriptor) {
      this.markReady(link, state);
      return;
    }
    try {
      link.send('peer.describe', descriptor);
      state.attempts += 1;
    } catch (error) {
      this.logger.warn('failed to send peer descriptor', { peerId: link.peerId, ...errorFields(error) });
    }
    if (state.timer) clearTimeout(state.timer);
    const timeout = this.options.describeTimeoutMs ?? 5000;
    state.timer = setTimeout(() => {
      if (state.described || !link.isActive) return;
      if (state.attempts < 3) {
        this.sendDescriptor(link, state);
      } else {
        this.recordPeerError(link.peerId, new Error('peer describe timeout'), 'describe');
        this.logger.warn('peer describe timeout', { peerId: link.peerId });
      }
    }, timeout);
    state.timer.unref?.();
  }

  private markReady(link: PeerLink, state: DescribeState): void {
    if (state.ready) return;
    state.ready = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (!state.capabilitySent) {
      try {
        link.send('capability.update', { version: Date.now(), entries: this.options.localCapabilities() });
        state.capabilitySent = true;
      } catch (error) {
        this.logger.warn('failed to send capabilities', { peerId: link.peerId, ...errorFields(error) });
      }
    }
    this.options.onPeerReady?.(link.peerId);
  }

  private handleDescribeEnvelope(link: PeerLink, envelope: Envelope): boolean {
    if (envelope.type === 'peer.describe') {
      const descriptor = envelope.payload as PeerDescriptorPayload;
      const state = this.describeStates.get(link.peerId);
      if (!state) return true;
      const error = validateDescriptor(descriptor);
      if (error) {
        this.recordPeerError(link.peerId, new Error(error), 'describe');
        this.logger.warn('invalid peer descriptor', { peerId: link.peerId, error });
        try {
          link.send('peer.describe.ack', { hash: '', accepted: false });
        } catch (sendError) {
          this.logger.debug('failed to send invalid-descriptor ack', { peerId: link.peerId, ...errorFields(sendError) });
        }
        return true;
      }
      state.described = true;
      state.descriptor = descriptor;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      this.options.onDescriptor?.(link.peerId, descriptor);
      try {
        link.send('peer.describe.ack', { hash: descriptor.hash, accepted: true });
      } catch (error) {
        this.logger.debug('failed to send descriptor ack', { peerId: link.peerId, ...errorFields(error) });
      }
      this.markReady(link, state);
      return true;
    }
    if (envelope.type === 'peer.describe.request') {
      const payload = envelope.payload as { knownHash?: string };
      const local = this.options.localDescriptor?.();
      if (local && payload.knownHash === local.hash) {
        try {
          link.send('peer.describe.ack', { hash: local.hash, accepted: true });
        } catch (error) {
          this.logger.debug('failed to send descriptor ack', { peerId: link.peerId, ...errorFields(error) });
        }
      } else if (local) {
        try {
          link.send('peer.describe', local);
        } catch (error) {
          this.logger.debug('failed to send descriptor', { peerId: link.peerId, ...errorFields(error) });
        }
      }
      return true;
    }
    if (envelope.type === 'peer.describe.ack') {
      return true;
    }
    return false;
  }

  private attach(link: PeerLink, outbound: boolean): void {
    link.on('active', () => {
      const existing = this.links.get(link.peerId);
      if (existing && existing !== link && existing.isActive) {
        this.logger.warn('duplicate link rejected', { peerId: link.peerId });
        link.close('duplicate link');
        return;
      }
      this.links.set(link.peerId, link);
      const state = this.dials.get(link.peerId);
      if (state) {
        state.attempts = 0;
      }
      this.peerErrors.delete(link.peerId);
      this.logger.info('peer connected', { peerId: link.peerId });
      const describe: DescribeState = { ready: false, described: false, capabilitySent: false, attempts: 0 };
      this.describeStates.set(link.peerId, describe);
      this.options.onPeerActive?.(link.peerId, link);
      if (link.supports('describe') && this.options.localDescriptor) {
        this.sendDescriptor(link, describe);
      } else {
        this.markReady(link, describe);
      }
    });

    link.on('message', (envelope: Envelope) => {
      if (this.handleDescribeEnvelope(link, envelope)) {
        return;
      }
      Promise.resolve(this.options.onMessage(envelope, link)).catch((error) => {
        this.logger.error('message handler failed', {
          peerId: link.peerId,
          type: envelope.type,
          ...errorFields(error),
        });
      });
    });

    link.on('linkError', (error: Error) => {
      this.recordPeerError(link.peerId, error, 'link');
      this.logger.warn('peer link error', {
        ...errorFields(error),
        peerId: link.peerId,
        state: link.state,
        epoch: link.epoch || undefined,
      });
    });

    link.on('closed', (payload?: { reason?: string }) => {
      if (payload?.reason && !['manually disconnected', 'peer removed', 'peer configuration changed', 'manager stopped'].includes(payload.reason)) {
        this.recordPeerError(link.peerId, new Error(payload.reason), 'closed');
      }
      const describe = this.describeStates.get(link.peerId);
      if (describe?.timer) clearTimeout(describe.timer);
      this.describeStates.delete(link.peerId);
      const current = this.links.get(link.peerId);
      if (current === link) {
        this.links.delete(link.peerId);
        this.options.onPeerClosed?.(link.peerId);
      }
      const peer = this.peers.get(link.peerId);
      if (!peer || !this.shouldDial(peer)) {
        return;
      }
      // A rejected duplicate link must not start a reconnect storm while the
      // surviving link is still active. Reconnect only when no active link
      // remains for this peer.
      if (!this.isActive(peer.id)) {
        this.backoff(peer);
      }
    });
  }
}


function isSecureRequest(request?: IncomingMessage): boolean {
  if (!request) return false;
  if ((request.socket as unknown as { encrypted?: boolean }).encrypted) return true;
  const forwarded = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
  return forwarded === 'https' || forwarded === 'wss';
}

function validateDescriptor(descriptor: PeerDescriptorPayload): string | undefined {
  if (!descriptor || typeof descriptor !== 'object') return 'descriptor is not an object';
  if (typeof descriptor.id !== 'string' || !descriptor.id) return 'missing id';
  if (typeof descriptor.name !== 'string' || !descriptor.name) return 'missing name';
  if (typeof descriptor.summary !== 'string') return 'missing summary';
  if (!Array.isArray(descriptor.tags) || !descriptor.tags.every((tag) => typeof tag === 'string')) return 'invalid tags';
  if (!Array.isArray(descriptor.domains)) return 'invalid domains';
  if (typeof descriptor.version !== 'string' || typeof descriptor.hash !== 'string') return 'missing version/hash';
  if (descriptor.share !== 'summary') return 'unsupported share level';
  return undefined;
}
