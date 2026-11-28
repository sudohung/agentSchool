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

export interface PeerConfig {
  id: string;
  url: string;
  publicKey: string;
  direction: 'outbound' | 'inbound' | 'both';
  enabled: boolean;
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
  peers: PeerConfig[];
  identity: Identity;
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

export const peersFileSchema = z.object({
  peers: z.array(
    z.object({
      id: z.string().min(1),
      url: z.string().min(1),
      publicKey: z.string().min(1),
      direction: z.enum(['outbound', 'inbound', 'both']).default('both'),
      enabled: z.boolean().default(true),
    }),
  ),
});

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
    llm: main.llm,
    agents: agents.map((a) => ({ ...a, enabled: a.enabled ?? true })),
    peers: peers.map((p) => ({ ...p, direction: p.direction ?? 'both', enabled: p.enabled ?? true })),
    identity,
  };
}

export function ensureRuntimeDirs(config: XConfig): void {
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(join(config.configDir, 'keys'), { recursive: true });
}
