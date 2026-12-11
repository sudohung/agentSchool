#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { loadConfig, ensureRuntimeDirs, type PeerConfig } from './config/config';
import { PeerConfigStore } from './config/peerConfigStore';
import { ProfileConfigStore } from './config/profileConfigStore';
import { GoalConfigStore } from './goal/goalConfig';
import { createFileLogger, defaultLogDir } from './logging/fileLogger';
import { errorFields } from './logger';
import { generateIdentity, fingerprintOfPublicKey } from './connection/crypto';
import { generateTotpSecret, totpUri } from './access/totp';
import { AccessServer } from './access/server';
import { createXNode } from './core/node';
import { WorkerPersistence } from './persistence/worker';
import { openDatabase, closeDatabase } from './store/db';
import { Store } from './store/dao';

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
  const nodeId =
    flags['node-id'] ?? process.env.X_NODE_ID ?? `x-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const port = Number(flags.port ?? 8788);
  const adminPort = Number(flags['admin-port'] ?? 8789);
  const decisionBaseUrl = flags['decision-base-url'];
  const adminTotpSecret = flags['admin-totp'] ? generateTotpSecret() : undefined;
  const xPath = join(dir, 'x.json');
  const createdConfig = !existsSync(xPath);
  if (createdConfig) {
    writeJson(xPath, {
      nodeId,
      host: '0.0.0.0',
      port,
      adminPort,
      authToken: 'change-me',
      ...(adminTotpSecret ? { adminTotpSecret } : {}),
      dataDir: 'data',
      maxGlobalConcurrency: 4,
      contextBudgetTokens: 32000,
      executionTimeoutMs: 30 * 60 * 1000,
      heartbeatMs: 15000,
      handshakeNonceTtlMs: 30000,
      maxHop: 1,
      maxDepth: 3,
      agentFile: 'xagent.md',
      routing: {
        peerSelection: {
          provider: 'agent-pool',
          decisionProfile: 'x-router',
          ...(decisionBaseUrl ? { decisionBaseUrl } : {}),
          minConfidence: 0.6,
          timeoutMs: 20000,
          maxCandidates: 8,
          allowTagFallback: true,
        },
      },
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
  const agentFilePath = join(dir, 'xagent.md');
  if (!existsSync(agentFilePath)) {
    writeFileSync(
      agentFilePath,
      `---\ndescription: X node ${nodeId}\ntags: [general]\nxagent:\n  id: ${nodeId}\n  name: ${nodeId}\n  summary: X SuperAgent node ${nodeId}\n  version: 1\n  domains:\n    - id: general\n      description: General purpose local agent node\n  when_to_use:\n    - General tasks delegated to this X node\n  not_for: []\n  limits:\n    max_concurrent_sessions: 4\nshare: summary\n---\n\n# ${nodeId}\n`,
    );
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
  if (createdConfig && adminTotpSecret) {
    console.log(`admin TOTP secret: ${adminTotpSecret}`);
    console.log(`admin TOTP URI: ${totpUri(adminTotpSecret, nodeId)}`);
  }
  console.log(`initialized X config at ${dir}`);
}

async function cmdServe(): Promise<void> {
  const config = loadConfig();
  ensureRuntimeDirs(config);
  const { logger, close: closeLogs } = createFileLogger({
    dir: resolve(process.env.X_LOG_DIR ?? defaultLogDir(config.dataDir)),
    pretty: process.env.X_LOG_PRETTY === '1',
  });
  let fatalHandling = false;
  const handleUncaught = async (error: unknown) => {
    logger.error('uncaught exception', errorFields(error));
    if (fatalHandling) return;
    fatalHandling = true;
    try {
      await closeLogs();
    } finally {
      process.exit(1);
    }
  };
  process.on('uncaughtException', (error) => {
    void handleUncaught(error);
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled rejection', errorFields(reason));
  });
  const db = openDatabase(join(config.dataDir, 'x.db'));
  const store = new Store(db);
  const transport = config.transport!;
  const persistence = transport.persistence.enabled
    ? new WorkerPersistence({
        store,
        dbPath: join(config.dataDir, 'x.db'),
        config: transport.persistence,
        logger,
      })
    : undefined;
  const goalConfigs = new GoalConfigStore(join(config.configDir, 'goal.json'), logger);
  const node = createXNode(config, { store, logger, persistence, goalConfigStore: goalConfigs });
  const webDir = resolve(process.env.X_WEB_DIR ?? resolve(process.cwd(), 'web'));
  const peerConfigs = new PeerConfigStore(join(config.configDir, 'peers.json'));
  const profileConfigs = new ProfileConfigStore(join(config.configDir, 'profiles.json'));
  profileConfigs.ensure(config.profiles);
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
    webDir,
    logger,
  });

  node.start();
  await access.start();
  logger.info('X node started', {
    nodeId: config.nodeId,
    port: config.port,
    adminPort: config.adminPort,
    fingerprint: config.identity.fingerprint,
    agents: node.pool.instanceIds,
    peers: config.peers.map((p) => p.id),
  });

  const shutdown = async (signal: string) => {
    logger.info('shutting down', { signal });
    await access.stop();
    await node.stop();
    closeDatabase(db);
    await closeLogs();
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
  x init [--dir config] [--node-id random] [--port 8788] [--admin-port 8789] [--admin-totp] [--decision-base-url http://host:4097]
  x keygen [--dir config] [--force]
  x identity [--dir config]
  x peer-add --id <peerId> --url <ws://host:8788/peer> --public-key-file <config/keys/identity.json>
  x serve
`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});

