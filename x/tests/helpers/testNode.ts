import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { generateIdentity } from '../../src/connection/crypto';
import { deriveProfiles, type AgentInstanceConfig, type BindingsConfig, type Identity, type PeerConfig, type XConfig } from '../../src/config/config';
import type { PeerManager } from '../../src/connection/peerManager';
import type { AgentPool } from '../../src/pool/pool';
import type { CapabilityRegistry } from '../../src/decision/registry';
import type { SessionManager } from '../../src/session/sessionManager';
import { AccessServer } from '../../src/access/server';
import { PeerConfigStore } from '../../src/config/peerConfigStore';
import { ProfileConfigStore } from '../../src/config/profileConfigStore';
import { GoalConfigStore } from '../../src/goal/goalConfig';
import { createXNode } from '../../src/core/node';
import { openDatabase, closeDatabase } from '../../src/store/db';
import { Store } from '../../src/store/dao';
import { silentLogger } from '../../src/logger';

export interface CreateNodeOptions {
  nodeId: string;
  agents: Omit<AgentInstanceConfig, 'enabled'>[] | AgentInstanceConfig[];
  peers?: PeerConfig[];
  identity?: Identity;
  authToken?: string;
  adminTotpSecret?: string;
  peerPsk?: string;
  peerPskId?: string;
  peerFrameEncryption?: 'off' | 'preferred' | 'required';
  port?: number;
  contextBudgetTokens?: number;
  executionTimeoutMs?: number;
  openTimeoutMs?: number;
  bindings?: BindingsConfig;
}

export interface TestNode {
  nodeId: string;
  port: number;
  adminPort: number;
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
    adminPort: 0,
    authToken: options.authToken,
    adminTotpSecret: options.adminTotpSecret,
    peerPsk: options.peerPsk,
    peerPskId: options.peerPskId,
    peerFrameEncryption: options.peerFrameEncryption,
    dataDir: runtimeDir,
    configDir: runtimeDir,
    maxGlobalConcurrency: 4,
    contextBudgetTokens: options.contextBudgetTokens ?? 32000,
    heartbeatMs: 15000,
    handshakeNonceTtlMs: 30000,
    maxHop: 1,
    maxDepth: 3,
    agents,
    profiles: deriveProfiles(agents),
    peers: options.peers ?? [],
    identity,
    bindings: options.bindings,
  };

  const node = createXNode(config, {
    store,
    logger: silentLogger,
    sessionOptions: {
      executionTimeoutMs: options.executionTimeoutMs,
      openTimeoutMs: options.openTimeoutMs,
    },
  });
  const peerConfigs = new PeerConfigStore(join(config.configDir, 'peers.json'));
  peerConfigs.save(config.peers);
  const profileConfigs = new ProfileConfigStore(join(config.configDir, 'profiles.json'));
  profileConfigs.ensure(config.profiles);
  const goalConfigs = new GoalConfigStore(join(config.configDir, 'goal.json'), silentLogger);
  const access = new AccessServer({
    config,
    store,
    pool: node.pool,
    registry: node.registry,
    sessions: node.sessions,
    goals: node.goals,
    goalConfigs,
    inspectors: node.inspectors,
    peers: node.peers,
    peerConfigs,
    profileConfigs,
    webDir: resolve(process.cwd(), 'web'),
    logger: silentLogger,
  });

  node.start();
  await access.start();

  return {
    nodeId: options.nodeId,
    port: access.port!,
    adminPort: access.adminPort!,
    identity,
    config,
    store,
    pool: node.pool,
    sessions: node.sessions,
    registry: node.registry,
    peers: node.peers,
    access,
    peerConfigs,
    async close() {
      await access.stop();
      await node.stop();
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
