import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const MAGIC = Buffer.from('XE1');
const VERSION = 1;

export interface SecureFrame {
  epoch: string;
  seq: number;
  plaintext: Buffer;
}

export function encodeSecureFrame(
  data: string | Uint8Array,
  key: Buffer,
  epoch: string,
  seq: number,
): Uint8Array {
  const plaintext = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  const epochBytes = Buffer.from(epoch, 'utf8');
  if (epochBytes.length > 255) throw new Error('secure frame epoch is too long');
  const iv = randomBytes(12);
  const header = Buffer.alloc(MAGIC.length + 2 + epochBytes.length + 8);
  let offset = 0;
  MAGIC.copy(header, offset);
  offset += MAGIC.length;
  header[offset] = VERSION;
  offset += 1;
  header[offset] = epochBytes.length;
  offset += 1;
  epochBytes.copy(header, offset);
  offset += epochBytes.length;
  header.writeBigUInt64BE(BigInt(seq), offset);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([header, iv, ciphertext]);
}

export function decodeSecureFrame(data: Buffer | Uint8Array | string, key: Buffer): SecureFrame | undefined {
  const buffer = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data);
  if (buffer.length < MAGIC.length + 2 + 8 + 12 + 16) return undefined;
  let offset = 0;
  if (!buffer.subarray(offset, offset + MAGIC.length).equals(MAGIC)) return undefined;
  offset += MAGIC.length;
  if (buffer[offset] !== VERSION) return undefined;
  offset += 1;
  const epochLength = buffer[offset];
  offset += 1;
  if (buffer.length < offset + epochLength + 8 + 12 + 16) return undefined;
  const epoch = buffer.subarray(offset, offset + epochLength).toString('utf8');
  offset += epochLength;
  const seq = Number(buffer.readBigUInt64BE(offset));
  const header = buffer.subarray(0, offset + 8);
  offset += 8;
  const iv = buffer.subarray(offset, offset + 12);
  offset += 12;
  const ciphertext = buffer.subarray(offset);
  const tag = ciphertext.subarray(ciphertext.length - 16);
  const encrypted = ciphertext.subarray(0, ciphertext.length - 16);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    return {
      epoch,
      seq,
      plaintext: Buffer.concat([decipher.update(encrypted), decipher.final()]),
    };
  } catch {
    return undefined;
  }
}

export function isSecureFrame(data: Buffer | Uint8Array | string): boolean {
  const buffer = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data);
  return buffer.length >= MAGIC.length && buffer.subarray(0, MAGIC.length).equals(MAGIC);
}
