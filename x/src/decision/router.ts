import { silentLogger, type Logger } from '../logger';
import type { CapabilityEntry, ChatMessage } from '../protocol/types';
import type { PeerDecisionModule, PeerCandidate } from './peerDecision';
import type { PeerDirectory } from './peerDirectory';
import type { CapabilityRegistry } from './registry';
import type { PeerSelectionConfig } from '../config/config';
import { DEFAULT_ROUTING } from '../config/config';
import { parseTarget } from './target';
import { makeRef } from './executorRef';
import type { ExecutorRef } from '../executor/types';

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
  executor?: ExecutorRef;
  agentId?: string;
  instanceId?: string;
  peerId?: string;
  peerName?: string;
  candidates: RouteCandidate[];
  traceId: string;
  confidence?: number;
  decisionSource?: 'rule' | 'llm' | 'fallback';
}

export interface RouteInput {
  text: string;
  traceId: string;
  tags?: string[];
  target?: string;
  recentMessages?: ChatMessage[];
}

export interface RouterOptions {
  registry: CapabilityRegistry;
  localNodeId?: string;
  loadOf?: (agentId: string, peerId?: string) => number;
  peerLoadOf?: (peerId: string) => number;
  isPeerActive?: (peerId: string) => boolean;
  isPeerReady?: (peerId: string) => boolean;
  peerDirectory?: PeerDirectory;
  peerDecision?: PeerDecisionModule;
  peerSelection?: PeerSelectionConfig;
  logger?: Logger;
}

export class Router {
  private readonly log: Logger;
  private readonly selection: PeerSelectionConfig;

  constructor(private readonly options: RouterOptions) {
    this.log = options.logger ?? silentLogger;
    this.selection = options.peerSelection ?? DEFAULT_ROUTING.peerSelection;
  }

  async route(input: RouteInput): Promise<RouteDecision> {
    const entries = this.options.registry.snapshot().filter((entry) => entry.status !== 'down');
    const candidates = entries.map((entry) => this.toCandidate(entry));
    const base = { candidates, traceId: input.traceId };

    if (input.target) {
      const explicit = this.resolveTarget(input.target, entries, input.tags);
      if (explicit && this.executable(explicit)) {
        return {
          ...base,
          ...this.decisionFromEntry(explicit, `explicit target "${input.target}"`),
          decisionSource: 'rule',
        };
      }
      this.log.warn('explicit target not found or not ready', {
        target: input.target,
        traceId: input.traceId,
      });
      return {
        ...base,
        kind: 'user',
        reason: `explicit target "${input.target}" is not available`,
        decisionSource: 'fallback',
      };
    }

    const localMatch = this.pickByTags(entries.filter((entry) => entry.source === 'local'), input.tags);
    if (localMatch) {
      return {
        ...base,
        ...this.decisionFromEntry(localMatch, `local agent matches tags [${(input.tags ?? []).join(', ')}]`),
        decisionSource: 'rule',
      };
    }

    const remoteEntries = entries.filter(
      (entry) => entry.source === 'peer' && entry.peerId && this.peerReady(entry.peerId),
    );
    const remotePeers = groupByPeer(remoteEntries);

    // 3. Exact tag match on remote peers.
    if (input.tags && input.tags.length > 0) {
      const exact = [...remotePeers.entries()].filter(([, group]) =>
        group.some((entry) => input.tags!.every((tag) => entry.tags.includes(tag))),
      );
      const exactGroups = new Map(exact);
      if (exact.length === 1) {
        const entry = exact[0][1][0];
        return {
          ...base,
          ...this.decisionFromEntry(entry, `peer ${entry.peerId} matches tags [${input.tags.join(', ')}]`),
          decisionSource: 'rule',
        };
      }
      if (exact.length > 1) {
        const peerCandidates = this.buildCandidates(exact.map(([peerId]) => peerId), exactGroups);
        const chosen = await this.decide(input, peerCandidates);
        if (chosen) {
          return { ...base, ...chosen };
        }
        const fallback = exact
          .map(([peerId, group]) => ({ entry: group[0], load: this.peerLoad(peerId) }))
          .sort((a, b) => a.load - b.load || a.entry.peerId!.localeCompare(b.entry.peerId!))[0].entry;
        return {
          ...base,
          ...this.decisionFromEntry(fallback, `multiple peers matched tags; fallback to least loaded ${fallback.peerId}`),
          decisionSource: 'fallback',
        };
      }
    }

    // 4. No exact tag match: semantic peer selection when descriptors exist.
    const describedPeers = [...remotePeers.keys()].filter((peerId) => this.options.peerDirectory?.get(peerId));
    if (describedPeers.length > 0) {
      const peerCandidates = this.buildCandidates(describedPeers, remotePeers);
      const chosen = await this.decide(input, peerCandidates);
      if (chosen) {
        return { ...base, ...chosen };
      }
      if (this.selection.allowTagFallback && input.tags && input.tags.length > 0) {
        const fallbackEntry = this.bestTagOverlap(peerCandidates, remotePeers, input.tags);
        if (fallbackEntry) {
          return {
            ...base,
            ...this.decisionFromEntry(
              fallbackEntry,
              `llm unavailable; fallback to tag overlap on peer ${fallbackEntry.peerId}`,
            ),
            decisionSource: 'fallback',
          };
        }
      }
    }

    // Single-primary X always has a local default. Do not leave an
    // unstructured prompt stuck in a waiting state just because no peer/tag
    // rule matched. Explicit targets still fail closed instead of silently
    // executing somewhere the caller did not ask for.
    if (!input.target) {
      const localFallback = entries
        .filter((entry) => entry.source === 'local')
        .sort((a, b) => this.loadFor(a) - this.loadFor(b) || a.agentId.localeCompare(b.agentId))[0];
      if (localFallback) {
        return {
          ...base,
          ...this.decisionFromEntry(localFallback, 'no peer decision; fallback to local primary'),
          decisionSource: 'fallback',
        };
      }
    }

    return {
      ...base,
      kind: 'user',
      reason:
        candidates.length === 0
          ? 'no healthy agent available'
          : input.target
            ? `explicit target "${input.target}" is not available; please choose an available target`
            : 'no local primary or peer decision available; please configure an agent or peer',
      decisionSource: 'fallback',
    };
  }

