import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

export interface AgentInstanceConfig {
  id: string;
  baseUrl: string;
  token?: string;
  workdir?: string;
  tags: string[];
  model?: string;
  maxConcurrency: number;
  enabled: boolean;
}

export interface AgentProfileConfig {
  id: string;
  internal?: boolean;
  instanceId: string;
  baseUrl: string;
  token?: string;
  model?: string;
  agent?: string;
  tags: string[];
  maxConcurrency: number;
  prompt?: string;
  readOnly?: boolean;
  enabled: boolean;
}

export interface PeerPolicy {
  canServe?: boolean;
  canCall?: boolean;
  allowedTags?: string[];
  allowedAgentIds?: string[];
  maxSessions?: number;
  maxConcurrency?: number;
  sessionTtlMs?: number;
  requireWss?: boolean;
}

export interface PeerConfig {
  id: string;
  url: string;
  publicKey: string;
  direction: 'outbound' | 'inbound' | 'both';
  enabled: boolean;
  policy?: PeerPolicy;
}

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

export interface Identity {
  publicKey: string;
  privateKey: string;
  fingerprint: string;
}

export interface PeerSelectionConfig {
  provider: 'agent-pool' | 'none';
  decisionProfile: string;
  minConfidence: number;
  timeoutMs: number;
  maxCandidates: number;
  allowTagFallback: boolean;
}

export interface RoutingConfig {
  peerSelection: PeerSelectionConfig;
}

export const DEFAULT_ROUTING: RoutingConfig = {
  peerSelection: {
    provider: 'agent-pool',
    decisionProfile: 'x-router',
    minConfidence: 0.6,
    timeoutMs: 4000,
    maxCandidates: 8,
    allowTagFallback: true,
  },
};

export function resolveRouting(input?: { peerSelection?: Partial<PeerSelectionConfig> }): RoutingConfig {
  return {
    peerSelection: { ...DEFAULT_ROUTING.peerSelection, ...(input?.peerSelection ?? {}) },
  };
}

export interface TransportConfig {
  chunkBatch: {
    enabled: boolean;
    flushIntervalMs: number;
    maxBytes: number;
    maxQueueBytes: number;
  };
  persistence: {
    enabled: boolean;
    workerTickMs: number;
    flushEveryTicks: number;
    criticalFlush: boolean;
    synchronous: 'NORMAL' | 'FULL';
    ackedCleanupEveryTicks: number;
    ackedRetentionMs: number;
    cleanupLimit: number;
    walCheckpointEveryTicks: number;
  };
  compression: {
    perMessageDeflate: boolean;
    threshold: number;
    level: number;
  };
  msgpack: { enabled: boolean };
  compact: { enabled: boolean };
}

export const DEFAULT_TRANSPORT: TransportConfig = {
  chunkBatch: { enabled: true, flushIntervalMs: 100, maxBytes: 65536, maxQueueBytes: 4 * 1024 * 1024 },
  persistence: {
    enabled: true,
    workerTickMs: 500,
    flushEveryTicks: 1,
    criticalFlush: true,
    synchronous: 'NORMAL',
    ackedCleanupEveryTicks: 60,
    ackedRetentionMs: 60 * 60 * 1000,
    cleanupLimit: 5000,
    walCheckpointEveryTicks: 60,
  },
  compression: { perMessageDeflate: true, threshold: 1024, level: 6 },
  msgpack: { enabled: true },
  compact: { enabled: true },
};

export function resolveTransport(input?: DeepPartial<TransportConfig>): TransportConfig {
  return {
    chunkBatch: { ...DEFAULT_TRANSPORT.chunkBatch, ...(input?.chunkBatch ?? {}) },
    persistence: { ...DEFAULT_TRANSPORT.persistence, ...(input?.persistence ?? {}) },
    compression: { ...DEFAULT_TRANSPORT.compression, ...(input?.compression ?? {}) },
    msgpack: { ...DEFAULT_TRANSPORT.msgpack, ...(input?.msgpack ?? {}) },
    compact: { ...DEFAULT_TRANSPORT.compact, ...(input?.compact ?? {}) },
  };
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? Partial<T[K]> : T[K] };

export interface XConfig {
  nodeId: string;
  host: string;
  port: number;
  authToken?: string;
  dataDir: string;
  configDir: string;
  maxGlobalConcurrency: number;
  contextBudgetTokens: number;
  heartbeatMs: number;
  handshakeNonceTtlMs: number;
  maxHop: number;
  llm?: LlmConfig;
  agents: AgentInstanceConfig[];
  profiles: AgentProfileConfig[];
  peers: PeerConfig[];
  identity: Identity;
  maxDepth: number;
  transport?: TransportConfig;
  agentFile?: string;
  routing?: RoutingConfig;
}

