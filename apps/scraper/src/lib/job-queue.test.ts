import { describe, expect, it, vi } from "vitest";
import { SerialJobQueue } from "./job-queue.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("SerialJobQueue", () => {
  it("runs different jobs one at a time in FIFO order", async () => {
    const queue = new SerialJobQueue();
    const events: string[] = [];
    const gate = deferred();
    const first = queue.run("first", async () => {
      events.push("first:start");
      await gate.promise;
      events.push("first:end");
    });
    const second = queue.run("second", async () => { events.push("second"); });
    await vi.waitFor(() => expect(events).toEqual(["first:start"]));
    gate.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second"]);
  });

  it("coalesces a duplicate tick while the same job is active or queued", async () => {
    const onCoalesced = vi.fn();
    const queue = new SerialJobQueue(onCoalesced);
    const gate = deferred();
    let runs = 0;
    const first = queue.run("stores", async () => { runs++; await gate.promise; });
    const activeDup = queue.run("stores", async () => { runs++; });
    const queued = queue.run("other", async () => {});
    const queuedDup = queue.run("other", async () => {});
    expect(await activeDup).toBeUndefined();
    expect(await queuedDup).toBeUndefined();
    expect(onCoalesced).toHaveBeenCalledTimes(2);
    gate.resolve();
    await Promise.all([first, queued]);
    expect(runs).toBe(1);
  });

  it("keeps running later jobs after one fails", async () => {
    const queue = new SerialJobQueue();
    const failed = queue.run("bad", async () => { throw new Error("boom"); });
    const after = queue.run("good", async () => undefined);
    await expect(failed).rejects.toThrow("boom");
    await expect(after).resolves.toBeUndefined();
    expect(queue.state).toEqual({ active: [], queued: [] });
  });

  it("runs queued jobs by priority, then FIFO", async () => {
    const queue = new SerialJobQueue();
    const order: string[] = [];
    const gate = deferred();
    const blocker = queue.run("blocker", async () => { await gate.promise; });
    const slow = queue.run("slow", async () => { order.push("slow"); }, { priority: 5 });
    const low = queue.run("low", async () => { order.push("low"); }, { priority: 3 });
    const high = queue.run("high", async () => { order.push("high"); }, { priority: 0 });
    const low2 = queue.run("low2", async () => { order.push("low2"); }, { priority: 3 });
    expect(queue.state.active).toEqual(["blocker"]);
    expect(queue.state.queued).toEqual(["high", "low", "low2", "slow"]);
    gate.resolve();
    await Promise.all([blocker, slow, low, high, low2]);
    expect(order).toEqual(["high", "low", "low2", "slow"]);
  });
});