  private async decide(input: RouteInput, peerCandidates: PeerCandidate[]): Promise<RouteDecision | null> {
    if (!this.options.peerDecision || peerCandidates.length === 0) {
      return null;
    }
    const limited = peerCandidates.slice(0, this.selection.maxCandidates);
    if (limited.length === 0) {
      return null;
    }
    const decision = await this.options.peerDecision.select({
      text: input.text,
      tags: input.tags,
      recentMessages: input.recentMessages?.slice(-5),
      candidates: limited,
      timeoutMs: this.selection.timeoutMs,
    });
    if (!decision) {
      return null;
    }
    if (decision.confidence < this.selection.minConfidence) {
      this.log.info('peer decision below confidence threshold', {
        peerId: decision.peerId,
        confidence: decision.confidence,
      });
      return null;
    }
    const selected = this.resolvePeerAgent(decision.peerId, input.tags);
    if (!selected) {
      this.log.warn('llm selected peer without an available agent', {
        peerId: decision.peerId,
        traceId: input.traceId,
      });
      return null;
    }
    return {
      kind: 'peer',
      peerId: decision.peerId,
      peerName: this.peerName(decision.peerId),
      agentId: selected.agentId,
      instanceId: selected.instanceId,
      executor: makeRef('xpeer', decision.peerId, selected.agentId),
      reason: `llm selected peer ${decision.peerId}, agent ${selected.agentId}`,
      candidates: this.options.registry
        .snapshot()
        .filter((entry) => entry.peerId === decision.peerId)
        .map((entry) => this.toCandidate(entry)),
      traceId: input.traceId,
      confidence: decision.confidence,
      decisionSource: 'llm',
    };
  }

  private buildCandidates(peerIds: string[], groups: Map<string, CapabilityEntry[]>): PeerCandidate[] {
    const out: PeerCandidate[] = [];
    for (const peerId of peerIds) {
      const entries = groups.get(peerId) ?? [];
      if (entries.length === 0) continue;
      const descriptor = this.options.peerDirectory?.get(peerId)?.descriptor;
      if (!descriptor) continue;
      const tags = unique([
        ...descriptor.tags,
        ...entries.flatMap((entry) => entry.tags),
      ]);
      out.push({
        peerId,
        name: descriptor.name,
        summary: descriptor.summary,
        tags,
        domains: descriptor.domains,
        whenToUse: descriptor.whenToUse,
        notFor: descriptor.notFor,
        health: entries.some((entry) => entry.status === 'healthy') ? 'healthy' : 'degraded',
        activeSessions: this.options.peerLoadOf?.(peerId) ?? 0,
        maxConcurrency: entries.reduce((sum, entry) => sum + entry.maxConcurrency, 0),
        descriptor,
      });
    }
    return out;
  }

