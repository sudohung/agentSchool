import type { OutboxRecord } from '../store/dao';

export interface OutboxAppend {
  peerId: string;
  sessionId: string;
  bindingId?: string;
  turnId: string;
  seq: number;
  type: string;
  payload: unknown;
  critical?: boolean;
}

export interface InboundSeqEntry {
  peerId: string;
  sessionId: string;
  turnId: string;
  lastSeq: number;
}

export interface OutboxPersistence {
  append(input: OutboxAppend): void;
  ack(peerId: string, sessionId: string, turnId: string, seq: number): void;
  ackUpTo(peerId: string, sessionId: string, turnId: string, seq: number): void;
  listPending(peerId?: string): OutboxRecord[];
  incrementAttempt(peerId: string, sessionId: string, turnId: string, seq: number): void;
  fail?(peerId: string, sessionId: string, turnId: string, seq: number): void;
  acceptInbound(peerId: string, sessionId: string, turnId: string, seq: number): boolean;
  lastInbound(peerId: string, sessionId: string, turnId: string): number;
  listInbound(peerId: string): InboundSeqEntry[];
  flushCritical(): Promise<void>;
  removeSession?(sessionId: string, peerId?: string, remoteSessionId?: string): void;
  pruneAcked?(): void;
  close(): Promise<void>;
}
