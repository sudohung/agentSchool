import { describe, expect, it } from 'vitest';
import { decodeFrame, encodeAckFrame, encodeBatchFrame } from '../src/protocol/frames';
import type { ChunkBatchPayload } from '../src/protocol/types';

const payload: ChunkBatchPayload = {
  sessionId: 's-1',
  turnId: 't-1',
  seq: 7,
  bytes: 18,
  segments: [
    { kind: 'text', text: 'hello ' },
    { kind: 'reasoning', text: 'thinking' },
    { kind: 'text', text: 'world' },
  ],
};

describe('wire frames', () => {
  it('round-trips a MessagePack batch frame', () => {
    const frame = encodeBatchFrame(payload, 'epoch-1', 'msgpack');
    const decoded = decodeFrame(frame, true);
    expect(decoded?.type).toBe('chunk.batch');
    expect(decoded?.epoch).toBe('epoch-1');
    expect(decoded?.payload).toMatchObject({ sessionId: 's-1', turnId: 't-1', seq: 7, bytes: 18 });
    if (decoded?.type === 'chunk.batch') {
      expect(decoded.payload.segments).toEqual(payload.segments);
    }
  });

  it('round-trips a compact JSON batch frame', () => {
    const frame = encodeBatchFrame(payload, 'epoch-2', 'compact');
    const decoded = decodeFrame(frame as string, false);
    expect(decoded?.type).toBe('chunk.batch');
    if (decoded?.type === 'chunk.batch') {
      expect(decoded.payload.segments.map((s) => s.kind)).toEqual(['text', 'reasoning', 'text']);
    }
  });

  it('round-trips ack frames and rejects malformed frames', () => {
    const binary = decodeFrame(encodeAckFrame({ sessionId: 's-1', turnId: 't-1', seq: 9 }, 'e', 'msgpack'), true);
    expect(binary).toMatchObject({ type: 'chunk_ack', payload: { sessionId: 's-1', turnId: 't-1', seq: 9 } });
    const compact = decodeFrame(encodeAckFrame({ sessionId: 's-1', seq: 3 }, 'e', 'compact'), false);
    expect(compact).toMatchObject({ type: 'chunk_ack', payload: { sessionId: 's-1', seq: 3 } });
    expect(decodeFrame('{"v":2}', false)).toBeUndefined();
    expect(decodeFrame(Buffer.from([1, 2, 3]), true)).toBeUndefined();
  });

  it('drops segments with invalid kinds', () => {
    const frame = JSON.stringify({ v: 3, t: 'cb', e: 'e', s: 's', u: 't', n: 1, p: [[9, 'bad'], [0, 'ok']], b: 2 });
    const decoded = decodeFrame(frame, false);
    expect(decoded?.type).toBe('chunk.batch');
    if (decoded?.type === 'chunk.batch') {
      expect(decoded.payload.segments).toEqual([{ kind: 'text', text: 'ok' }]);
    }
  });
});
