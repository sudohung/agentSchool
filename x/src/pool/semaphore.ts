interface Waiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export class Semaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(readonly max: number) {
    if (max <= 0) {
      throw new Error('semaphore max must be positive');
    }
  }

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.waiters.length;
  }

  /** Non-blocking acquisition for the AgentPool scheduler. */
  tryAcquire(): (() => void) | undefined {
    if (this.active >= this.max) {
      return undefined;
    }
    this.active += 1;
    return this.makeRelease();
  }

  acquire(timeoutMs = 0): Promise<() => void> {
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) {
            this.waiters.splice(index, 1);
          }
          reject(new Error('semaphore acquire timeout'));
        }, timeoutMs);
        waiter.timer.unref?.();
      }
      this.waiters.push(waiter);
    });
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next) {
        if (next.timer) {
          clearTimeout(next.timer);
        }
        next.resolve(this.makeRelease());
      } else {
        this.active -= 1;
      }
    };
  }
}
