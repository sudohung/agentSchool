import { createHash } from 'node:crypto';
import { existsSync, readFileSync, watchFile, unwatchFile } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { AgentProfileConfig } from '../config/config';
import { silentLogger, type Logger } from '../logger';
import type { PeerDescriptorPayload } from '../protocol/types';

const domainSchema = z.object({
  id: z.string().min(1),
  description: z.string().default(''),
  examples: z.array(z.string()).optional(),
});

const frontMatterSchema = z.object({
  description: z.string().optional(),
  tags: z.array(z.string()).default([]),
  share: z.string().optional(),
  xagent: z
    .object({
      id: z.string().optional(),
      name: z.string().optional(),
      summary: z.string().optional(),
      version: z.union([z.string(), z.number()]).optional(),
      tags: z.array(z.string()).optional(),
      domains: z.array(domainSchema).default([]),
      when_to_use: z.array(z.string()).default([]),
      not_for: z.array(z.string()).default([]),
      limits: z.record(z.unknown()).optional(),
    })
    .optional(),
});

export interface ManifestOptions {
  filePath?: string;
  nodeId: string;
  profiles: AgentProfileConfig[];
  logger?: Logger;
}

export interface ManifestLoadResult {
  descriptor: PeerDescriptorPayload;
  changed: boolean;
  error?: string;
  source: 'file' | 'fallback' | 'cached';
}

export class XAgentManifest {
  private readonly log: Logger;
  private current?: PeerDescriptorPayload;
  private watching = false;

  constructor(private readonly options: ManifestOptions) {
    this.log = (options.logger ?? silentLogger).child({ component: 'xagent' });
  }

  get descriptor(): PeerDescriptorPayload {
    if (!this.current) {
      this.reload();
    }
    return this.current!;
  }

  reload(): ManifestLoadResult {
    const fallback = buildFallbackDescriptor(this.options.nodeId, this.options.profiles);
    if (!this.options.filePath || !existsSync(this.options.filePath)) {
      this.current = fallback;
      return { descriptor: fallback, changed: true, source: 'fallback' };
    }
    try {
      const raw = readFileSync(this.options.filePath, 'utf8');
      const descriptor = parseManifest(raw, this.options.nodeId, this.options.profiles);
      const changed = !this.current || this.current.hash !== descriptor.hash;
      this.current = descriptor;
      return { descriptor, changed, source: 'file' };
    } catch (error) {
      const message = (error as Error).message;
      this.log.warn('xagent.md invalid, keeping previous/fallback', { error: message });
      if (!this.current) {
        this.current = fallback;
        return { descriptor: fallback, changed: true, error: message, source: 'fallback' };
      }
      return { descriptor: this.current, changed: false, error: message, source: 'cached' };
    }
  }

  watch(onChange: (result: ManifestLoadResult) => void, intervalMs = 1000): void {
    if (!this.options.filePath || this.watching) {
      return;
    }
    this.watching = true;
    watchFile(this.options.filePath, { interval: intervalMs }, () => {
      const result = this.reload();
      if (result.changed) {
        onChange(result);
      }
    });
  }

  stop(): void {
    if (this.options.filePath && this.watching) {
      unwatchFile(this.options.filePath);
      this.watching = false;
    }
  }
}

export function parseManifest(raw: string, nodeId: string, profiles: AgentProfileConfig[]): PeerDescriptorPayload {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const data = match ? parseYaml(match[1]) : {};
  const parsed = frontMatterSchema.parse(data ?? {});
  const fallback = buildFallbackDescriptor(nodeId, profiles);
  const xagent = parsed.xagent;
  const tags = unique([...(xagent?.tags ?? []), ...parsed.tags]);
  const summary =
    xagent?.summary ??
    parsed.description ??
    (tags.length > 0 ? `X node ${nodeId}: ${tags.join(', ')}` : fallback.summary);
  const domains = xagent?.domains && xagent.domains.length > 0 ? xagent.domains : fallback.domains;
  const whenToUse =
    xagent?.when_to_use && xagent.when_to_use.length > 0 ? xagent.when_to_use : fallback.whenToUse;
  const notFor = xagent?.not_for && xagent.not_for.length > 0 ? xagent.not_for : fallback.notFor;
  const limits = xagent?.limits ?? fallback.limits;
  const id = xagent?.id ?? nodeId;
  const name = xagent?.name ?? id;
  const canonical = {
    id,
    name,
    summary,
    tags,
    domains,
    whenToUse,
    notFor,
    limits,
  };
  const hash = createHash('sha256').update(JSON.stringify(canonical)).digest('base64url');
  const version = String(xagent?.version ?? hash.slice(0, 12));
  return {
    id,
    name,
    summary,
    tags,
    domains: domains.map((domain) => ({
      id: domain.id,
      description: domain.description,
      examples: domain.examples,
    })),
    whenToUse,
    notFor,
    limits,
    version,
    hash,
    share: 'summary',
  };
}

export function buildFallbackDescriptor(nodeId: string, profiles: AgentProfileConfig[]): PeerDescriptorPayload {
  const visible = profiles.filter((profile) => profile.enabled && !profile.internal);
  const tags = unique(visible.flatMap((profile) => profile.tags));
  const domains = tags.map((tag) => ({ id: tag, description: `Local capability: ${tag}` }));
  const summary =
    tags.length > 0
      ? `X node ${nodeId} providing ${tags.join(', ')}`
      : `X node ${nodeId} (no advertised profile tags)`;
  const canonical = {
    id: nodeId,
    name: nodeId,
    summary,
    tags,
    domains,
    whenToUse: tags,
    notFor: [],
    limits: { max_concurrent_sessions: visible.reduce((sum, profile) => sum + profile.maxConcurrency, 0) },
  };
  const hash = createHash('sha256').update(JSON.stringify(canonical)).digest('base64url');
  return { ...canonical, version: hash.slice(0, 12), hash, share: 'summary' };
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
