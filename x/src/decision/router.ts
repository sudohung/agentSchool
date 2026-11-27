import { silentLogger, type Logger } from '../logger';
import type { CapabilityEntry } from '../protocol/types';
import type { LlmDecider } from './llm';
import type { CapabilityRegistry } from './registry';

export type RouteKind = 'local' | 'peer' | 'user';

export interface RouteCandidate {
  agentId: string;
  instanceId?: string;
  peerId?: string;
  tags: string[];
  source: 'local' | 'peer';
  load: number;
}

export interface RouteDecision {
  kind: RouteKind;
  reason: string;
  agentId?: string;
  instanceId?: string;
  peerId?: string;
  candidates: RouteCandidate[];
  traceId: string;
}

export interface RouteInput {
  text: string;
  traceId: string;
  tags?: string[];
  target?: string;
}

export interface RouterOptions {
  registry: CapabilityRegistry;
  loadOf?: (agentId: string, peerId?: string) => number;
  isPeerActive?: (peerId: string) => boolean;
  decider?: LlmDecider;
  logger?: Logger;
}

export class Router {
  private readonly log: Logger;

  constructor(private readonly options: RouterOptions) {
    this.log = options.logger ?? silentLogger;
  }

  async route(input: RouteInput): Promise<RouteDecision> {
    const entries = this.options.registry.snapshot().filter((entry) => entry.status !== 'down');
    const candidates = entries.map((entry) => this.toCandidate(entry));
    const base = { candidates, traceId: input.traceId };

    // 1. Explicit target wins.
    if (input.target) {
      const explicit = this.resolveTarget(input.target, entries);
      if (explicit) {
        return {
          ...base,
          ...this.decisionFromEntry(explicit, `explicit target "${input.target}"`),
        };
      }
      this.log.warn('explicit target not found, falling back', { target: input.target, traceId: input.traceId });
    }

    // 2. Exact tag match locally.
    const localMatch = this.pickByTags(entries.filter((e) => e.source === 'local'), input.tags);
    if (localMatch) {
      return { ...base, ...this.decisionFromEntry(localMatch, `local agent matches tags [${(input.tags ?? []).join(', ')}]`) };
    }

    // 3. Exact tag match on a connected peer (only when local has no match).
    const remoteMatch = this.pickByTags(
      entries.filter((e) => e.source === 'peer' && e.peerId && this.options.isPeerActive?.(e.peerId) !== false),
      input.tags,
    );
    if (remoteMatch) {
      return { ...base, ...this.decisionFromEntry(remoteMatch, `peer ${remoteMatch.peerId} matches tags [${(input.tags ?? []).join(', ')}]`) };
    }

    // 4. LLM fallback over healthy candidates.
    if (this.options.decider && candidates.length > 0) {
      const choice = await this.options.decider.choose({ text: input.text, candidates: entries, traceId: input.traceId });
      if (choice) {
        const entry = entries.find((e) => e.agentId === choice.agentId);
        if (entry) {
          return { ...base, ...this.decisionFromEntry(entry, `llm: ${choice.reason}`) };
        }
      }
    }

    // 5. Nothing deterministic and no LLM answer: ask the user.
    return {
      ...base,
      kind: 'user',
      reason:
        candidates.length === 0
          ? 'no healthy agent available'
          : 'no rule matched; please specify a target agent or add tags',
    };
  }

  private resolveTarget(target: string, entries: CapabilityEntry[]): CapabilityEntry | undefined {
    const [scope, id] = target.includes(':') ? target.split(':', 2) : [undefined, target];
    if (scope === 'local') {
      return entries.find((e) => e.source === 'local' && e.agentId === id);
    }
    if (scope === 'peer') {
      return entries.find((e) => e.source === 'peer' && e.peerId === id);
    }
    return (
      entries.find((e) => e.source === 'local' && e.agentId === target) ??
      entries.find((e) => e.source === 'peer' && e.agentId === target)
    );
  }

  private pickByTags(entries: CapabilityEntry[], tags?: string[]): CapabilityEntry | undefined {
    if (!tags || tags.length === 0) {
      return undefined;
    }
    const matched = entries.filter((entry) => tags.every((tag) => entry.tags.includes(tag)));
    if (matched.length === 0) {
      return undefined;
    }
    return matched.sort(
      (a, b) => this.loadFor(a) - this.loadFor(b) || a.agentId.localeCompare(b.agentId),
    )[0];
  }

  private loadFor(entry: CapabilityEntry): number {
    return this.options.loadOf?.(entry.agentId, entry.peerId) ?? 0;
  }

  private toCandidate(entry: CapabilityEntry): RouteCandidate {
    return {
      agentId: entry.agentId,
      instanceId: entry.instanceId,
      peerId: entry.peerId,
      tags: entry.tags,
      source: entry.source,
      load: this.loadFor(entry),
    };
  }

  private decisionFromEntry(
    entry: CapabilityEntry,
    reason: string,
  ): Pick<RouteDecision, 'kind' | 'reason' | 'agentId' | 'instanceId' | 'peerId'> {
    if (entry.source === 'local') {
      return { kind: 'local', reason, agentId: entry.agentId, instanceId: entry.instanceId };
    }
    return { kind: 'peer', reason, agentId: entry.agentId, instanceId: entry.instanceId, peerId: entry.peerId };
  }
}
