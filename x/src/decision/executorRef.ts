import type { ExecutorProviderType, ExecutorRef } from '../executor/types';
import type { RouteDecision } from './router';

export interface ResolveExecutorContext {
  localNodeId: string;
  resolvePeerAgent?: (peerId: string) => string | undefined;
}

const URI_RE = /^([a-z][a-z0-9_-]*):\/\/([^/]*)(?:\/(.*))?$/;

export function parseExecutorRef(input: string, ctx: ResolveExecutorContext): ExecutorRef | undefined {
  const raw = input.trim();
  if (!raw) return undefined;

  const uriMatch = URI_RE.exec(raw);
  if (uriMatch) {
    const provider = normalizeProvider(uriMatch[1]);
    if (!provider) return undefined;
    const nodeId = decodePart(uriMatch[2]) || undefined;
    const agentId = decodePart(uriMatch[3] ?? '');
    return makeRef(provider, nodeId, agentId);
  }

  const colon = raw.indexOf(':');
  if (colon < 0) {
    return makeRef('opencode', ctx.localNodeId, raw);
  }
  const scope = raw.slice(0, colon).toLowerCase();
  const rest = raw.slice(colon + 1);

  if (scope === 'local' || scope === 'opencode') {
    const agentId = decodePart(rest);
    return agentId ? makeRef('opencode', ctx.localNodeId, agentId) : undefined;
  }
  if (scope === 'peer' || scope === 'xpeer') {
    const slash = rest.indexOf('/');
    const peerId = decodePart(slash >= 0 ? rest.slice(0, slash) : rest);
    if (!peerId) return undefined;
    const explicitAgent = slash >= 0 ? decodePart(rest.slice(slash + 1)) : '';
    const agentId = explicitAgent || ctx.resolvePeerAgent?.(peerId) || '';
    return makeRef('xpeer', peerId, agentId);
  }
  if (scope === 'mcp' || scope === 'feishu') {
    const slash = rest.indexOf('/');
    const nodeId = decodePart(slash >= 0 ? rest.slice(0, slash) : rest);
    const agentId = slash >= 0 ? decodePart(rest.slice(slash + 1)) : '';
    if (!nodeId) return undefined;
    return makeRef(scope, nodeId, agentId);
  }

  // Unknown scope: keep the existing permissive behaviour used by parseTarget.
  return makeRef('opencode', ctx.localNodeId, raw);
}

export function localExecutorRef(localNodeId: string, agentId: string): ExecutorRef {
  return makeRef('opencode', localNodeId, agentId);
}

export function peerExecutorRef(peerId: string, agentId: string): ExecutorRef {
  return makeRef('xpeer', peerId, agentId);
}

export function executorKey(ref: ExecutorRef): string {
  return `${ref.provider}|${ref.nodeId ?? ''}|${ref.agentId}`;
}

export function executorUri(ref: ExecutorRef): string {
  return ref.uri;
}

export function makeRef(
  provider: ExecutorProviderType,
  nodeId: string | undefined,
  agentId: string,
): ExecutorRef {
  return {
    provider,
    nodeId,
    agentId,
    uri: buildUri(provider, nodeId, agentId),
  };
}

export function executorRefFromDecision(
  decision: RouteDecision | undefined,
  ctx: ResolveExecutorContext,
): ExecutorRef | undefined {
  if (!decision) return undefined;
  if (decision.executor) return decision.executor;
  if (decision.kind === 'local' && decision.agentId) {
    return localExecutorRef(ctx.localNodeId, decision.agentId);
  }
  if (decision.kind === 'peer' && decision.peerId) {
    const agentId = decision.agentId ?? ctx.resolvePeerAgent?.(decision.peerId) ?? '';
    return peerExecutorRef(decision.peerId, agentId);
  }
  return undefined;
}

function buildUri(provider: ExecutorProviderType, nodeId: string | undefined, agentId: string): string {
  if (!nodeId) {
    return `${provider}:///${encodeSeg(agentId)}`;
  }
  if (!agentId) {
    return `${provider}://${encodeSeg(nodeId)}`;
  }
  return `${provider}://${encodeSeg(nodeId)}/${encodeSeg(agentId)}`;
}

function encodeSeg(value: string): string {
  return encodeURIComponent(value);
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeProvider(value: string): ExecutorProviderType | undefined {
  const normalized = value.toLowerCase();
  if (normalized === 'opencode' || normalized === 'local') return 'opencode';
  if (normalized === 'xpeer' || normalized === 'peer') return 'xpeer';
  if (normalized === 'mcp') return 'mcp';
  if (normalized === 'feishu' || normalized === 'lark') return 'feishu';
  return undefined;
}
