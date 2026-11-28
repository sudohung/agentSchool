import type { OutboxRecord, Store } from '../store/dao';
import type { InboundSeqEntry, OutboxAppend, OutboxPersistence } from './types';

/** Inline persistence used by tests and as a fallback. */
export class InlinePersistence implements OutboxPersistence {
  constructor(private readonly store: Store) {}

  append(input: OutboxAppend): void {
    this.store.outbox.add(input);
  }

  ack(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.store.ackWatermark.set(peerId, sessionId, turnId, seq);
    this.store.outbox.markAckedUpTo(peerId, sessionId, turnId, seq);
  }

  ackUpTo(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.ack(peerId, sessionId, turnId, seq);
  }

  listPending(peerId?: string): OutboxRecord[] {
    return this.store.outbox.listPending(peerId);
  }

  incrementAttempt(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.store.outbox.incrementAttempt(peerId, sessionId, turnId, seq);
  }

  fail(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.store.outbox.markFailedExact(peerId, sessionId, turnId, seq);
  }

  acceptInbound(peerId: string, sessionId: string, turnId: string, seq: number): boolean {
    return this.store.inboundSeq.accept(peerId, sessionId, turnId, seq);
  }

  lastInbound(peerId: string, sessionId: string, turnId: string): number {
    return this.store.inboundSeq.lastSeq(peerId, sessionId, turnId);
  }

  listInbound(peerId: string): InboundSeqEntry[] {
    return this.store.inboundSeq.list(peerId).map((entry) => ({ ...entry, peerId }));
  }

  pruneAcked(): void {
    this.store.outbox.pruneAcked();
  }

  async flushCritical(): Promise<void> {
    // Inline writes are synchronous.
  }

  removeSession(sessionId: string, _peerId?: string, remoteSessionId?: string): void {
    // The main store transaction removes the durable rows. Nothing to clear here.
    void sessionId;
    void remoteSessionId;
  }

  async close(): Promise<void> {
    // nothing to close
  }
}
