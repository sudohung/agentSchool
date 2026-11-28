import type { Envelope, MessageType } from '../protocol/types';

/**
 * Classifies peer envelopes before the normal SessionManager switch.
 * Manual replies are a transport-level delivery to an existing session and
 * must never enter the router or create a new remote session.
 */
export type PeerMessagePolicyKind = 'manual_reply' | 'manual_reply_ack' | 'standard';

export function classifyPeerMessage(envelope: Pick<Envelope, 'type'>): PeerMessagePolicyKind {
  const type = envelope.type as MessageType;
  if (type === 'peer.manual_reply') return 'manual_reply';
  if (type === 'peer.manual_reply_ack') return 'manual_reply_ack';
  return 'standard';
}
