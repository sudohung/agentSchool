import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  MESSAGE_TYPES,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type Envelope,
  type MessageType,
  type PayloadByType,
} from './types';

export const DEFAULT_MAX_ENVELOPE_BYTES = 1024 * 1024;

export class ProtocolError extends Error {
  constructor(message: string, readonly code = 'PROTOCOL_ERROR') {
    super(message);
    this.name = 'ProtocolError';
  }
}

const envelopeSchema = z.object({
  v: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  id: z.string().min(1),
  type: z.enum(MESSAGE_TYPES),
  ts: z.number().int().nonnegative(),
  from: z.string().min(1),
  to: z.string().min(1).optional(),
  traceId: z.string().min(1),
  corrId: z.string().min(1).optional(),
  epoch: z.string().min(1).optional(),
  origin: z.string().min(1).optional(),
  depth: z.number().int().min(0).optional(),
  payload: z.unknown(),
});

export interface CreateEnvelopeInput<T extends MessageType> {
  type: T;
  from: string;
  to?: string;
  payload: PayloadByType[T];
  corrId?: string;
  traceId?: string;
  epoch?: string;
  origin?: string;
  depth?: number;
}

export function createEnvelope<T extends MessageType>(input: CreateEnvelopeInput<T>): Envelope<PayloadByType[T]> {
  return {
    v: PROTOCOL_VERSION,
    id: randomUUID(),
    type: input.type,
    ts: Date.now(),
    from: input.from,
    to: input.to,
    traceId: input.traceId ?? randomUUID(),
    corrId: input.corrId,
    epoch: input.epoch,
    origin: input.origin,
    depth: input.depth,
    payload: input.payload,
  };
}

export function encodeEnvelope(envelope: Envelope<unknown>): string {
  return JSON.stringify(envelope);
}

export function parseEnvelope(raw: string | Buffer, maxBytes = DEFAULT_MAX_ENVELOPE_BYTES): Envelope {
  const size = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(raw);
  if (size > maxBytes) {
    throw new ProtocolError(`envelope too large: ${size} > ${maxBytes}`, 'ENVELOPE_TOO_LARGE');
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw);
  } catch {
    throw new ProtocolError('envelope is not valid JSON', 'INVALID_JSON');
  }
  const result = envelopeSchema.safeParse(json);
  if (!result.success) {
    throw new ProtocolError(`invalid envelope: ${result.error.issues.map((i) => i.path.join('.')).join(', ')}`, 'INVALID_ENVELOPE');
  }
  if (result.data.to && result.data.from === result.data.to) {
    throw new ProtocolError('envelope sender equals receiver', 'SELF_ADDRESSED');
  }
  return result.data as Envelope;
}

export function isHandshakeType(type: MessageType): boolean {
  return type === 'hello' || type === 'challenge' || type === 'auth' || type === 'auth_ok';
}

export function supportsProtocol(version: number): boolean {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly number[]).includes(version);
}

export function isHeartbeatType(type: MessageType): boolean {
  return type === 'ping' || type === 'pong';
}
