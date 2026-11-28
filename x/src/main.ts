#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadConfig, ensureRuntimeDirs, type PeerConfig } from './config/config';
import { PeerConfigStore } from './config/peerConfigStore';
import { createLogger } from './logger';
import { generateIdentity, fingerprintOfPublicKey } from './connection/crypto';
import { NonceStore } from './connection/nonceStore';
import { PeerManager } from './connection/peerManager';
import { AgentPool } from './pool/pool';
import { CapabilityRegistry } from './decision/registry';
import { Router } from './decision/router';
import { OpenAiLlmDecider } from './decision/llm';
import { SessionManager, type PeerTransport } from './session/sessionManager';
import { AccessServer } from './access/server';
import { openDatabase, closeDatabase } from './store/db';
import { Store } from './store/dao';
import type { CapabilityEntry } from './protocol/types';

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = 'true';
      } else {
        flags[key] = next;
        i += 1;
      }
    }
  }
  return flags;
}

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) {
    return fallback;
  }
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function writeJson(path: string, data: unknown, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', mode ? { mode } : undefined);
}

function configDirFrom(flags: Record<string, string>): string {
  return resolve(flags.dir ?? process.env.X_CONFIG_DIR ?? 'config');
}

function cmdKeygen(args: string[]): void {
  const flags = parseFlags(args);
  const dir = configDirFrom(flags);
  const identityPath = join(dir, 'keys', 'identity.json');
  if (existsSync(identityPath) && flags.force !== 'true') {
    throw new Error(`identity already exists at ${identityPath} (use --force to overwrite)`);
  }
  const identity = generateIdentity();
  writeJson(identityPath, identity, 0o600);
  console.log(JSON.stringify({ identity: identityPath, fingerprint: identity.fingerprint, publicKey: identity.publicKey }, null, 2));
}

function cmdIdentity(args: string[]): void {
  const flags = parseFlags(args);
  const dir = configDirFrom(flags);
  const identity = readJson<{ publicKey: string; fingerprint: string; privateKey?: string } | null>(
    join(dir, 'keys', 'identity.json'),
    null,
  );
  if (!identity) {
    throw new Error('no identity found; run "x keygen" first');
  }
  const payload =
    flags.private === 'true'
      ? identity
      : { publicKey: identity.publicKey, fingerprint: identity.fingerprint };
  console.log(JSON.stringify(payload, null, 2));
}

function cmdPeerAdd(args: string[]): void {
  const flags = parseFlags(args);
  const dir = configDirFrom(flags);
  const id = flags.id;
  const url = flags.url;
  if (!id || !url) {
    throw new Error('usage: x peer-add --id <peerId> --url <ws://host/peer> (--public-key-file <path> | --public-key <pem>)');
  }
  let publicKey = flags['public-key'];
  if (flags['public-key-file']) {
    const raw = readFileSync(resolve(flags['public-key-file']), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw;
    }
    publicKey =
      typeof parsed === 'string'
        ? parsed
        : ((parsed as { publicKey?: string }).publicKey ?? (() => {
            throw new Error('public key file must contain PEM text or an identity JSON with publicKey');
          })());
  }
  if (!publicKey) {
    throw new Error('missing public key');
  }
  const peersPath = join(dir, 'peers.json');
  const current = readJson<{ peers: PeerConfig[] }>(peersPath, { peers: [] });
  const peer: PeerConfig = {
    id,
    url,
    publicKey,
    direction: (flags.direction as PeerConfig['direction']) ?? 'both',
    enabled: true,
  };
  const index = current.peers.findIndex((p) => p.id === id);
  if (index >= 0) {
    current.peers[index] = peer;
  } else {
    current.peers.push(peer);
  }
  writeJson(peersPath, current, 0o600);
  console.log(JSON.stringify({ peer: id, fingerprint: fingerprintOfPublicKey(publicKey) }, null, 2));
}

function cmdInit(args: string[]): void {
  const flags = parseFlags(args);
  const dir = configDirFrom(flags);
  const nodeId = flags['node-id'] ?? process.env.X_NODE_ID ?? `x-${Math.random().toString(36).slice(2, 8)}`;
  const port = Number(flags.port ?? 8788);
  const xPath = join(dir, 'x.json');
  if (!existsSync(xPath)) {
    writeJson(xPath, {
      nodeId,
      host: '0.0.0.0',
      port,
      authToken: 'change-me',
      dataDir: 'data',
      maxGlobalConcurrency: 4,
      contextBudgetTokens: 32000,
      heartbeatMs: 15000,
      handshakeNonceTtlMs: 30000,
      maxHop: 1,
    });
  }
  const agentsPath = join(dir, 'agents.json');
  if (!existsSync(agentsPath)) {
    writeJson(agentsPath, {
      instances: [
        {
          id: 'oc-1',
          baseUrl: 'http://127.0.0.1:4097',
          tags: ['default'],
          maxConcurrency: 1,
          enabled: true,
        },
      ],
    });
  }
  const peersPath = join(dir, 'peers.json');
  if (!existsSync(peersPath)) {
    writeJson(peersPath, { peers: [] });
  }
  if (!existsSync(join(dir, 'keys', 'identity.json'))) {
    const identity = generateIdentity();
    writeJson(join(dir, 'keys', 'identity.json'), identity, 0o600);
    console.log(`generated identity fingerprint: ${identity.fingerprint}`);
  }
  console.log(`initialized X config at ${dir}`);
}

