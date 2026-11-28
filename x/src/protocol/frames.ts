import { decode, encode } from '@msgpack/msgpack';
import type { ChunkBatchPayload, ChunkAckPayload } from './types';

export const FRAME_VERSION = 3;
export const FRAME_BATCH = 1;
export const FRAME_ACK = 2;

export type FrameMode = 'msgpack' | 'compact';

export type DecodedFrame =
  | { type: 'chunk.batch'; epoch: string; payload: ChunkBatchPayload }
  | { type: 'chunk_ack'; epoch: string; payload: ChunkAckPayload };

const KIND_TO_CODE = { text: 0, reasoning: 1 } as const;

function toWireSegments(payload: ChunkBatchPayload): [number, string][] {
  return payload.segments.map((segment) => [KIND_TO_CODE[segment.kind], segment.text]);
}

export function encodeBatchFrame(payload: ChunkBatchPayload, epoch: string, mode: FrameMode): string | Uint8Array {
  if (mode === 'msgpack') {
    return encode([
      FRAME_VERSION,
      FRAME_BATCH,
      epoch,
      payload.sessionId,
      payload.turnId,
      payload.seq,
      toWireSegments(payload),
      payload.bytes,
    ]);
  }
  return JSON.stringify({
    v: FRAME_VERSION,
    t: 'cb',
    e: epoch,
    s: payload.sessionId,
    u: payload.turnId,
    n: payload.seq,
    p: toWireSegments(payload),
    b: payload.bytes,
  });
}

export function encodeAckFrame(payload: ChunkAckPayload, epoch: string, mode: FrameMode): string | Uint8Array {
  if (mode === 'msgpack') {
    return encode([FRAME_VERSION, FRAME_ACK, epoch, payload.sessionId, payload.turnId ?? '', payload.seq]);
  }
  return JSON.stringify({
    v: FRAME_VERSION,
    t: 'ca',
    e: epoch,
    s: payload.sessionId,
    u: payload.turnId ?? '',
    n: payload.seq,
  });
}

export function decodeFrame(data: Buffer | string | Uint8Array, isBinary: boolean): DecodedFrame | undefined {
  let value: unknown;
  if (isBinary) {
    try {
      value = decode(typeof data === 'string' ? Buffer.from(data) : data);
    } catch {
      return undefined;
    }
  } else {
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    try {
      value = JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  return value ? parseWire(value) : undefined;
}

function parseWire(value: unknown): DecodedFrame | undefined {
  if (Array.isArray(value)) {
    const [version, kind, epoch, sessionId, turnId, seq, segments, bytes] = value;
    if (version !== FRAME_VERSION || typeof epoch !== 'string') return undefined;
    if (kind === FRAME_BATCH) {
      if (typeof sessionId !== 'string' || typeof turnId !== 'string' || typeof seq !== 'number' || !Array.isArray(segments)) {
        return undefined;
      }
      return {
        type: 'chunk.batch',
        epoch,
        payload: {
          sessionId,
          turnId,
          seq,
          bytes: typeof bytes === 'number' ? bytes : 0,
          segments: parseSegments(segments),
        },
      };
    }
    if (kind === FRAME_ACK) {
      if (typeof sessionId !== 'string' || typeof seq !== 'number') return undefined;
      return {
        type: 'chunk_ack',
        epoch,
        payload: { sessionId, turnId: typeof turnId === 'string' && turnId ? turnId : undefined, seq },
      };
    }
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const frame = value as Record<string, unknown>;
  if (frame.v !== FRAME_VERSION || typeof frame.e !== 'string') return undefined;
  if (frame.t === 'cb') {
    if (typeof frame.s !== 'string' || typeof frame.u !== 'string' || typeof frame.n !== 'number' || !Array.isArray(frame.p)) {
      return undefined;
    }
    return {
      type: 'chunk.batch',
      epoch: frame.e,
      payload: {
        sessionId: frame.s,
        turnId: frame.u,
        seq: frame.n,
        bytes: typeof frame.b === 'number' ? frame.b : 0,
        segments: parseSegments(frame.p),
      },
    };
  }
  if (frame.t === 'ca') {
    if (typeof frame.s !== 'string' || typeof frame.n !== 'number') return undefined;
    return {
      type: 'chunk_ack',
      epoch: frame.e,
      payload: { sessionId: frame.s, turnId: typeof frame.u === 'string' && frame.u ? frame.u : undefined, seq: frame.n },
    };
  }
  return undefined;
}

function parseSegments(input: unknown[]): ChunkBatchPayload['segments'] {
  const out: ChunkBatchPayload['segments'] = [];
  for (const item of input) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const [code, text] = item;
    if ((code !== 0 && code !== 1) || typeof text !== 'string') continue;
    out.push({ kind: code === 0 ? 'text' : 'reasoning', text });
  }
  return out;
}
