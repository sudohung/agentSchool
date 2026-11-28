import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChunkBatcher } from '../src/session/chunkBatcher';
import type { ChunkBatchSegment } from '../src/protocol/types';

afterEach(() => {
  vi.useRealTimers();
});

function makeBatcher(maxBytes = 64, interval = 100) {
  const flushes: { segments: ChunkBatchSegment[]; bytes: number }[] = [];
  const batcher = new ChunkBatcher({
    flushIntervalMs: interval,
    maxBytes,
    onFlush: (segments, bytes) => flushes.push({ segments, bytes }),
  });
  return { batcher, flushes };
}

describe('chunk batcher', () => {
  it('flushes on the interval', () => {
    vi.useFakeTimers();
    const { batcher, flushes } = makeBatcher(1024, 100);
    batcher.append('text', 'hello');
    batcher.append('reasoning', 'think');
    expect(flushes).toHaveLength(0);
    vi.advanceTimersByTime(100);
    expect(flushes).toHaveLength(1);
    expect(flushes[0].segments.map((s) => s.kind)).toEqual(['text', 'reasoning']);
    expect(flushes[0].bytes).toBe(10);
    batcher.close();
  });

  it('flushes when max bytes reached', () => {
    const { batcher, flushes } = makeBatcher(5, 1000);
    batcher.append('text', 'abc');
    batcher.append('text', 'def');
    expect(flushes).toHaveLength(1);
    expect(flushes[0].segments.map((s) => s.text).join('')).toBe('abcdef');
    batcher.close();
  });

  it('coalesces adjacent segments of the same kind without part ids', () => {
    const { batcher, flushes } = makeBatcher(1024, 1000);
    batcher.append('text', 'a');
    batcher.append('text', 'b');
    batcher.append('reasoning', 'c');
    batcher.append('text', 'd');
    batcher.close();
    expect(flushes).toHaveLength(1);
    expect(flushes[0].segments).toHaveLength(3);
  });

  it('does not emit empty batches and ignores appends after close', () => {
    const { batcher, flushes } = makeBatcher();
    batcher.close();
    batcher.append('text', 'ignored');
    batcher.flush();
    expect(flushes).toHaveLength(0);
  });
});