const agentsFileSchema = z.object({
  instances: z.array(
    z.object({
      id: z.string().min(1),
      baseUrl: z.string().url(),
      token: z.string().optional(),
      workdir: z.string().optional(),
      tags: z.array(z.string()).default([]),
      model: z.string().optional(),
      maxConcurrency: z.number().int().positive().default(1),
      enabled: z.boolean().default(true),
    }),
  ),
});

export const peerPolicySchema = z.object({
  canServe: z.boolean().optional(),
  canCall: z.boolean().optional(),
  allowedTags: z.array(z.string()).optional(),
  allowedAgentIds: z.array(z.string()).optional(),
  maxSessions: z.number().int().positive().optional(),
  maxConcurrency: z.number().int().positive().optional(),
  sessionTtlMs: z.number().int().positive().optional(),
  requireWss: z.boolean().optional(),
});

export const peersFileSchema = z.object({
  peers: z.array(
    z.object({
      id: z.string().min(1),
      url: z.string().min(1),
      publicKey: z.string().min(1),
      direction: z.enum(['outbound', 'inbound', 'both']).default('both'),
      enabled: z.boolean().default(true),
      policy: peerPolicySchema.optional(),
    }),
  ),
});

export const profilesFileSchema = z.object({
  profiles: z.array(
    z.object({
      id: z.string().min(1),
      instanceId: z.string().min(1).optional(),
      baseUrl: z.string().url(),
      token: z.string().optional(),
      model: z.string().optional(),
      agent: z.string().optional(),
      tags: z.array(z.string()).default([]),
      maxConcurrency: z.number().int().positive().default(1),
      prompt: z.string().optional(),
      readOnly: z.boolean().optional(),
      internal: z.boolean().optional(),
      enabled: z.boolean().default(true),
    }),
  ),
});

export function deriveProfiles(agents: AgentInstanceConfig[]): AgentProfileConfig[] {
  return agents.map((agent) => ({
    id: agent.id,
    instanceId: agent.id,
    baseUrl: agent.baseUrl,
    token: agent.token,
    model: agent.model,
    tags: agent.tags,
    maxConcurrency: agent.maxConcurrency,
    enabled: agent.enabled,
  }));
}

const transportSchema = z
  .object({
    chunkBatch: z
      .object({
        enabled: z.boolean().default(true),
        flushIntervalMs: z.number().int().positive().default(100),
        maxBytes: z.number().int().positive().default(65536),
        maxQueueBytes: z.number().int().positive().default(4 * 1024 * 1024),
      })
      .default({}),
    persistence: z
      .object({
        enabled: z.boolean().default(true),
        workerTickMs: z.number().int().positive().default(500),
        flushEveryTicks: z.number().int().positive().default(1),
        criticalFlush: z.boolean().default(true),
        synchronous: z.enum(['NORMAL', 'FULL']).default('NORMAL'),
        ackedCleanupEveryTicks: z.number().int().positive().default(60),
        ackedRetentionMs: z.number().int().positive().default(60 * 60 * 1000),
        cleanupLimit: z.number().int().positive().default(5000),
        walCheckpointEveryTicks: z.number().int().positive().default(60),
      })
      .default({}),
    compression: z
      .object({
        perMessageDeflate: z.boolean().default(true),
        threshold: z.number().int().positive().default(1024),
        level: z.number().int().min(1).max(9).default(6),
      })
      .default({}),
    msgpack: z.object({ enabled: z.boolean().default(true) }).default({}),
    compact: z.object({ enabled: z.boolean().default(true) }).default({}),
  })
  .optional();

