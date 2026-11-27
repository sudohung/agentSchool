export type BreakerState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  openMs?: number;
  now?: () => number;
}

export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private current: BreakerState = 'closed';
  private readonly threshold: number;
  private readonly openMs: number;
  private readonly now: () => number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.threshold = options.failureThreshold ?? 3;
    this.openMs = options.openMs ?? 30000;
    this.now = options.now ?? Date.now;
  }

  get state(): BreakerState {
    if (this.current === 'open' && this.now() - this.openedAt >= this.openMs) {
      this.current = 'half-open';
    }
    return this.current;
  }

  get failureCount(): number {
    return this.failures;
  }

  allow(): boolean {
    return this.state !== 'open';
  }

  success(): void {
    this.failures = 0;
    this.current = 'closed';
  }

  failure(): void {
    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.current = 'open';
      this.openedAt = this.now();
    }
  }

  reset(): void {
    this.failures = 0;
    this.current = 'closed';
    this.openedAt = 0;
  }
}
