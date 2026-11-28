import { describe, expect, it } from 'vitest';
import { currentTotp, generateTotpSecret, totpUri, verifyTotp } from '../src/access/totp';

describe('totp', () => {
  it('generates a secret and verifies the current code', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    const now = 1_700_000_000_000;
    const code = currentTotp(secret, now);
    expect(verifyTotp(secret, code, now)).toBe(true);
    expect(verifyTotp(secret, code, now + 30_000)).toBe(true);
    expect(verifyTotp(secret, code, now + 120_000)).toBe(false);
  });

  it('rejects malformed codes and builds an otpauth URI', () => {
    const secret = generateTotpSecret();
    expect(verifyTotp(secret, 'abc')).toBe(false);
    expect(totpUri(secret, 'x-a')).toContain('otpauth://totp/X:x-a');
    expect(totpUri(secret, 'x-a')).toContain(`secret=${secret}`);
  });
});
