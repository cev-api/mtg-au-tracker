import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  generation: null as string | null,
  calls: 0,
  cache: new Map<string, unknown>(),
}));
vi.mock("./client", () => ({
  default: async () =>
    state.generation ? [{ generation: state.generation }] : [],
}));
vi.mock("react", () => ({ cache: (fn: unknown) => fn }));
vi.mock("next/cache", () => ({
  unstable_cache:
    (fn: (...args: unknown[]) => Promise<unknown>) =>
    async (...args: unknown[]) => {
      const key = JSON.stringify(args);
      if (state.cache.has(key)) return state.cache.get(key);
      const value = await fn(...args);
      state.cache.set(key, value);
      return value;
    },
}));
import { derivedCache } from "./market-generation";
beforeEach(() => {
  state.generation = null;
  state.calls = 0;
  state.cache.clear();
});
it("does not cache results before initialization, and immediately changes cache generation after refresh", async () => {
  const query = derivedCache("market", async () => ++state.calls, "test", 3600);
  expect(await query()).toBe(1);
  expect(await query()).toBe(2);
  state.generation = "first";
  expect(await query()).toBe(3);
  expect(await query()).toBe(3);
  state.generation = "second";
  expect(await query()).toBe(4);
});
