import { describe, expect, it } from 'vitest';
import { generateIdentity, fingerprintOfPublicKey, open, seal } from '../src/connection/crypto';

describe('crypto', () => {
  const alice = generateIdentity(1024);
  const bob = generateIdentity(1024);

  it('derives a stable fingerprint', () => {
    expect(fingerprintOfPublicKey(alice.publicKey)).toBe(alice.fingerprint);
    expect(alice.fingerprint).not.toBe(bob.fingerprint);
  });

  it('seals and opens arbitrary length payloads', () => {
    const payload = 'x'.repeat(5000) + JSON.stringify({ nonce: 'abc' });
    const sealed = seal(bob.publicKey, payload);
    expect(open(bob.privateKey, sealed)).toBe(payload);
  });

  it('fails with the wrong private key', () => {
    const sealed = seal(bob.publicKey, 'secret');
    expect(() => open(alice.privateKey, sealed)).toThrow(/unwrap session key/);
  });

  it('fails when the ciphertext is tampered', () => {
    const sealed = seal(bob.publicKey, 'secret');
    const box = JSON.parse(sealed) as { d: string };
    const data = Buffer.from(box.d, 'base64');
    data[0] ^= 0xff;
    box.d = data.toString('base64');
    expect(() => open(bob.privateKey, JSON.stringify(box))).toThrow(/decrypt/);
  });
});
