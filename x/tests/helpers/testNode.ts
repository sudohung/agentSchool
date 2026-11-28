import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { generateIdentity } from '../../src/connection/crypto';
import type { AgentInstanceConfig, Identity, PeerConfig, XConfig } from '../../src/config/config';
import type { LlmDecider } from '../../src/decision/llm';
import { NonceStore } from '../../src/connection/nonceStore';
import { PeerManager } from '../../src/connection/peerManager';
import { AgentPool } from '../../src/pool/pool';
import { CapabilityRegistry } from '../../src/decision/registry';
import { Router } from '../../src/decision/router';
import { SessionManager, type PeerTransport } from '../../src/session/sessionManager';
import { AccessServer } from '../../src/access/server';
import { PeerConfigStore } from '../../src/config/peerConfigStore';
import { openDatabase, closeDatabase } from '../../src/store/db';
import { Store } from '../../src/store/dao';
import { silentLogger } from '../../src/logger';
import type { CapabilityEntry } from '../../src/protocol/types';

export interface CreateNodeOptions {
  nodeId: string;
  agents: Omit<AgentInstanceConfig, 'enabled'>[] | AgentInstanceConfig[];
  peers?: PeerConfig[];
  identity?: Identity;
  authToken?: string;
  decider?: LlmDecider;
  port?: number;
  contextBudgetTokens?: number;
}

export interface TestNode {
  nodeId: string;
  port: number;
  identity: Identity;
  config: XConfig;
  store: Store;
  pool: AgentPool;
  sessions: SessionManager;
  registry: CapabilityRegistry;
  peers: PeerManager;
  access: AccessServer;
  peerConfigs: PeerConfigStore;
  close(): Promise<void>;
}

export async function createTestNode(options: CreateNodeOptions): Promise<TestNode> {
  const identity = options.identity ?? generateIdentity();
  const runtimeDir = mkdtempSync(join(tmpdir(), 'x-node-'));
  const db = openDatabase(':memory:');
  const store = new Store(db);
  const agents: AgentInstanceConfig[] = options.agents.map((agent) => ({
    enabled: true,
    ...agent,
  }));
  const config: XConfig = {
    nodeId: options.nodeId,
    host: '127.0.0.1',
    port: options.port ?? 0,
    authToken: options.authToken,
    dataDir: runtimeDir,
    configDir: runtimeDir,
    maxGlobalConcurrency: 4,
    contextBudgetTokens: options.contextBudgetTokens ?? 32000,
    heartbeatMs: 15000,
    handshakeNonceTtlMs: 30000,
    maxHop: 1,
    agents,
    peers: options.peers ?? [],
    identity,
  };

  const pool = new AgentPool({
    instances: agents,
    globalConcurrency: 4,
    logger: silentLogger,
    healthIntervalMs: 60000,
    healthTimeoutMs: 2000,
    acquireTimeoutMs: 5000,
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
  };

  const router = new Router({
    registry,
    isPeerActive: (peerId) => peers.isActive(peerId),
    loadOf: (agentId) => pool.status().find((s) => s.id === agentId)?.active ?? 0,
    decider: options.decider,
    logger: silentLogger,
  });

  const sessions = new SessionManager({
    nodeId: options.nodeId,
    store,
    pool,
    registry,
    router,
    peers,
    contextBudgetTokens: config.contextBudgetTokens,
    logger: silentLogger,
  });

  peerManager = new PeerManager({
    nodeId: options.nodeId,
    identity,
    peers: config.peers,
    nonceStore: new NonceStore(),
    heartbeatMs: 15000,
    logger: silentLogger,
    localCapabilities: () => pool.localCapabilities(),
    onMessage: async (envelope, link) => {
      if (envelope.type === 'capability.update') {
        const payload = envelope.payload as { version: number; entries: CapabilityEntry[] };
        registry.setPeer(link.peerId, payload.entries, payload.version);
        return;
      }
      await sessions.handlePeerEnvelope(envelope, link.peerId);
    },
    reconnectBaseMs: 100,
    reconnectMaxMs: 1000,
    dialTimeoutMs: 3000,
  });

  const peerConfigs = new PeerConfigStore(join(config.configDir, 'peers.json'));
  peerConfigs.save(config.peers);
  const access = new AccessServer({
    config,
    store,
    pool,
    registry,
    sessions,
    peers: peerManager,
    peerConfigs,
    webDir: resolve(process.cwd(), 'web'),
    logger: silentLogger,
  });

  pool.start();
  sessions.start();
  peerManager.start();
  store.capabilities.replaceSource('local', pool.localCapabilities());
  await access.start();

  return {
    nodeId: options.nodeId,
    port: access.port!,
    identity,
    config,
    store,
    pool,
    sessions,
    registry,
    peers: peerManager,
    access,
    peerConfigs,
    async close() {
      await access.stop();
      await peerManager!.stop();
      sessions.stop();
      await pool.stop();
      closeDatabase(db);
      rmSync(runtimeDir, { recursive: true, force: true });
    },
  };
}

export async function waitFor(check: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timeout waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
