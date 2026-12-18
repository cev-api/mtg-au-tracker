import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScrapedCard } from "@mtg-au/shared";

const state = vi.hoisted(() => ({
  stores: [] as { id: string }[],
  // Stores the config helpers report as WooCommerce, so grouping puts them in medium.
  medium: [] as { id: string }[],
  refresh: vi.fn<() => Promise<void>>(),
  rebuild: vi.fn<(cards: readonly string[], reason: string) => Promise<void>>(),
  matcherBuilds: 0,
}));

vi.mock("../lib/db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/db.js")>();
  const chain = {
    where: async () => undefined,
    values: () => ({ onConflictDoNothing: async () => undefined, then: (r: (v: unknown) => void) => r(undefined) }),
  };
  const tx = { execute: async () => [], delete: () => chain, insert: () => chain };
  return {
    ...actual,
    withStoreScrapeLock: async (work: () => Promise<void>) => { await work(); return true; },
    withSourceScrapeLock: async (_store: string, work: () => Promise<void>) => { await work(); return true; },
    db: {
      execute: async () => [],
      select: () => ({ from: () => ({ where: async () => state.stores }) }),
      transaction: async (fn: (t: typeof tx) => Promise<void>) => fn(tx),
    },
  };
});
vi.mock("../market/refresh-market.js", () => ({ refreshMarket: async () => undefined }));
vi.mock("../seed.js", () => ({ seedStores: async () => undefined }));
// The schedule is a database concern; these tests are about lane publication.
vi.mock("../lib/scheduling.js", () => ({
  sourceInCooldown: async () => false,
  ensureSchedules: async () => undefined,
  dueSources: async (ids: string[]) => new Set(ids),
  isSourceDue: async () => true,
  recordSourceStart: async () => undefined,
  recordSourceRun: async () => undefined,
  intervalMinutesFor: () => 1440,
}));
vi.mock("../matching/card-matcher.js", () => ({
  CardMatcher: class {
    async build() { state.matcherBuilds++; }
    match() { return { printingId: "p1", matchType: "exact", confidence: 1 }; }
  },
}));
vi.mock("./stores.config.js", () => ({
  STORE_REGISTRY: [],
  shopifyStores: () => [],
  crystalCommerceStores: () => [{ id: "slow" }],
  wooCommerceStores: () => state.medium,
  magentoStores: () => [],
  // Bespoke scrapers read their origin through this helper (upstream refactor).
  storeBaseUrl: (id: string) => `https://${id}.test`,
}));
vi.mock("../market/refresh-card-aggregates.js", () => ({ refreshCardPrices: state.refresh }));
vi.mock("../market/card-listings.js", () => ({ publishCardListings: state.rebuild }));

const { runAllStores, SCRAPERS } = await import("./run-all.js");
const { invalidateCardMatcher } = await import("../lib/card-matcher-cache.js");

const card: ScrapedCard = {
  rawName: "Test card", setCode: null, setName: null, collectorNumber: null,
  price: "1.00", priceType: "sell", condition: "NM", isFoil: false,
  inStock: true, sourceUrl: "https://example.test/card",
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function register(id: string, beforeYield: () => Promise<void> = async () => undefined) {
  SCRAPERS[id] = () => ({
    async *scrapeAll() { await beforeYield(); yield card; },
    async close() {},
  }) as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.refresh.mockResolvedValue(undefined);
  state.rebuild.mockResolvedValue(undefined);
  state.stores = [];
  state.medium = [];
  invalidateCardMatcher();
  state.matcherBuilds = 0;
});

describe("shared matcher", () => {
  it("builds once across runs and rebuilds after invalidation", async () => {
    state.stores = [{ id: "fast" }];
    register("fast");
    await runAllStores();
    await runAllStores();
    expect(state.matcherBuilds).toBe(1);
    invalidateCardMatcher();
    await runAllStores();
    expect(state.matcherBuilds).toBe(2);
  });
});


