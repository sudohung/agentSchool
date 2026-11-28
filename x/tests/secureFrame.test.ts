import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { decodeSecureFrame, encodeSecureFrame } from '../src/protocol/secureFrame';

describe('secure peer frame', () => {
  it('round-trips a frame and binds epoch/seq', () => {
    const key = randomBytes(32);
    const encoded = encodeSecureFrame('{"type":"prompt"}', key, 'epoch-1', 7);
    const decoded = decodeSecureFrame(encoded, key);
    expect(decoded?.epoch).toBe('epoch-1');
    expect(decoded?.seq).toBe(7);
    expect(decoded?.plaintext.toString('utf8')).toBe('{"type":"prompt"}');
  });

  it('rejects a different key and tampered bytes', () => {
    const key = randomBytes(32);
    const encoded = encodeSecureFrame('payload', key, 'epoch-1', 1);
    expect(decodeSecureFrame(encoded, randomBytes(32))).toBeUndefined();
    const tampered = Buffer.from(encoded);
    tampered[tampered.length - 1] ^= 1;
    expect(decodeSecureFrame(tampered, key)).toBeUndefined();
  });
});
