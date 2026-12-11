import { join } from 'node:path';
import { resolveRouting, resolveTransport, type XConfig } from '../config/config';
import { fingerprintOfPublicKey } from '../connection/crypto';
import { NonceStore } from '../connection/nonceStore';
import { PeerManager } from '../connection/peerManager';
import { CapabilityRegistry } from '../decision/registry';
import { Router } from '../decision/router';
import { PeerDirectory } from '../decision/peerDirectory';
import { AgentPoolDecisionModule } from '../decision/agentPoolDecision';
import { XAgentManifest } from '../superagent/manifest';
import { OpenAiLlmDecider } from '../decision/llm';
import { createLogger, type Logger } from '../logger';
import { AgentPool, type AgentClient } from '../pool/pool';
import { SessionManager, type PeerTransport } from '../session/sessionManager';
import { GoalConfigStore } from '../goal/goalConfig';
import { GoalManager } from '../goal/goalManager';
import { InspectorConfigStore } from '../goal/inspectorConfig';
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
  persistence?: OutboxPersistence;
  goalConfigStore?: GoalConfigStore;
  inspectorStore?: InspectorConfigStore;
  sessionOptions?: {
    executionTimeoutMs?: number;
    openTimeoutMs?: number;
  };
}

export interface XNode {
  config: XConfig;
  store: Store;
  pool: AgentPool;
  registry: CapabilityRegistry;
  router: Router;
  sessions: SessionManager;
  goals: GoalManager;
  inspectors: InspectorConfigStore;
  peers: PeerManager;
  persistence: OutboxPersistence;
  manifest: XAgentManifest;
  directory: PeerDirectory;
  logger: Logger;
  start(): void;
  stop(): Promise<void>;
}

export function createXNode(config: XConfig, options: XNodeOptions): XNode {
  const logger = options.logger ?? createLogger();
  const pool = new AgentPool({
    nodeId: config.nodeId,
    profiles: config.profiles,
    globalConcurrency: config.maxGlobalConcurrency,
    logger,
    clientFactory: options.clientFactory,
  });
  const registry = new CapabilityRegistry({ local: () => pool.localCapabilities() });

  let peerManager: PeerManager | undefined;
  const peers: PeerTransport = {
    isActive: (peerId) => peerManager?.isActive(peerId) ?? false,
    isReady: (peerId) => peerManager?.isReady(peerId) ?? false,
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

  const manifest = new XAgentManifest({
    filePath: config.agentFile,
    nodeId: config.nodeId,
    profiles: config.profiles,
    logger,
  });
  manifest.reload();
  const directory = new PeerDirectory();
  const routing = config.routing ?? resolveRouting();
  const peerDecision =
    routing.peerSelection.provider === 'agent-pool'
      ? new AgentPoolDecisionModule({
          pool,
          profileId: routing.peerSelection.decisionProfile,
          logger,
        })
      : undefined;
  const router = new Router({
    registry,
    localNodeId: config.nodeId,
    logger,
    isPeerActive: (peerId) => peers.isActive(peerId),
    isPeerReady: (peerId) => peers.isReady?.(peerId) ?? peers.isActive(peerId),
    peerDirectory: directory,
    peerDecision,
    peerSelection: routing.peerSelection,
    peerLoadOf: (peerId) =>
      options.store.sessions
        .list(1000)
        .filter((session) => session.peerId === peerId && (session.status === 'running' || session.status === 'queued'))
        .length,
    loadOf: (agentId) => pool.status().find((entry) => entry.id === agentId)?.active ?? 0,
  });

  const transport = config.transport ?? resolveTransport();
  const persistence = options.persistence ?? new InlinePersistence(options.store);
  const secureMode = config.peerFrameEncryption ?? 'off';
  const features = options.features ?? buildFeatures(transport, secureMode);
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
    bindings: config.bindings,
    logger,
    executionTimeoutMs: options.sessionOptions?.executionTimeoutMs ?? config.executionTimeoutMs,
    openTimeoutMs: options.sessionOptions?.openTimeoutMs,
  });

  const goalConfigStore = options.goalConfigStore
    ?? new GoalConfigStore(join(config.configDir, 'goal.json'), logger);
  goalConfigStore.ensure();
  const inspectorStore = options.inspectorStore
    ?? new InspectorConfigStore(join(config.configDir, 'inspectors.json'), logger);
  inspectorStore.ensure();
  const goals = new GoalManager({
    nodeId: config.nodeId,
    sessions,
    pool,
    store: options.store,
    configStore: goalConfigStore,
    inspectorStore,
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
    psk: config.peerPsk,
    pskId: config.peerPskId,
    secureFrame: secureMode,
    perMessageDeflate: transport.compression.perMessageDeflate
      ? { threshold: transport.compression.threshold, zlibDeflateOptions: { level: transport.compression.level } }
      : false,
    localDescriptor: () => manifest.descriptor,
    onDescriptor: (peerId, descriptor) => {
      directory.set(peerId, descriptor);
      options.store.descriptors.upsert({
        peerId,
        version: descriptor.version,
        hash: descriptor.hash,
        descriptor: JSON.stringify(descriptor),
        status: 'ready',
      });
    },
    onPeerReady: (peerId) => {
      sessions.onPeerActive(peerId);
      logger.info('peer ready', { peerId });
    },
    logger,
    localCapabilities: () => pool.localCapabilities().map((entry) => ({ ...entry, nodeId: config.nodeId })),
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
      logger.info('peer active', { peerId });
    },
    onPeerClosed: (peerId) => {
      options.store.peers.setStatus(peerId, 'closed');
      registry.removePeer(peerId);
      directory.remove(peerId);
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
    goals,
    inspectors: inspectorStore,
    peers: peerManager,
    persistence,
    manifest,
    directory,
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
      goals.recoverOnBoot();
      pool.start();
      sessions.start();
      peerManager?.start();
      manifest.watch((result) => {
        logger.info('xagent descriptor updated', { version: result.descriptor.version, hash: result.descriptor.hash });
        peerManager?.broadcastDescribe();
      });
    },
    async stop() {
      started = false;
      manifest.stop();
      await goals.stop();
      await peerManager?.stop();
      sessions.stop();
      await persistence.close();
      await pool.stop();
    },
  };
}

function buildFeatures(
  transport: ReturnType<typeof resolveTransport>,
  secureMode: 'off' | 'preferred' | 'required',
): string[] {
  const features = ['streaming', 'question', 'permission', 'close', 'ack', 'resume', 'describe', 'interaction-ack', 'bindings'];
  if (secureMode !== 'off') features.push('secure-frame');
  if (transport.chunkBatch.enabled) features.push('batch');
  if (transport.compact.enabled) features.push('compact');
  if (transport.msgpack.enabled) features.push('msgpack');
  if (transport.compression.perMessageDeflate) features.push('deflate');
  return features;
}