async function cmdServe(): Promise<void> {
  const logger = createLogger({ pretty: process.env.X_LOG_PRETTY === '1' });
  const config = loadConfig();
  ensureRuntimeDirs(config);
  const db = openDatabase(join(config.dataDir, 'x.db'));
  const store = new Store(db);
  const pool = new AgentPool({
    instances: config.agents,
    globalConcurrency: config.maxGlobalConcurrency,
    logger,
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
    logger,
    isPeerActive: (peerId) => peers.isActive(peerId),
    loadOf: (agentId) => pool.status().find((s) => s.id === agentId)?.active ?? 0,
    decider: config.llm ? new OpenAiLlmDecider({ config: config.llm, logger }) : undefined,
  });

  const sessions = new SessionManager({
    nodeId: config.nodeId,
    store,
    pool,
    registry,
    router,
    peers,
    contextBudgetTokens: config.contextBudgetTokens,
    logger,
  });

  peerManager = new PeerManager({
    nodeId: config.nodeId,
    identity: config.identity,
    peers: config.peers,
    nonceStore: new NonceStore({ ttlMs: config.handshakeNonceTtlMs }),
    heartbeatMs: config.heartbeatMs,
    logger,
    localCapabilities: () => pool.localCapabilities(),
    onMessage: async (envelope, link) => {
      if (envelope.type === 'capability.update') {
        const payload = envelope.payload as { version: number; entries: CapabilityEntry[] };
        registry.setPeer(link.peerId, payload.entries, payload.version);
        store.capabilities.replaceSource('peer', payload.entries, link.peerId);
        return;
      }
      await sessions.handlePeerEnvelope(envelope, link.peerId);
    },
    onPeerActive: (peerId) => {
      const peer = config.peers.find((p) => p.id === peerId);
      if (peer) {
        store.peers.upsert({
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
      store.peers.setStatus(peerId, 'closed');
      registry.removePeer(peerId);
      logger.info('peer closed', { peerId });
    },
  });

  const webDir = resolve(process.env.X_WEB_DIR ?? resolve(process.cwd(), 'web'));
  const peerConfigs = new PeerConfigStore(join(config.configDir, 'peers.json'));
  const access = new AccessServer({
    config,
    store,
    pool,
    registry,
    sessions,
    peers: peerManager,
    peerConfigs,
    webDir,
    logger,
  });

  pool.start();
  sessions.start();
  peerManager.start();
  store.capabilities.replaceSource('local', pool.localCapabilities());
  for (const peer of config.peers) {
    store.peers.upsert({
      id: peer.id,
      baseUrl: peer.url,
      publicKeyFp: fingerprintOfPublicKey(peer.publicKey),
      status: 'unknown',
      lastSeen: 0,
    });
  }
  await access.start();
  logger.info('X node started', {
    nodeId: config.nodeId,
    port: config.port,
    fingerprint: config.identity.fingerprint,
    agents: pool.instanceIds,
    peers: config.peers.map((p) => p.id),
  });

  const shutdown = async (signal: string) => {
    logger.info('shutting down', { signal });
    await access.stop();
    await peerManager?.stop();
    sessions.stop();
    await pool.stop();
    closeDatabase(db);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

async function main(): Promise<void> {
  const [command = 'serve', ...args] = process.argv.slice(2);
  switch (command) {
    case 'keygen':
      return cmdKeygen(args);
    case 'identity':
      return cmdIdentity(args);
    case 'peer-add':
      return cmdPeerAdd(args);
    case 'init':
      return cmdInit(args);
    case 'serve':
      return cmdServe();
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      return;
    default:
      printHelp();
      process.exitCode = 1;
  }
}

function printHelp(): void {
  console.log(`X — cross-network agent collaboration node

Usage:
  x init [--dir config] [--node-id x-a] [--port 8788]
  x keygen [--dir config] [--force]
  x identity [--dir config]
  x peer-add --id <peerId> --url <ws://host:8788/peer> --public-key-file <config/keys/identity.json>
  x serve
`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

