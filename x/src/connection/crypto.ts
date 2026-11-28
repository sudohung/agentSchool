import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import type { Identity } from '../config/config';

const OAEP = { padding: 4 /* RSA_PKCS1_OAEP_PADDING */, oaepHash: 'sha256' } as const;

export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CryptoError';
  }
}

export function fingerprintOfPublicKey(publicKeyPem: string): string {
  const key = createPublicKey(publicKeyPem);
  const der = key.export({ type: 'spki', format: 'der' }) as Buffer;
  return createHash('sha256').update(der).digest('base64url');
}

export function generateIdentity(modulusLength = 2048): Identity {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKey, privateKey, fingerprint: fingerprintOfPublicKey(publicKey) };
}

export interface FrameKeyPair {
  initiatorTx: Buffer;
  responderTx: Buffer;
}

export function deriveFrameKeys(keyA: Buffer, keyB: Buffer, linkIdValue: string): FrameKeyPair {
  const ikm = Buffer.concat([keyA, keyB]);
  const salt = Buffer.from(linkIdValue, 'utf8');
  const initiatorTx = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('x-peer-frame:a-to-b'), 32));
  const responderTx = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('x-peer-frame:b-to-a'), 32));
  return { initiatorTx, responderTx };
}

export interface PskSealedBox {
  v: 1;
  keyId?: string;
  iv: string;
  data: string;
  tag: string;
}

function derivePskKey(secret: string, nonce: string, role: 'initiator' | 'responder', keyId?: string): Buffer {
  const info = Buffer.from(`x-peer-psk-v1|${role}|${keyId ?? 'default'}`);
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.from(nonce, 'utf8'), info, 32));
}

/** Encrypt the RSA-sealed handshake payload with a pre-shared key. */
export function sealPsk(
  secret: string,
  plaintext: string,
  nonce: string,
  role: 'initiator' | 'responder',
  keyId?: string,
): PskSealedBox {
  const key = derivePskKey(secret, nonce, role, keyId);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`x-peer-psk-v1|${role}|${keyId ?? 'default'}|${nonce}`));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    v: 1,
    keyId,
    iv: iv.toString('base64'),
    data: data.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

export function openPsk(
  secret: string,
  box: PskSealedBox,
  nonce: string,
  role: 'initiator' | 'responder',
  keyId?: string,
): string {
  if (!box || box.v !== 1 || !box.iv || !box.data || !box.tag) {
    throw new CryptoError('invalid PSK sealed payload');
  }
  const key = derivePskKey(secret, nonce, role, keyId ?? box.keyId);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
    decipher.setAAD(Buffer.from(`x-peer-psk-v1|${role}|${keyId ?? 'default'}|${nonce}`));
    decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new CryptoError('PSK authentication failed');
  }
}

interface SealedBox {
  v: 1;
  k: string;
  i: string;
  d: string;
  t: string;
}

function toKeyObject(pem: string): KeyObject {
  try {
    return pem.includes('PRIVATE') ? createPrivateKey(pem) : createPublicKey(pem);
  } catch {
    throw new CryptoError('invalid PEM key');
  }
}

/** RSA-OAEP wraps an AES-256-GCM key; payload is encrypted with AES-GCM. */
export function seal(recipientPublicKeyPem: string, plaintext: string): string {
  const recipient = toKeyObject(recipientPublicKeyPem);
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wrapped = publicEncrypt({ key: recipient, ...OAEP }, key);
  const box: SealedBox = {
    v: 1,
    k: wrapped.toString('base64'),
    i: iv.toString('base64'),
    d: ct.toString('base64'),
    t: tag.toString('base64'),
  };
  return JSON.stringify(box);
}

export function open(privateKeyPem: string, sealed: string): string {
  let box: SealedBox;
  try {
    box = JSON.parse(sealed) as SealedBox;
  } catch {
    throw new CryptoError('sealed payload is not valid JSON');
  }
  if (!box || box.v !== 1 || !box.k || !box.i || !box.d || !box.t) {
    throw new CryptoError('sealed payload has invalid shape');
  }
  const priv = toKeyObject(privateKeyPem);
  let key: Buffer;
  try {
    key = privateDecrypt({ key: priv, ...OAEP }, Buffer.from(box.k, 'base64'));
  } catch {
    throw new CryptoError('failed to unwrap session key (wrong private key?)');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.i, 'base64'));
    decipher.setAuthTag(Buffer.from(box.t, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(box.d, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new CryptoError('failed to decrypt payload (tampered or wrong key)');
  }
}