const mainFileSchema = z.object({
  nodeId: z.string().min(1),
  host: z.string().default('0.0.0.0'),
  port: z.number().int().positive().default(8788),
  authToken: z.string().optional(),
  dataDir: z.string().default('data'),
  maxGlobalConcurrency: z.number().int().positive().default(4),
  contextBudgetTokens: z.number().int().positive().default(32000),
  heartbeatMs: z.number().int().positive().default(15000),
  handshakeNonceTtlMs: z.number().int().positive().default(30000),
  maxHop: z.number().int().min(1).max(8).default(1),
  maxDepth: z.number().int().min(1).max(16).default(3),
  agentFile: z.string().default('xagent.md'),
  routing: z
    .object({
      peerSelection: z
        .object({
          provider: z.enum(['agent-pool', 'none']).default('agent-pool'),
          decisionProfile: z.string().default('x-router'),
          minConfidence: z.number().min(0).max(1).default(0.6),
          timeoutMs: z.number().int().positive().default(4000),
          maxCandidates: z.number().int().positive().default(8),
          allowTagFallback: z.boolean().default(true),
        })
        .default({}),
    })
    .optional(),
  transport: transportSchema,
  llm: z
    .object({
      baseUrl: z.string().min(1),
      apiKey: z.string().default(''),
      model: z.string().min(1),
      timeoutMs: z.number().int().positive().optional(),
    })
    .optional(),
});

const identitySchema = z.object({
  publicKey: z.string().min(1),
  privateKey: z.string().min(1),
  fingerprint: z.string().min(1),
});

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export interface LoadConfigOptions {
  configDir?: string;
  requireIdentity?: boolean;
}

export function loadConfig(options: LoadConfigOptions = {}): XConfig {
  const configDir = resolve(options.configDir ?? process.env.X_CONFIG_DIR ?? 'config');
  const mainPath = join(configDir, 'x.json');
  if (!existsSync(mainPath)) {
    throw new Error(`missing config file: ${mainPath} (run "x init" first)`);
  }
  const main = mainFileSchema.parse(readJson(mainPath));

  const agentsPath = join(configDir, 'agents.json');
  const agents = existsSync(agentsPath) ? agentsFileSchema.parse(readJson(agentsPath)).instances : [];

  const peersPath = join(configDir, 'peers.json');
  const peers = existsSync(peersPath) ? peersFileSchema.parse(readJson(peersPath)).peers : [];

  const profilesPath = join(configDir, 'profiles.json');
  const derived = deriveProfiles(agents);
  const profiles = existsSync(profilesPath)
    ? profilesFileSchema.parse(readJson(profilesPath)).profiles.map((profile) => ({
        ...profile,
        instanceId: profile.instanceId ?? profile.id,
        enabled: profile.enabled ?? true,
      }))
    : derived;
  const routing = resolveRouting(main.routing);
  if (
    routing.peerSelection.provider === 'agent-pool' &&
    !profiles.some((profile) => profile.id === routing.peerSelection.decisionProfile) &&
    agents.length > 0
  ) {
    const base = agents[0];
    profiles.push({
      id: routing.peerSelection.decisionProfile,
      instanceId: base.id,
      baseUrl: base.baseUrl,
      token: base.token,
      model: base.model,
      tags: ['internal', 'router'],
      maxConcurrency: 1,
      internal: true,
      enabled: true,
    });
  }

  const identityPath = join(configDir, 'keys', 'identity.json');
  let identity: Identity | undefined;
  if (existsSync(identityPath)) {
    identity = identitySchema.parse(readJson(identityPath));
  } else if (options.requireIdentity !== false) {
    throw new Error(`missing identity: ${identityPath} (run "x keygen")`);
  } else {
    identity = { publicKey: '', privateKey: '', fingerprint: '' };
  }

  const envPort = process.env.X_PORT ? Number(process.env.X_PORT) : undefined;
  const envHost = process.env.X_HOST;
  const envToken = process.env.X_AUTH_TOKEN;

  return {
    nodeId: process.env.X_NODE_ID ?? main.nodeId,
    host: envHost ?? main.host,
    port: envPort ?? main.port,
    authToken: envToken ?? main.authToken,
    dataDir: resolve(configDir, '..', main.dataDir),
    configDir,
    maxGlobalConcurrency: main.maxGlobalConcurrency,
    contextBudgetTokens: main.contextBudgetTokens,
    heartbeatMs: main.heartbeatMs,
    handshakeNonceTtlMs: main.handshakeNonceTtlMs,
    maxHop: main.maxHop,
    maxDepth: main.maxDepth,
    transport: resolveTransport(main.transport),
    agentFile: resolve(configDir, main.agentFile),
    routing,
    llm: main.llm,
    agents: agents.map((a) => ({ ...a, enabled: a.enabled ?? true })),
    profiles,
    peers: peers.map((p) => ({ ...p, direction: p.direction ?? 'both', enabled: p.enabled ?? true })),
    identity,
  };
}

export function ensureRuntimeDirs(config: XConfig): void {
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(join(config.configDir, 'keys'), { recursive: true });
}
