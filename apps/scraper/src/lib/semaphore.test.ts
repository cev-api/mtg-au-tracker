import { describe, expect, it } from "vitest";
import { PrioritySemaphore } from "./semaphore.js";

describe("PrioritySemaphore", () => {
  it("caps concurrency and wakes waiters by priority then FIFO", async () => {
    const sem = new PrioritySemaphore(1);
    const order: string[] = [];
    const hold = await sem.acquire();
    const low = sem.acquire(5).then((release) => { order.push("low"); release(); });
    const highA = sem.acquire(1).then((release) => { order.push("highA"); release(); });
    const highB = sem.acquire(1).then((release) => { order.push("highB"); release(); });
    hold();
    await Promise.all([low, highA, highB]);
    expect(order).toEqual(["highA", "highB", "low"]);
  });

  it("release is idempotent", async () => {
    const sem = new PrioritySemaphore(1);
    const release = await sem.acquire();
    release();
    release();
    const next = await sem.acquire();
    expect(typeof next).toBe("function");
  });

  it("rejects invalid capacities", () => {
    expect(() => new PrioritySemaphore(0)).toThrow();
    expect(() => new PrioritySemaphore(1.5)).toThrow();
  });
});
