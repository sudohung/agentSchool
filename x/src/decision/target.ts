export type ParsedTarget =
  | { kind: 'local'; agentId: string }
  | { kind: 'peer'; peerId: string; agentId?: string };

export function parseTarget(target: string): ParsedTarget | undefined {
  const raw = target.trim();
  if (!raw) return undefined;
  const colon = raw.indexOf(':');
  if (colon < 0) {
    return { kind: 'local', agentId: raw };
  }
  const scope = raw.slice(0, colon);
  const rest = raw.slice(colon + 1);
  if (scope === 'local') {
    const agentId = decodePart(rest);
    return agentId ? { kind: 'local', agentId } : undefined;
  }
  if (scope === 'peer') {
    const slash = rest.indexOf('/');
    const peerId = decodePart(slash >= 0 ? rest.slice(0, slash) : rest);
    const agentId = slash >= 0 ? decodePart(rest.slice(slash + 1)) : undefined;
    if (!peerId) return undefined;
    return { kind: 'peer', peerId, agentId };
  }
  return { kind: 'local', agentId: raw };
}

export function localTarget(agentId: string): string {
  return `local:${encodeURIComponent(agentId)}`;
}

export function peerTarget(peerId: string, agentId?: string): string {
  return agentId
    ? `peer:${encodeURIComponent(peerId)}/${encodeURIComponent(agentId)}`
    : `peer:${encodeURIComponent(peerId)}`;
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
