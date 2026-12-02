import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { TransportConfig } from '../config/config';
import { silentLogger, type Logger } from '../logger';
import type { OutboxRecord, Store } from '../store/dao';
import type { InboundSeqEntry, OutboxAppend, OutboxPersistence } from './types';
import { PERSISTENCE_WORKER_SOURCE } from './workerSource';

export interface WorkerPersistenceOptions {
  store: Store;
  dbPath: string;
  config: TransportConfig['persistence'];
  logger?: Logger;
}

type WorkerMessage =
  | { type: 'flushed'; requestId: number }
  | { type: 'error'; requestId?: number; error: string };

export class WorkerPersistence implements OutboxPersistence {
  private readonly log: Logger;
  private readonly pending = new Map<string, OutboxRecord>();
  private readonly watermarks = new Map<string, number>();
  private readonly inbound = new Map<string, number>();
  private readonly waiters = new Map<number, { resolve: () => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private worker?: Worker;
  private ready = false;
  private requestId = 1;
  private closed = false;

  constructor(private readonly options: WorkerPersistenceOptions) {
    this.log = (options.logger ?? silentLogger).child({ component: 'persistenceWorker' });
    for (const row of options.store.outbox.listPending()) {
      this.pending.set(rowKey(row), row);
    }
    for (const entry of options.store.ackWatermark.list()) {
      this.watermarks.set(key(entry.peerId, entry.sessionId, entry.turnId), entry.lastAckedSeq);
    }
    for (const entry of options.store.inboundSeq.listAll()) {
      this.inbound.set(key(entry.peerId, entry.sessionId, entry.turnId), entry.lastSeq);
    }
    this.start();
  }

  isReady(): boolean {
    return this.ready;
  }

  append(input: OutboxAppend): void {
    const id = randomUUID();
    const payload = JSON.stringify(input.payload);
    const row: OutboxRecord = {
      id,
      peerId: input.peerId,
      sessionId: input.sessionId,
      bindingId: input.bindingId,
      turnId: input.turnId,
      seq: input.seq,
      type: input.type,
      payload,
      status: 'pending',
      attempts: 0,
      createdAt: Date.now(),
    };
    this.pending.set(rowKey(row), row);
    if (input.critical && this.options.config.criticalFlush) {
      // Critical terminal events must be durable before they are sent. Write on
      // the main connection directly; the worker later applies the ack watermark.
      this.options.store.outbox.add({ ...input, id });
      return;
    }
    this.post({ type: 'append', row });
  }

  ack(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.ackUpTo(peerId, sessionId, turnId, seq);
  }

  ackUpTo(peerId: string, sessionId: string, turnId: string, seq: number): void {
    const keyName = key(peerId, sessionId, turnId);
    const current = this.watermarks.get(keyName) ?? 0;
    if (seq > current) {
      this.watermarks.set(keyName, seq);
    }
    for (const [name, row] of this.pending) {
      if (row.peerId === peerId && row.sessionId === sessionId && row.turnId === turnId && row.seq <= seq) {
        this.pending.delete(name);
      }
    }
    this.post({ type: 'ack', peerId, sessionId, turnId, seq: Math.max(current, seq) });
  }

  listPending(peerId?: string): OutboxRecord[] {
    return [...this.pending.values()].filter((row) => {
      if (peerId && row.peerId !== peerId) return false;
      const watermark = this.watermarks.get(key(row.peerId, row.sessionId, row.turnId)) ?? 0;
      return row.seq > watermark;
    });
  }

  incrementAttempt(peerId: string, sessionId: string, turnId: string, seq: number): void {
    const row = this.pending.get(key(peerId, sessionId, turnId, seq));
    if (row) row.attempts += 1;
    this.post({ type: 'attempt', peerId, sessionId, turnId, seq });
  }

  fail(peerId: string, sessionId: string, turnId: string, seq: number): void {
    this.pending.delete(key(peerId, sessionId, turnId, seq));
    this.post({ type: 'fail', peerId, sessionId, turnId, seq });
  }

  acceptInbound(peerId: string, sessionId: string, turnId: string, seq: number): boolean {
    const keyName = key(peerId, sessionId, turnId);
    const current = this.inbound.get(keyName) ?? 0;
    if (seq <= current) {
      return false;
    }
    this.inbound.set(keyName, seq);
    this.post({ type: 'inbound', peerId, sessionId, turnId, lastSeq: seq });
    return true;
  }

  lastInbound(peerId: string, sessionId: string, turnId: string): number {
    return this.inbound.get(key(peerId, sessionId, turnId)) ?? 0;
  }

  listInbound(peerId: string): InboundSeqEntry[] {
    const out: InboundSeqEntry[] = [];
    for (const [name, lastSeq] of this.inbound) {
      const [p, s, t] = name.split('|');
      if (p === peerId) out.push({ peerId: p, sessionId: s, turnId: t, lastSeq });
    }
    return out;
  }

  removeSession(sessionId: string, peerId?: string, remoteSessionId?: string): void {
    const remove = (name: string) => {
      const [p, s] = name.split('|');
      return s === sessionId || (peerId === p && (s === remoteSessionId || s === sessionId));
    };
    for (const name of [...this.pending.keys()]) {
      if (remove(name)) this.pending.delete(name);
    }
    for (const name of [...this.watermarks.keys()]) {
      if (remove(name)) this.watermarks.delete(name);
    }
    for (const name of [...this.inbound.keys()]) {
      if (remove(name)) this.inbound.delete(name);
    }
  }

  async flushCritical(): Promise<void> {
    if (!this.ready) {
      return;
    }
    const requestId = this.requestId++;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(requestId);
        reject(new Error('persistence flush timeout'));
      }, 5000);
      timer.unref?.();
      this.waiters.set(requestId, { resolve, reject, timer });
      this.post({ type: 'flush', requestId });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.worker && this.ready) {
      try {
        this.post({ type: 'shutdown' });
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          void this.worker?.terminate();
          resolve();
        }, 2000);
        timer.unref?.();
        this.worker!.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    } else {
      await this.worker?.terminate().catch(() => undefined);
    }
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('persistence worker closed'));
    }
    this.waiters.clear();
  }

  private start(): void {
    this.worker = new Worker(PERSISTENCE_WORKER_SOURCE, {
      eval: true,
      workerData: {
        dbPath: this.options.dbPath,
        tickMs: this.options.config.workerTickMs,
        flushEveryTicks: this.options.config.flushEveryTicks,
        cleanupEveryTicks: this.options.config.ackedCleanupEveryTicks,
        ackedRetentionMs: this.options.config.ackedRetentionMs,
        cleanupLimit: this.options.config.cleanupLimit,
        checkpointEveryTicks: this.options.config.walCheckpointEveryTicks,
        synchronous: this.options.config.synchronous,
        turnOutputCleanup: this.options.config.turnOutputCleanup ?? {},

      },
    });
    this.worker.on('online', () => {
      this.ready = true;
    });
    this.worker.on('message', (message: WorkerMessage) => this.onMessage(message));
    this.worker.on('error', (error) => this.log.error('persistence worker error', { error: error.message }));
    this.worker.on('exit', (code) => {
      this.ready = false;
      if (!this.closed) {
        this.log.error('persistence worker exited unexpectedly', { code });
      }
    });
  }

  private onMessage(message: WorkerMessage): void {
    if (message.type === 'flushed') {
      const waiter = this.waiters.get(message.requestId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.waiters.delete(message.requestId);
        waiter.resolve();
      }
      return;
    }
    if (message.type === 'error') {
      this.log.error('persistence worker flush failed', { error: message.error });
      if (message.requestId !== undefined) {
        const waiter = this.waiters.get(message.requestId);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.waiters.delete(message.requestId);
          waiter.reject(new Error(message.error));
        }
      }
    }
  }

  private post(message: Record<string, unknown>): void {
    if (!this.worker || !this.ready) {
      this.applyFallback(message);
      return;
    }
    try {
      this.worker.postMessage(message);
    } catch (error) {
      this.log.warn('persistence worker post failed, falling back', { error: (error as Error).message });
      this.ready = false;
      this.applyFallback(message);
    }
  }

  /** If the worker is unavailable, keep correctness by writing through the store. */
  private applyFallback(message: Record<string, unknown>): void {
    try {
      if (message.type === 'append') {
        const row = message.row as OutboxRecord;
        this.options.store.outbox.add({
          id: row.id,
          peerId: row.peerId,
          sessionId: row.sessionId,
          bindingId: row.bindingId,
          turnId: row.turnId,
          seq: row.seq,
          type: row.type,
          payload: JSON.parse(row.payload) as unknown,
        });
      } else if (message.type === 'ack' && typeof message.seq === 'number') {
        this.options.store.ackWatermark.set(String(message.peerId), String(message.sessionId), String(message.turnId), message.seq);
        this.options.store.outbox.markAckedUpTo(
          String(message.peerId),
          String(message.sessionId),
          String(message.turnId),
          message.seq,
        );
      } else if (message.type === 'inbound' && typeof message.lastSeq === 'number') {
        this.options.store.inboundSeq.accept(
          String(message.peerId),
          String(message.sessionId),
          String(message.turnId),
          message.lastSeq,
        );
      } else if (message.type === 'attempt') {
        this.options.store.outbox.incrementAttempt(
          String(message.peerId),
          String(message.sessionId),
          String(message.turnId),
          Number(message.seq),
        );
      } else if (message.type === 'fail') {
        this.options.store.outbox.markFailedExact(
          String(message.peerId),
          String(message.sessionId),
          String(message.turnId),
          Number(message.seq),
        );
      }
    } catch (error) {
      this.log.error('persistence fallback failed', { error: (error as Error).message });
    }
  }
}

function key(peerId: string, sessionId: string, turnId: string, seq?: number): string {
  return `${peerId}|${sessionId}|${turnId}${seq !== undefined ? `|${seq}` : ''}`;
}

function rowKey(row: OutboxRecord): string {
  return key(row.peerId, row.sessionId, row.turnId, row.seq);
}
