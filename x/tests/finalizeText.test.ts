import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { chooseFinalizedText } from '../src/session/finalizeText';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

describe('finalize text', () => {
  it('prefers a verified shorter final payload over a longer polluted draft', () => {
    expect(chooseFinalizedText({
      draftText: 'HelloHello',
      finalText: 'Hello',
      textHash: hash('Hello'),
    })).toEqual({ text: 'Hello', diverged: true, authoritative: true });
  });

  it('keeps a longer draft when no authoritative hash is available', () => {
    expect(chooseFinalizedText({
      draftText: 'partial partial',
      finalText: 'partial',
    })).toEqual({ text: 'partial partial', diverged: true, authoritative: false });
  });

  it('rejects a mismatched hash and keeps the longer draft', () => {
    expect(chooseFinalizedText({
      draftText: 'draft text',
      finalText: 'final',
      textHash: hash('other'),
    })).toEqual({ text: 'draft text', diverged: true, authoritative: false });
  });

  it('uses the final payload when it is at least as long as the draft', () => {
    expect(chooseFinalizedText({
      draftText: 'short',
      finalText: 'short and complete',
      textHash: hash('short and complete'),
    })).toEqual({ text: 'short and complete', diverged: false, authoritative: true });
  });
});