describe("publishing completed groups when per-store publication is disabled", () => {
  it("makes a finished store visible while a heavy store is still scraping", async () => {
    const slow = deferred();
    state.stores = [{ id: "fast" }, { id: "slow" }];
    register("fast");
    register("slow", () => slow.promise);
    const run = runAllStores({ publishPerStore: false });
    try {
      await vi.waitFor(() => expect(state.rebuild).toHaveBeenCalledWith(expect.any(Array), "group:fast"));
      expect(state.rebuild).not.toHaveBeenCalledWith(expect.any(Array), "group:heavy");
    } finally {
      slow.resolve();
      await run;
    }
    expect(state.rebuild).toHaveBeenCalledWith(expect.any(Array), "group:heavy");
  });

  it("serializes publication when groups finish together", async () => {
    const firstRefresh = deferred();
    const slowFinished = deferred();
    // Both start after the (empty) fast lane, so their finishes can overlap
    // regardless of STORE_CONCURRENCY.
    state.medium = [{ id: "fast" }];
    state.stores = [{ id: "fast" }, { id: "slow" }];
    register("fast");
    register("slow", async () => { slowFinished.resolve(); });
    state.refresh.mockImplementationOnce(() => firstRefresh.promise);
    const run = runAllStores({ publishPerStore: false });
    try {
      await slowFinished.promise;
      await vi.waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(1));
      expect(state.rebuild).not.toHaveBeenCalled();
    } finally {
      firstRefresh.resolve();
      await run;
    }
    expect(state.refresh).toHaveBeenCalledTimes(2);
    expect(state.rebuild.mock.calls.map((call) => call[1])).toEqual(["group:medium", "group:heavy"]);
  });

  it("does not publish a failed store transaction", async () => {
    state.stores = [{ id: "fast" }, { id: "failed" }];
    register("fast");
    register("failed", async () => { throw new Error("upstream unavailable"); });
    await runAllStores({ publishPerStore: false });
    expect(state.rebuild.mock.calls.map((call) => call[1])).toEqual(["group:fast"]);
  });
  it("rebuilds only once for several stores in the same group", async () => {
    state.stores = [{ id: "one" }, { id: "two" }, { id: "three" }];
    for (const store of state.stores) register(store.id);
    await runAllStores({ publishPerStore: false });
    expect(state.rebuild.mock.calls.map((call) => call[1])).toEqual(["group:fast"]);
  });

  it("does not rebuild an entirely failed group", async () => {
    state.stores = [{ id: "failed" }];
    register("failed", async () => { throw new Error("unavailable"); });
    await runAllStores({ publishPerStore: false });
    expect(state.rebuild).not.toHaveBeenCalled();
  });

  it("publishes the fast group without waiting for a medium store", async () => {
    // A WooCommerce store needs a page per multi-variation product, so it belongs in
    // the medium group. It must not gate the fast group's publication — that is the
    // exact failure that made a 17,000-product store hold back eighty finished ones.
    const medium = deferred();
    state.medium = [{ id: "woo" }];
    state.stores = [{ id: "shopify_one" }, { id: "shopify_two" }, { id: "woo" }];
    register("shopify_one");
    register("shopify_two");
    register("woo", () => medium.promise);
    const run = runAllStores({ publishPerStore: false });
    try {
      await vi.waitFor(() => expect(state.rebuild).toHaveBeenCalledWith(expect.any(Array), "group:fast"));
      // Both fast stores are done and published while the medium store is still going.
      expect(state.rebuild).not.toHaveBeenCalledWith(expect.any(Array), "group:medium");
    } finally {
      medium.resolve();
      await run;
    }
    expect(state.rebuild).toHaveBeenCalledWith(expect.any(Array), "group:medium");
  });
});


describe("fast lane pool and lane filtering", () => {
  it("runs only the requested lanes", async () => {
    state.stores = [{ id: "fast" }, { id: "slow" }];
    register("fast");
    register("slow");
    await runAllStores({ lanes: ["fast"], publishPerStore: false });
    expect(state.rebuild.mock.calls.map((call) => call[1])).toEqual(["group:fast"]);
  });

  it("scrapes two fast stores concurrently", async () => {
    const gate = deferred();
    let started = 0;
    state.stores = [{ id: "fast_a" }, { id: "fast_b" }];
    register("fast_a", async () => { started++; await gate.promise; });
    register("fast_b", async () => { started++; await gate.promise; });
    const run = runAllStores({ lanes: ["fast"] });
    try {
      await vi.waitFor(() => expect(started).toBe(2));
    } finally {
      gate.resolve();
      await run;
    }
  });
});

describe("per-store publication", () => {
  it("publishes a finished store before another store in the same lane completes", async () => {
    const slow = deferred();
    state.stores = [{ id: "one" }, { id: "two" }];
    register("one");
    register("two", () => slow.promise);
    const run = runAllStores();
    try {
      await vi.waitFor(() => expect(state.rebuild).toHaveBeenCalledWith(expect.any(Array), "store:one"));
      expect(state.rebuild).not.toHaveBeenCalledWith(expect.any(Array), "store:two");
    } finally {
      slow.resolve();
      await run;
    }
    expect(state.rebuild).toHaveBeenCalledWith(expect.any(Array), "store:two");
  });

  it("serializes store publications and continues after a failed refresh", async () => {
    const first = deferred();
    state.stores = [{ id: "one" }, { id: "two" }];
    register("one");
    register("two");
    state.rebuild.mockImplementationOnce(async () => { await first.promise; throw new Error("refresh failed"); });
    const run = runAllStores();
    try {
      await vi.waitFor(() => expect(state.rebuild).toHaveBeenCalledTimes(1));
      expect(state.refresh).toHaveBeenCalledTimes(1);
    } finally {
      first.resolve();
      await run;
    }
    expect(state.rebuild.mock.calls.map((call) => call[1])).toEqual(["store:one", "store:two"]);
  });

  it("does not publish a failed store", async () => {
    state.stores = [{ id: "failed" }];
    register("failed", async () => { throw new Error("unavailable"); });
    await runAllStores();
    expect(state.rebuild).not.toHaveBeenCalled();
  });
});
