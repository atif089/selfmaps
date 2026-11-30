import { HttpError } from './overlays';

/**
 * Admission control for expensive work: at most `maxActive` jobs run at once,
 * at most `maxQueue` more wait, and a waiter gives up after `timeoutMs`.
 * Anything beyond that is refused with a 503 rather than piling up, so the
 * work in memory at any moment is bounded by configuration.
 */
export class Limiter {
  private active = 0;
  private queue: Array<{ start: () => void; timer: NodeJS.Timeout }> = [];

  constructor(
    private maxActive: number,
    private maxQueue: number,
    private timeoutMs: number
  ) {}

  get stats(): { active: number; queued: number; limit: number; queueLimit: number } {
    return {
      active: this.active,
      queued: this.queue.length,
      limit: this.maxActive,
      queueLimit: this.maxQueue,
    };
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxActive) {
      this.active++;
      return Promise.resolve();
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new HttpError(503, 'Server is at capacity, retry shortly'));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        start: resolve,
        timer: setTimeout(() => {
          const i = this.queue.indexOf(entry);
          if (i >= 0) this.queue.splice(i, 1);
          reject(new HttpError(503, 'Timed out waiting for a free renderer, retry shortly'));
        }, this.timeoutMs),
      };
      this.queue.push(entry);
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      // The slot passes straight to the next waiter; `active` is unchanged.
      clearTimeout(next.timer);
      next.start();
    } else {
      this.active--;
    }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}