  private bestTagOverlap(
    candidates: PeerCandidate[],
    groups: Map<string, CapabilityEntry[]>,
    tags: string[],
  ): CapabilityEntry | undefined {
    let best: { peerId: string; score: number; load: number } | undefined;
    for (const candidate of candidates) {
      const score = tags.filter((tag) => candidate.tags.includes(tag)).length;
      if (score === 0) continue;
      const load = this.peerLoad(candidate.peerId);
      if (!best || score > best.score || (score === best.score && load < best.load)) {
        best = { peerId: candidate.peerId, score, load };
      }
    }
    if (!best) return undefined;
    return groups.get(best.peerId)?.[0];
  }

  private resolveTarget(
    target: string,
    entries: CapabilityEntry[],
    tags?: string[],
  ): CapabilityEntry | undefined {
    const parsed = parseTarget(target);
    if (!parsed) return undefined;
    if (parsed.kind === 'local') {
      return entries.find((entry) => entry.source === 'local' && entry.agentId === parsed.agentId);
    }
    if (parsed.agentId) {
      return entries.find(
        (entry) =>
          entry.source === 'peer' &&
          entry.peerId === parsed.peerId &&
          entry.agentId === parsed.agentId,
      );
    }
    return this.resolvePeerAgent(parsed.peerId, tags);
  }

  resolvePeerAgent(peerId: string, tags?: string[]): CapabilityEntry | undefined {
    const entries = this.options.registry
      .snapshot()
      .filter((entry) => entry.status !== 'down' && entry.source === 'peer' && entry.peerId === peerId);
    if (entries.length === 0) return undefined;
    const matched = tags && tags.length > 0
      ? entries.filter((entry) => tags.every((tag) => entry.tags.includes(tag)))
      : entries;
    const pool = matched.length > 0 ? matched : entries;
    const selected = [...pool].sort(
      (a, b) => this.loadFor(a) - this.loadFor(b) || a.agentId.localeCompare(b.agentId),
    )[0];
    if (selected && matched.length === 0 && tags && tags.length > 0) {
      this.log.warn('peer agent tag match fallback', { peerId, tags, agentId: selected.agentId });
    }
    return selected;
  }

  private executable(entry: CapabilityEntry): boolean {
    if (entry.source === 'local') return true;
    return Boolean(entry.peerId && this.peerReady(entry.peerId));
  }

  private peerName(peerId?: string): string | undefined {
    if (!peerId) return undefined;
    return this.options.peerDirectory?.get(peerId)?.descriptor.name ?? peerId;
  }

  private peerReady(peerId: string): boolean {
    return this.options.isPeerReady?.(peerId) ?? this.options.isPeerActive?.(peerId) ?? false;
  }

  private pickByTags(entries: CapabilityEntry[], tags?: string[]): CapabilityEntry | undefined {
    if (!tags || tags.length === 0) {
      return undefined;
    }
    const matched = entries.filter((entry) => tags.every((tag) => entry.tags.includes(tag)));
    if (matched.length === 0) {
      return undefined;
    }
    return matched.sort((a, b) => this.loadFor(a) - this.loadFor(b) || a.agentId.localeCompare(b.agentId))[0];
  }

  private loadFor(entry: CapabilityEntry): number {
    return entry.source === 'peer' && entry.peerId
      ? this.peerLoad(entry.peerId)
      : this.options.loadOf?.(entry.agentId, entry.peerId) ?? 0;
  }

  private peerLoad(peerId: string): number {
    return this.options.peerLoadOf?.(peerId) ?? this.options.loadOf?.('', peerId) ?? 0;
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
  ): Pick<RouteDecision, 'kind' | 'reason' | 'executor' | 'agentId' | 'instanceId' | 'peerId' | 'peerName'> {
    if (entry.source === 'local') {
      return {
        kind: 'local',
        reason,
        executor: makeRef('opencode', this.options.localNodeId ?? 'local', entry.agentId),
        agentId: entry.agentId,
        instanceId: entry.instanceId,
      };
    }
    return {
      kind: 'peer',
      reason,
      executor: makeRef('xpeer', entry.peerId ?? 'unknown', entry.agentId),
      agentId: entry.agentId,
      instanceId: entry.instanceId,
      peerId: entry.peerId,
      peerName: this.peerName(entry.peerId),
    };
  }
}

function groupByPeer(entries: CapabilityEntry[]): Map<string, CapabilityEntry[]> {
  const out = new Map<string, CapabilityEntry[]>();
  for (const entry of entries) {
    if (!entry.peerId) continue;
    const list = out.get(entry.peerId) ?? [];
    list.push(entry);
    out.set(entry.peerId, list);
  }
  return out;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
