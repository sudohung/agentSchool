import { resolveTransport, type XConfig } from '../config/config';
import { fingerprintOfPublicKey } from '../connection/crypto';
import { NonceStore } from '../connection/nonceStore';
import { PeerManager } from '../connection/peerManager';
import { CapabilityRegistry } from '../decision/registry';
import { Router } from '../decision/router';
import type { LlmDecider } from '../decision/llm';
import { OpenAiLlmDecider } from '../decision/llm';
import { createLogger, type Logger } from '../logger';
import { AgentPool, type AgentClient } from '../pool/pool';
import { SessionManager, type PeerTransport } from '../session/sessionManager';
import { InlinePersistence } from '../persistence/inline';
import type { OutboxPersistence } from '../persistence/types';
import type { Store } from '../store/dao';
import type { CapabilityEntry } from '../protocol/types';

export interface XNodeOptions {
  store: Store;
  logger?: Logger;
  clientFactory?: (profile: XConfig['profiles'][number], logger: Logger) => AgentClient;
  features?: string[];
  kind?: string;
  decider?: LlmDecider;
  persistence?: OutboxPersistence;
}

export interface XNode {
  config: XConfig;
  store: Store;
  pool: AgentPool;
  registry: CapabilityRegistry;
  router: Router;
  sessions: SessionManager;
  peers: PeerManager;
  persistence: OutboxPersistence;
  logger: Logger;
  start(): void;
  stop(): Promise<void>;
}

export function createXNode(config: XConfig, options: XNodeOptions): XNode {
  const logger = options.logger ?? createLogger();
  const pool = new AgentPool({
    profiles: config.profiles,
    globalConcurrency: config.maxGlobalConcurrency,
    logger,
    clientFactory: options.clientFactory,
  });
  const registry = new CapabilityRegistry({ local: () => pool.localCapabilities() });

  let peerManager: PeerManager | undefined;
  const peers: PeerTransport = {
    isActive: (peerId) => peerManager?.isActive(peerId) ?? false,
    sendTo: (peerId, type, payload, meta) => {
      if (!peerManager) {
        throw new Error('peer manager not ready');
      }
      peerManager.sendTo(peerId, type, payload, meta);
    },
    getActivePeerIds: () => peerManager?.getActivePeerIds() ?? [],
    supports: (peerId, feature) => peerManager?.supports(peerId, feature) ?? false,
    getPolicy: (peerId) => peerManager?.getPolicy(peerId),
  };

  const router = new Router({
    registry,
    logger,
    isPeerActive: (peerId) => peers.isActive(peerId),
    loadOf: (agentId) => pool.status().find((entry) => entry.id === agentId)?.active ?? 0,
    decider: options.decider ?? (config.llm ? new OpenAiLlmDecider({ config: config.llm, logger }) : undefined),
  });

  const transport = config.transport ?? resolveTransport();
  const persistence = options.persistence ?? new InlinePersistence(options.store);
  const features = options.features ?? buildFeatures(transport);
  const sessions = new SessionManager({
    nodeId: config.nodeId,
    store: options.store,
    pool,
    registry,
    router,
    peers,
    contextBudgetTokens: config.contextBudgetTokens,
    maxDepth: config.maxDepth,
    transport,
    persistence,
    logger,
  });

  peerManager = new PeerManager({
    nodeId: config.nodeId,
    identity: config.identity,
    peers: config.peers,
    nonceStore: new NonceStore({ ttlMs: config.handshakeNonceTtlMs }),
    heartbeatMs: config.heartbeatMs,
    kind: options.kind ?? 'x',
    features,
    perMessageDeflate: transport.compression.perMessageDeflate
      ? { threshold: transport.compression.threshold, zlibDeflateOptions: { level: transport.compression.level } }
      : false,
    logger,
    localCapabilities: () => pool.localCapabilities(),
    onMessage: async (envelope, link) => {
      if (envelope.type === 'capability.update') {
        const payload = envelope.payload as { version: number; entries: CapabilityEntry[] };
        const policy = peerManager?.getPolicy(link.peerId);
        if (policy?.canCall === false) {
          registry.setPeer(link.peerId, [], payload.version);
          options.store.capabilities.replaceSource('peer', [], link.peerId);
          return;
        }
        const entries = payload.entries.filter((entry) => {
          if (policy?.allowedAgentIds && !policy.allowedAgentIds.includes(entry.agentId)) {
            return false;
          }
          if (policy?.allowedTags && policy.allowedTags.length > 0 && !entry.tags.some((tag) => policy.allowedTags!.includes(tag))) {
            return false;
          }
          return true;
        });
        registry.setPeer(link.peerId, entries, payload.version);
        options.store.capabilities.replaceSource('peer', entries, link.peerId);
        return;
      }
      await sessions.handlePeerEnvelope(envelope, link.peerId);
    },
    onPeerActive: (peerId) => {
      const peer = config.peers.find((entry) => entry.id === peerId);
      if (peer) {
        options.store.peers.upsert({
          id: peer.id,
          baseUrl: peer.url,
          publicKeyFp: fingerprintOfPublicKey(peer.publicKey),
          status: 'active',
          lastSeen: Date.now(),
        });
      }
      sessions.onPeerActive(peerId);
      logger.info('peer active', { peerId });
    },
    onPeerClosed: (peerId) => {
      options.store.peers.setStatus(peerId, 'closed');
      registry.removePeer(peerId);
      sessions.onPeerClosed(peerId);
      logger.info('peer closed', { peerId });
    },
  });

  let started = false;
  return {
    config,
    store: options.store,
    pool,
    registry,
    router,
    sessions,
    peers: peerManager,
    persistence,
    logger,
    start() {
      if (started) {
        return;
      }
      started = true;
      options.store.capabilities.replaceSource('local', pool.localCapabilities());
      for (const peer of config.peers) {
        options.store.peers.upsert({
          id: peer.id,
          baseUrl: peer.url,
          publicKeyFp: fingerprintOfPublicKey(peer.publicKey),
          status: 'unknown',
          lastSeen: 0,
        });
      }
      pool.start();
      sessions.start();
      peerManager?.start();
    },
    async stop() {
      started = false;
      await peerManager?.stop();
      sessions.stop();
      await persistence.close();
      await pool.stop();
    },
  };
}

function buildFeatures(transport: ReturnType<typeof resolveTransport>): string[] {
  const features = ['streaming', 'question', 'permission', 'close', 'ack', 'resume'];
  if (transport.chunkBatch.enabled) features.push('batch');
  if (transport.compact.enabled) features.push('compact');
  if (transport.msgpack.enabled) features.push('msgpack');
  if (transport.compression.perMessageDeflate) features.push('deflate');
  return features;
}
