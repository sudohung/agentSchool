import { randomBytes } from 'node:crypto';

export interface NonceStoreOptions {
  ttlMs?: number;
  now?: () => number;
  maxAttemptsPerWindow?: number;
  windowMs?: number;
}

interface NonceEntry {
  peerId: string;
  expiresAt: number;
}

export class NonceStore {
  private nonces = new Map<string, NonceEntry>();
  private attempts = new Map<string, { count: number; resetAt: number }>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly windowMs: number;

  constructor(options: NonceStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? 30000;
    this.now = options.now ?? Date.now;
    this.maxAttempts = options.maxAttemptsPerWindow ?? 20;
    this.windowMs = options.windowMs ?? 10000;
  }

  issue(peerId: string, ttlMs = this.ttlMs): string {
    this.prune();
    const nonce = randomBytes(24).toString('base64url');
    this.nonces.set(nonce, { peerId, expiresAt: this.now() + ttlMs });
    return nonce;
  }

  /** Single-use: a successful consume removes the nonce. */
  consume(peerId: string, nonce: string): boolean {
    this.prune();
    if (!this.allowAttempt(peerId)) {
      return false;
    }
    const entry = this.nonces.get(nonce);
    if (!entry || entry.peerId !== peerId || entry.expiresAt < this.now()) {
      return false;
    }
    this.nonces.delete(nonce);
    return true;
  }

  size(): number {
    return this.nonces.size;
  }

  private allowAttempt(peerId: string): boolean {
    const now = this.now();
    const current = this.attempts.get(peerId);
    if (!current || current.resetAt <= now) {
      this.attempts.set(peerId, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    current.count += 1;
    return current.count <= this.maxAttempts;
  }

  private prune(): void {
    const now = this.now();
    for (const [nonce, entry] of this.nonces) {
      if (entry.expiresAt < now) {
        this.nonces.delete(nonce);
      }
    }
    for (const [peerId, attempt] of this.attempts) {
      if (attempt.resetAt <= now) {
        this.attempts.delete(peerId);
      }
    }
  }
}
