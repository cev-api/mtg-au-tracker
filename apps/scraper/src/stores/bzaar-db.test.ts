import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const url = process.env.ONBOARDING_TEST_DATABASE_URL;
describe.skipIf(!url)("Bzaar incremental publication with a disposable database", () => {
  it("scopes disappeared inventory to the exact printing URL", async () => {
    if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname) ||
        !new URL(url).pathname.startsWith("/shopify_test_onboarding_")) throw new Error("Use a local disposable database");
    process.env.DATABASE_URL = url;
    const { db, schema } = await import("../lib/db.js");
    const { eq, sql } = await import("drizzle-orm");
    const { runStore } = await import("./run-all.js");
    const { CardMatcher } = await import("../matching/card-matcher.js");
    const { BzaarIncrementalScraper } = await import("./bzaar.js");
    const f = JSON.parse(readFileSync(new URL("./fixtures/shopify-onboarding.json", import.meta.url), "utf8"));
    const printings = [f.printings[0], f.printings[2]];
    await db.insert(schema.stores).values({ id: "bzaar", name: "Bzaar", baseUrl: "https://www.bzaar.com.au", scraperEnabled: false });
    await db.insert(schema.cards).values(printings.map((p: any) => ({ id: p.cardId, name: p.cardName, typeLine: p.typeLine })));
    await db.insert(schema.printings).values(printings.map(({ cardName: _name, ...p }: any) => p));
    const matcher = new CardMatcher(); await matcher.build();
    const cards = printings.map((p: any, i: number) => ({ bzaar_id: i ? "b311b2be-6c36-4742-8214-5ec4e2be5407" : "a311b2be-6c36-4742-8214-5ec4e2be5407",
      scryfall_id: p.id, name: p.cardName, set_name: p.setName, set_code: p.setCode, collector_number: p.collectorNumber, finish: "nonfoil" }));
    const listing = (i: number) => ({ listing_id: i ? "b2a1ab2e-155d-424c-a16d-138f323451ea" : "a2a1ab2e-155d-424c-a16d-138f323451ea",
      seller_id: "a839f8a0-0d75-4447-a7b5-293f15fd13ed", seller_name: "seller", seller_state: "NSW", condition: "NM", finish: "nonfoil", language: "en", quantity: 1, price_cents: 100 });
    class Replay extends BzaarIncrementalScraper {
      constructor(private readonly second: boolean) { super("bzaar", 2); }
      protected override async postJson<T>(): Promise<T> {
        const results = this.second ? [cards[1]] : cards;
        return { results, counts: results.map((c) => ({ bzaar_id: c.bzaar_id, listing_count: 1 })), hasMore: false, nextOffset: results.length } as T;
      }
      protected override async fetchJson<T>(target: string): Promise<T> {
        const id = new URL(target).searchParams.get("scryfall_id");
        return { listings: id === cards[0].scryfall_id ? (this.second ? [] : [listing(0)]) : [listing(1)] } as T;
      }
    }
    try {
      expect((await runStore("bzaar", new Replay(false), matcher)).matched).toBe(2);
      let rows = await db.select().from(schema.storePrices).where(eq(schema.storePrices.storeId, "bzaar"));
      expect(rows).toHaveLength(2); expect(rows.every((r) => r.inStock)).toBe(true);
      await db.update(schema.sourcePageState).set({ nextDueAt: sql`now() - interval '1 minute'` }).where(eq(schema.sourcePageState.storeId, "bzaar"));
      await runStore("bzaar", new Replay(true), matcher);
      rows = await db.select().from(schema.storePrices).where(eq(schema.storePrices.storeId, "bzaar"));
      expect(rows.find((r) => r.printingId === printings[0].id)?.inStock).toBe(false);
      expect(rows.find((r) => r.printingId === printings[1].id)?.inStock).toBe(true);
    } finally { await db.$client.end(); }
  }, 30_000);
});
