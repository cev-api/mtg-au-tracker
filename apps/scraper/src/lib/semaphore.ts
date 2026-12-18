/**
 * A small priority-aware counting semaphore.
 *
 * Used to cap the total number of store scrapers running at once across all lanes
 * in runAllStores(). Without it, each lane applied STORE_CONCURRENCY independently
 * and the fast, medium, heavy, marketplace and Game Locker lanes could each hold a
 * slot at the same time. Lower priority numbers run first; equal priorities are
 * FIFO.
 */
interface Waiter {
  priority: number;
  seq: number;
  resolve: () => void;
}

export class PrioritySemaphore {
  private available: number;
  private seq = 0;
  private readonly waiters: Waiter[] = [];

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`Semaphore capacity must be a positive integer, got ${capacity}`);
    }
    this.available = capacity;
  }

  async acquire(priority = 0): Promise<() => void> {
    if (this.available > 0) {
      this.available--;
      return this.releaser();
    }
    await new Promise<void>((resolve) => {
      this.waiters.push({ priority, seq: this.seq++, resolve });
      this.waiters.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    });
    return this.releaser();
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next.resolve();
      else this.available++;
    };
  }
}
