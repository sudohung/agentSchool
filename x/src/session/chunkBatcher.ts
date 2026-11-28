import type { ChunkBatchSegment } from '../protocol/types';

export interface ChunkBatcherOptions {
  flushIntervalMs: number;
  maxBytes: number;
  maxQueueBytes?: number;
  onFlush: (segments: ChunkBatchSegment[], bytes: number) => void;
  now?: () => number;
}

/**
 * Aggregates text/reasoning deltas into bounded batches.
 * Flush when: timer fires, maxBytes reached, a control event arrives, or close().
 */
export class ChunkBatcher {
  private segments: ChunkBatchSegment[] = [];
  private bytes = 0;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly options: ChunkBatcherOptions) {}

  get pendingBytes(): number {
    return this.bytes;
  }

  append(kind: 'text' | 'reasoning', text: string, partId?: string): void {
    if (this.closed || !text) {
      return;
    }
    const size = Buffer.byteLength(text);
    const maxQueue = this.options.maxQueueBytes ?? this.options.maxBytes * 4;
    if (this.bytes + size > maxQueue) {
      this.flush();
    }
    const last = this.segments[this.segments.length - 1];
    if (last && last.kind === kind && !partId && !last.partId) {
      last.text += text;
    } else {
      this.segments.push({ kind, text, partId });
    }
    this.bytes += size;
    if (this.bytes >= this.options.maxBytes) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, this.options.flushIntervalMs);
      this.timer.unref?.();
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.segments.length === 0) {
      this.bytes = 0;
      return;
    }
    const segments = this.segments;
    const bytes = this.bytes;
    this.segments = [];
    this.bytes = 0;
    this.options.onFlush(segments, bytes);
  }

  close(): void {
    this.flush();
    this.closed = true;
  }
}
