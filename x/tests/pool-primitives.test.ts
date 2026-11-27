import { describe, expect, it } from 'vitest';
import { Semaphore } from '../src/pool/semaphore';
import { CircuitBreaker } from '../src/pool/circuitBreaker';

describe('semaphore', () => {
  it('limits concurrency and queues waiters', async () => {
    const semaphore = new Semaphore(1);
    const release = await semaphore.acquire();
    expect(semaphore.activeCount).toBe(1);
    let acquired = false;
    const waiting = semaphore.acquire().then((release2) => {
      acquired = true;
      return release2;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(acquired).toBe(false);
    expect(semaphore.queuedCount).toBe(1);
    release();
    const release2 = await waiting;
    expect(acquired).toBe(true);
    release2();
    expect(semaphore.activeCount).toBe(0);
  });

  it('times out queued waiters', async () => {
    const semaphore = new Semaphore(1);
    const release = await semaphore.acquire();
    await expect(semaphore.acquire(20)).rejects.toThrow(/timeout/);
    release();
  });

  it('is idempotent when releasing twice', async () => {
    const semaphore = new Semaphore(2);
    const release = await semaphore.acquire();
    release();
    release();
    expect(semaphore.activeCount).toBe(0);
  });
});

describe('circuit breaker', () => {
  it('opens after consecutive failures and half-opens after the window', () => {
    let now = 1000;
    const breaker = new CircuitBreaker({ failureThreshold: 2, openMs: 100, now: () => now });
    expect(breaker.allow()).toBe(true);
    breaker.failure();
    expect(breaker.state).toBe('closed');
    breaker.failure();
    expect(breaker.state).toBe('open');
    expect(breaker.allow()).toBe(false);
    now += 150;
    expect(breaker.state).toBe('half-open');
    expect(breaker.allow()).toBe(true);
    breaker.success();
    expect(breaker.state).toBe('closed');
    expect(breaker.failureCount).toBe(0);
  });
});
