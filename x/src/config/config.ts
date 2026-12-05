import { chmodSync, existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

export type OpencodeVersion = 'auto' | 'v1' | 'v2';


export interface AgentInstanceConfig {
  id: string;
  provider?: string;
  baseUrl: string;
  token?: string;
  password?: string;
  version?: OpencodeVersion;
  workdir?: string;
  tags: string[];
  model?: string;
  maxConcurrency: number;
  endpointId?: string;
  endpointMaxConcurrency?: number;
  enabled: boolean;
}

export interface AgentProfileConfig {
  id: string;
  internal?: boolean;
  instanceId: string;
  provider?: string;
  peerId?: string;
  agentId?: string;
  providerOptions?: Record<string, unknown>;
  baseUrl: string;
  token?: string;
  password?: string;
  version?: OpencodeVersion;
  model?: string;
  agent?: string;
  workdir?: string;
  tags: string[];
  maxConcurrency: number;
  endpointId?: string;
  endpointMaxConcurrency?: number;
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

export const BUILTIN_DECISION_PROFILE_ID = 'x-router';
export const BUILTIN_DECISION_INSTANCE_ID = 'x-router';
export const BUILTIN_DECISION_TAGS = ['internal', 'router'];

export function isBuiltinDecisionProfile(profileId: string): boolean {
  return profileId === BUILTIN_DECISION_PROFILE_ID;
}

export interface PeerSelectionConfig {
  provider: 'agent-pool' | 'none';
  decisionProfile: string;
  /** Initial base URL for the built-in decision profile; persisted edits live in profiles.json. */
  decisionBaseUrl?: string;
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
    decisionProfile: BUILTIN_DECISION_PROFILE_ID,
    minConfidence: 0.6,
    timeoutMs: 20000,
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
    turnOutputCleanup: {
      enabled: boolean;
      cleanupEveryTicks: number;
      delayMs: number;
      batchSize: number;
      hardDeleteAfterMs: number;
      verifyHash: boolean;
    };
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
    ackedCleanupEveryTicks: 30,
    ackedRetentionMs: 0,
    cleanupLimit: 5000,
    walCheckpointEveryTicks: 60,
    turnOutputCleanup: {
      enabled: true,
      cleanupEveryTicks: 120,
      delayMs: 24 * 60 * 60 * 1000,
      batchSize: 200,
      hardDeleteAfterMs: 7 * 24 * 60 * 60 * 1000,
      verifyHash: true,
    },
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

export interface BindingsConfig {
  enabled: boolean;
  multi: boolean;
  maxPerSession: number;
  maxParkedPerSession: number;
  maxParkedPerPeer: number;
  parkedTtlMs: number;
  reaperIntervalMs: number;
  resumeTimeoutMs: number;
  replayMaxMessages: number;
}

export const DEFAULT_BINDINGS: BindingsConfig = {
  enabled: false,
  multi: true,
  maxPerSession: 4,
  maxParkedPerSession: 2,
  maxParkedPerPeer: 32,
  parkedTtlMs: 30 * 60 * 1000,
  reaperIntervalMs: 60 * 1000,
  resumeTimeoutMs: 20 * 1000,
  replayMaxMessages: 100,
};

export interface XConfig {
  nodeId: string;
  host: string;
  port: number;
  adminPort: number;
  authToken?: string;
  adminTotpSecret?: string;
  adminTotpEnabled?: boolean;
  peerPsk?: string;
  peerPskId?: string;
  peerFrameEncryption?: 'off' | 'preferred' | 'required';
  dataDir: string;
  configDir: string;
  maxGlobalConcurrency: number;
  contextBudgetTokens: number;
  executionTimeoutMs?: number;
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
  bindings?: BindingsConfig;
}

const agentsFileSchema = z.object({
  instances: z.array(
    z.object({
      id: z.string().min(1),
      provider: z.string().min(1).optional(),
      baseUrl: z.string().url(),
      token: z.string().optional(),
      password: z.string().optional(),
      version: z.enum(['auto', 'v1', 'v2']).optional(),
      workdir: z.string().optional(),
      tags: z.array(z.string()).default([]),
      model: z.string().optional(),
      maxConcurrency: z.number().int().positive().default(1),
      endpointId: z.string().min(1).optional(),
      endpointMaxConcurrency: z.number().int().positive().optional(),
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
      provider: z.string().min(1).optional(),
      peerId: z.string().min(1).optional(),
      agentId: z.string().min(1).optional(),
      providerOptions: z.record(z.unknown()).optional(),
      baseUrl: z.string().url(),
      token: z.string().optional(),
      password: z.string().optional(),
      version: z.enum(['auto', 'v1', 'v2']).optional(),
      model: z.string().optional(),
      agent: z.string().optional(),
      workdir: z.string().optional(),
      tags: z.array(z.string()).default([]),
      maxConcurrency: z.number().int().positive().default(1),
      endpointId: z.string().min(1).optional(),
      endpointMaxConcurrency: z.number().int().positive().optional(),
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
    provider: agent.provider,
    baseUrl: agent.baseUrl,
    token: agent.token,
    password: agent.password,
    version: agent.version,
    model: agent.model,
    workdir: agent.workdir,
    tags: agent.tags,
    maxConcurrency: agent.maxConcurrency,
    endpointId: agent.endpointId,
    endpointMaxConcurrency: agent.endpointMaxConcurrency,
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
        ackedCleanupEveryTicks: z.number().int().positive().default(30),
        ackedRetentionMs: z.number().int().nonnegative().default(0),
        cleanupLimit: z.number().int().positive().default(5000),
        walCheckpointEveryTicks: z.number().int().positive().default(60),
        turnOutputCleanup: z
          .object({
            enabled: z.boolean().default(true),
            cleanupEveryTicks: z.number().int().positive().default(120),
            delayMs: z.number().int().nonnegative().default(24 * 60 * 60 * 1000),
            batchSize: z.number().int().positive().default(200),
            hardDeleteAfterMs: z.number().int().nonnegative().default(7 * 24 * 60 * 60 * 1000),
            verifyHash: z.boolean().default(true),
          })
          .default({}),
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
  adminPort: z.number().int().positive().default(8789),
  authToken: z.string().optional(),
  adminTotpSecret: z.string().min(1).optional(),
  adminTotpEnabled: z.boolean().optional(),
  peerPsk: z.string().min(1).optional(),
  peerPskId: z.string().min(1).optional(),
  peerFrameEncryption: z.enum(['off', 'preferred', 'required']).default('preferred'),
  dataDir: z.string().default('data'),
  maxGlobalConcurrency: z.number().int().positive().default(4),
  contextBudgetTokens: z.number().int().positive().default(32000),
  executionTimeoutMs: z.number().int().positive().default(30 * 60 * 1000),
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
          decisionProfile: z.string().default(BUILTIN_DECISION_PROFILE_ID),
          decisionBaseUrl: z.string().url().optional(),
          minConfidence: z.number().min(0).max(1).default(0.6),
          timeoutMs: z.number().int().positive().default(20000),
          maxCandidates: z.number().int().positive().default(8),
          allowTagFallback: z.boolean().default(true),
        })
        .default({}),
    })
    .optional(),
  bindings: z
    .object({
      enabled: z.boolean().default(false),
      multi: z.boolean().default(true),
      maxPerSession: z.number().int().positive().default(DEFAULT_BINDINGS.maxPerSession),
      maxParkedPerSession: z.number().int().nonnegative().default(DEFAULT_BINDINGS.maxParkedPerSession),
      maxParkedPerPeer: z.number().int().nonnegative().default(DEFAULT_BINDINGS.maxParkedPerPeer),
      parkedTtlMs: z.number().int().positive().default(DEFAULT_BINDINGS.parkedTtlMs),
      reaperIntervalMs: z.number().int().positive().default(DEFAULT_BINDINGS.reaperIntervalMs),
      resumeTimeoutMs: z.number().int().positive().default(DEFAULT_BINDINGS.resumeTimeoutMs),
      replayMaxMessages: z.number().int().positive().default(DEFAULT_BINDINGS.replayMaxMessages),
    })
    .default({}),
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

function buildBuiltinDecisionProfile(
  profiles: AgentProfileConfig[],
  decisionBaseUrl: string | undefined,
): AgentProfileConfig {
  const current = profiles.find((profile) => profile.id === BUILTIN_DECISION_PROFILE_ID);
  const baseUrl = current?.baseUrl ?? decisionBaseUrl;
  if (!baseUrl) {
    throw new Error(
      'missing built-in decision agent base URL: set routing.peerSelection.decisionBaseUrl in x.json before startup',
    );
  }
  return {
    id: BUILTIN_DECISION_PROFILE_ID,
    instanceId: BUILTIN_DECISION_INSTANCE_ID,
    baseUrl,
    token: current?.token,
    password: current?.password,
    version: current?.version,
    model: current?.model,
    agent: current?.agent,
    workdir: current?.workdir,
    tags: current ? [...current.tags] : [...BUILTIN_DECISION_TAGS],
    maxConcurrency: current?.maxConcurrency ?? 1,
    endpointId: current?.endpointId,
    endpointMaxConcurrency: current?.endpointMaxConcurrency,
    internal: current?.internal ?? true,
    readOnly: current?.readOnly ?? true,
    enabled: current?.enabled ?? true,
  };
}

export interface LoadConfigOptions {
  configDir?: string;
  requireIdentity?: boolean;
}

export function saveAdminTotpSecret(configDir: string, secret: string): void {
  saveAdminTotpConfig(configDir, { adminTotpSecret: secret, adminTotpEnabled: true });
}

export function saveAdminTotpEnabled(configDir: string, enabled: boolean): void {
  saveAdminTotpConfig(configDir, { adminTotpEnabled: enabled });
}

function saveAdminTotpConfig(configDir: string, patch: Record<string, unknown>): void {
  const path = join(configDir, 'x.json');
  if (!existsSync(path)) {
    throw new Error(`missing config file: ${path}`);
  }
  const current = readJson(path) as Record<string, unknown>;
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    throw new Error(`invalid config file: ${path}`);
  }
  Object.assign(current, patch);
  writeFileSync(path, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // best effort; Windows or restricted filesystems may not support this
  }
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
  if (routing.peerSelection.provider === 'agent-pool') {
    routing.peerSelection.decisionProfile = BUILTIN_DECISION_PROFILE_ID;
    const builtin = buildBuiltinDecisionProfile(profiles, routing.peerSelection.decisionBaseUrl);
    const index = profiles.findIndex((profile) => profile.id === BUILTIN_DECISION_PROFILE_ID);
    if (index >= 0) {
      profiles[index] = builtin;
    } else {
      profiles.push(builtin);
    }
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
  const envAdminPort = process.env.X_ADMIN_PORT ? Number(process.env.X_ADMIN_PORT) : undefined;
  const envHost = process.env.X_HOST;
  const envToken = process.env.X_AUTH_TOKEN;
  const envAdminTotpSecret = process.env.X_ADMIN_TOTP_SECRET;
  const envPeerPsk = process.env.X_PEER_PSK;
  const envPeerPskId = process.env.X_PEER_PSK_ID;
  const envExecutionTimeoutMs = process.env.X_EXECUTION_TIMEOUT_MS
    ? Number(process.env.X_EXECUTION_TIMEOUT_MS)
    : undefined;
  const envPeerFrameEncryption = process.env.X_PEER_FRAME_ENCRYPTION as
    | 'off'
    | 'preferred'
    | 'required'
    | undefined;

  return {
    nodeId: process.env.X_NODE_ID ?? main.nodeId,
    host: envHost ?? main.host,
    port: envPort ?? main.port,
    adminPort: envAdminPort ?? main.adminPort,
    authToken: envToken ?? main.authToken,
    adminTotpSecret: envAdminTotpSecret ?? main.adminTotpSecret,
    adminTotpEnabled: envAdminTotpSecret ? true : main.adminTotpEnabled,
    peerPsk: envPeerPsk ?? main.peerPsk,
    peerPskId: envPeerPskId ?? main.peerPskId,
    peerFrameEncryption: envPeerFrameEncryption ?? main.peerFrameEncryption,
    dataDir: resolve(configDir, '..', main.dataDir),
    configDir,
    maxGlobalConcurrency: main.maxGlobalConcurrency,
    contextBudgetTokens: main.contextBudgetTokens,
    executionTimeoutMs: envExecutionTimeoutMs ?? main.executionTimeoutMs,
    heartbeatMs: main.heartbeatMs,
    handshakeNonceTtlMs: main.handshakeNonceTtlMs,
    maxHop: main.maxHop,
    maxDepth: main.maxDepth,
    transport: resolveTransport(main.transport),
    agentFile: resolve(configDir, main.agentFile),
    routing,
    bindings: main.bindings ?? DEFAULT_BINDINGS,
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
