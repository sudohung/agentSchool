import { createHash } from 'node:crypto';

export interface FinalizeTextInput {
  draftText?: string;
  finalText: string;
  textHash?: string;
}

export interface FinalizeTextResult {
  text: string;
  diverged: boolean;
  authoritative: boolean;
}

/**
 * Choose the text that should be persisted for an assistant turn.
 *
 * The upstream done payload wins whenever its hash verifies, even if the local
 * draft is longer. A longer draft is normally streaming progress, but it can
 * also be polluted by duplicated events; the hash is the only reliable signal
 * that the payload is authoritative.
 */
export function chooseFinalizedText(input: FinalizeTextInput): FinalizeTextResult {
  const authoritative = Boolean(input.textHash && sha256Hex(input.finalText) === input.textHash);
  if (input.draftText === undefined) {
    return { text: input.finalText, diverged: false, authoritative };
  }
  if (input.draftText.length > input.finalText.length) {
    return {
      text: authoritative ? input.finalText : input.draftText,
      diverged: true,
      authoritative,
    };
  }
  return { text: input.finalText, diverged: false, authoritative };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
