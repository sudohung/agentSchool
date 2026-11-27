import { describe, expect, it } from 'vitest';
import { createEnvelope, encodeEnvelope, parseEnvelope, ProtocolError, isHandshakeType } from '../src/protocol/envelope';
import { Deduplicator } from '../src/protocol/dedupe';

describe('envelope', () => {
  it('creates and parses a valid envelope', () => {
    const envelope = createEnvelope({
      type: 'prompt',
      from: 'x-a',
      to: 'x-b',
      payload: { sessionId: 's1', text: 'hi' },
      corrId: 's1',
    });
    expect(envelope.v).toBe(1);
    expect(envelope.id).toBeTruthy();
    const parsed = parseEnvelope(encodeEnvelope(envelope));
    expect(parsed.type).toBe('prompt');
    expect(parsed.payload).toEqual({ sessionId: 's1', text: 'hi' });
    expect(parsed.corrId).toBe('s1');
  });

  it('rejects invalid json and unknown types', () => {
    expect(() => parseEnvelope('{')).toThrow(ProtocolError);
    const bad = JSON.stringify({ v: 1, id: '1', type: 'nope', ts: 1, from: 'a', traceId: 't', payload: {} });
    expect(() => parseEnvelope(bad)).toThrow(/invalid envelope/);
  });

  it('rejects oversized envelopes and self-addressed envelopes', () => {
    expect(() => parseEnvelope('x'.repeat(20), 10)).toThrow(/too large/);
    const self = createEnvelope({ type: 'ping', from: 'a', to: 'a', payload: { t: 1 } });
    expect(() => parseEnvelope(encodeEnvelope(self))).toThrow(/sender equals receiver/);
  });

  it('classifies handshake types', () => {
    expect(isHandshakeType('hello')).toBe(true);
    expect(isHandshakeType('auth_ok')).toBe(true);
    expect(isHandshakeType('prompt')).toBe(false);
  });
});

describe('deduplicator', () => {
  it('drops duplicates and expires entries', () => {
    let now = 1000;
    const dedupe = new Deduplicator({ ttlMs: 100, now: () => now });
    expect(dedupe.seen('a')).toBe(false);
    expect(dedupe.seen('a')).toBe(true);
    now = 1200;
    expect(dedupe.seen('a')).toBe(false);
  });

  it('caps the number of retained ids', () => {
    const dedupe = new Deduplicator({ maxEntries: 2, ttlMs: 100000 });
    dedupe.seen('a');
    dedupe.seen('b');
    dedupe.seen('c');
    expect(dedupe.size).toBe(2);
  });
});
