export interface AgentIdentity {
  key: string;
  scope: 'local' | 'peer';
  agentId: string;
  instanceId: string;
  peerId?: string;
  peerName?: string;
}

export function agentIdentity(input: {
  scope: 'local' | 'peer';
  agentId: string;
  instanceId?: string;
  peerId?: string;
  peerName?: string;
}): AgentIdentity {
  const instanceId = input.instanceId ?? input.agentId;
  const peerName = input.peerName ?? input.peerId;
  const key = input.scope === 'peer' && input.peerId
    ? `peer:${encodeSegment(input.peerId)}/${encodeSegment(instanceId)}/${encodeSegment(input.agentId)}`
    : `local:${encodeSegment(instanceId)}/${encodeSegment(input.agentId)}`;
  return {
    key,
    scope: input.scope,
    agentId: input.agentId,
    instanceId,
    peerId: input.peerId,
    peerName,
  };
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}
