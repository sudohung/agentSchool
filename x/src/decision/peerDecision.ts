import type { ChatMessage, PeerDescriptorPayload } from '../protocol/types';

export interface PeerCandidate {
  peerId: string;
  name: string;
  summary: string;
  tags: string[];
  domains: { id: string; description: string; examples?: string[] }[];
  whenToUse: string[];
  notFor: string[];
  health: 'healthy' | 'degraded';
  activeSessions: number;
  maxConcurrency?: number;
  descriptor?: PeerDescriptorPayload;
}

export interface PeerDecisionInput {
  text: string;
  tags?: string[];
  recentMessages?: ChatMessage[];
  candidates: PeerCandidate[];
  timeoutMs: number;
}

export interface PeerDecision {
  peerId: string;
  confidence: number;
  reason: string;
}

export interface PeerDecisionModule {
  select(input: PeerDecisionInput): Promise<PeerDecision | null>;
}
