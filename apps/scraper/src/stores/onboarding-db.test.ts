import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const url = process.env.ONBOARDING_TEST_DATABASE_URL;

describe.skipIf(!url)("onboarding with a disposable printing database", () => {
  it("runs each candidate through ingestion and rolls back incomplete Card Critter crawls", async () => {
    if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname) ||
      !new URL(url).pathname.startsWith("/shopify_test_onboarding_")) throw new Error("Use a local disposable shopify_test_onboarding_* database");
    process.env.DATABASE_URL = url;
    const { db, schema } = await import("../lib/db.js");
    const { eq, inArray } = await import("drizzle-orm");
    const { runStore } = await import("./run-all.js");
    const { CardMatcher } = await import("../matching/card-matcher.js");
    const { ShopifyScraper } = await import("./shopify.js");
    const { STORE_REGISTRY } = await import("./stores.config.js");
    const { CardCritterScraper } = await import("./cardcritter.js");
    const f = JSON.parse(readFileSync(new URL("./fixtures/shopify-onboarding.json", import.meta.url), "utf8"));
    // Only stores the fixture actually records a sample for. STORE_REGISTRY keeps
    // gaining Good Games venues, and an un-sampled one used to crash the whole file
    // on `sample.pages` instead of skipping that store.
    const sampled = (id: string) => Boolean(f.samples[id + "-all-and-secret-lair"] ?? f.samples[id]);
    const ids = ["natos_tcg", "out_of_action", "mtg_singles_aus",
      ...STORE_REGISTRY.filter((s) => s.id.startsWith("good_games") && sampled(s.id)).map((s) => s.id),
      "card_critter"];
    // Guard against silently testing nothing if the fixture is ever emptied.
    expect(ids.length).toBeGreaterThanOrEqual(5);
    const cardIds = [...new Set<string>(f.printings.map((p: any) => p.cardId))];
    try {
      await db.insert(schema.stores).values(STORE_REGISTRY.filter((s) => ids.includes(s.id)).map((s) => ({
        id: s.id, name: s.name, baseUrl: s.baseUrl, scraperEnabled: s.scraperEnabled,
      })));
      await db.insert(schema.cards).values([...new Map<string, any>(f.printings.map((p: any) => [p.cardId, { id: p.cardId, name: p.cardName, typeLine: p.typeLine }])).values()]);
      await db.insert(schema.printings).values(f.printings.map(({ cardName: _name, ...p }: any) => p));
      const matcher = new CardMatcher(); await matcher.build();
      for (const id of ids.filter((s) => s !== "card_critter")) {
        const store = STORE_REGISTRY.find((s) => s.id === id)!;
        const sample = f.samples[id + "-all-and-secret-lair"] ?? f.samples[id];
        const edges = sample.pages.flatMap((p: any) => (p.data.products ?? p.data.collection.products).edges)
          .filter((e: any, i: number, all: any[]) => all.findIndex((other) => other.node.id === e.node.id) === i);
        class Replay extends ShopifyScraper {
          protected override async postJson<T>(_url: string, body: unknown): Promise<T> {
            const variables = (body as { variables: { handle?: string } }).variables;
            const products = { edges, pageInfo: { hasNextPage: false } };
            return { data: variables.handle ? { collection: { products } } : { products } } as T;
          }
        }
        const result = await runStore(id, new Replay({ id, baseUrl: store.baseUrl, ...store.shopify! }), matcher);
        const rows = await db.select().from(schema.storePrices).where(eq(schema.storePrices.storeId, id));
        // store_prices holds one row per PUBLIC offer slot (printing, condition,
        // seller, price type), not one per source variant: a product that lists the
        // same printing in several variants collapses to its cheapest. Migration 0024
        // enforces that with a unique index, so this count can be lower than
        // `matched` — it must never be higher, and no slot may appear twice.
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.length).toBeLessThanOrEqual(result.matched);
        const slots = rows.map((r) => [r.printingId, r.condition, r.sellerId, r.priceType].join("|"));
        expect(new Set(slots).size).toBe(rows.length);
        expect(rows.every((r) => r.url?.includes("?variant="))).toBe(true);
        const unmatched = await db.select().from(schema.unmatchedCards).where(eq(schema.unmatchedCards.storeId, id));
        expect(unmatched).toHaveLength(result.total - result.matched);
      }

      const base = "https://cardcritter.com.au";
      const productUrl = base + "/mtg/cards/ordinary-bear";
      const product = readFileSync(new URL("./fixtures/cardcritter-product-2.html", import.meta.url), "utf8");
      const catalogue = (total: number, next = false) => `<script type="application/ld+json">${JSON.stringify({ "@type": "CollectionPage", mainEntity: {
        "@type": "ItemList", numberOfItems: total, itemListElement: total ? [{ url: productUrl }] : [],
      } })}</script>` + (next ? '<a rel="next" href="/mtg?page=2&stock=1">Next</a>' : "");
      class HtmlReplay extends CardCritterScraper {
        constructor(private readonly mode: "success" | "partial" | "empty" | "ambiguous") { super(); }
        protected override async fetchHtmlDirect(url: string): Promise<string> {
          if (url.endsWith("/robots.txt")) return "User-agent: *\nAllow: /";
          if (url === base + "/mtg?stock=1") return catalogue(this.mode === "empty" ? 0 : this.mode === "partial" ? 2 : 1, this.mode === "partial");
          if (url === productUrl) return this.mode === "ambiguous" ? product.replace("The Hobbit 133", "Unverified 999") : product;
          throw new Error("HTTP 503 on second catalogue page");
        }
      }
      const rows = () => db.select().from(schema.storePrices).where(eq(schema.storePrices.storeId, "card_critter"));
      const history = () => db.select().from(schema.priceHistory).where(eq(schema.priceHistory.storeId, "card_critter"));
      await runStore("card_critter", new HtmlReplay("success"), matcher);
      const before = await rows(), snapshots = await history();
      expect(before.map((r) => [r.priceAud, r.condition, r.inStock])).toEqual([["0.30", "NM", true], ["0.45", "NM", true]]);
      expect(before.map((r) => r.url)).toEqual([productUrl + "?copy=1137", productUrl + "?copy=1592"]);
      await expect(runStore("card_critter", new HtmlReplay("partial"), matcher)).rejects.toThrow("503");
      expect(await rows()).toEqual(before); expect(await history()).toEqual(snapshots);
      // One unknown offer and one matched foil go through the normal review workflow.
      await runStore("card_critter", new HtmlReplay("ambiguous"), matcher);
      expect(await db.select().from(schema.unmatchedCards).where(eq(schema.unmatchedCards.storeId, "card_critter"))).toHaveLength(1);
      await runStore("card_critter", new HtmlReplay("empty"), matcher);
      expect((await rows()).every((r) => !r.inStock)).toBe(true);
      expect(await history()).toEqual(snapshots);
    } finally {
      for (const table of [schema.storePrices, schema.priceHistory, schema.unmatchedCards]) await db.delete(table).where(inArray(table.storeId, ids));
      // Run and scheduling state references the store, so it has to go before it.
      // These rows only exist because runStore records every run (migration 0025
      // added the FK); without this the teardown fails on the constraint.
      await db.delete(schema.scrapeStageOffers).where(inArray(schema.scrapeStageOffers.storeId, ids));
      await db.delete(schema.scrapeStagePages).where(inArray(schema.scrapeStagePages.storeId, ids));
      await db.delete(schema.sourcePageState).where(inArray(schema.sourcePageState.storeId, ids));
      await db.delete(schema.sourceMatchCache).where(inArray(schema.sourceMatchCache.storeId, ids));
      await db.delete(schema.sourceSchedule).where(inArray(schema.sourceSchedule.storeId, ids));
      await db.delete(schema.scrapeRuns).where(inArray(schema.scrapeRuns.storeId, ids));
      await db.delete(schema.printings).where(inArray(schema.printings.id, f.printings.map((p: any) => p.id)));
      await db.delete(schema.cards).where(inArray(schema.cards.id, cardIds));
      await db.delete(schema.stores).where(inArray(schema.stores.id, ids));
      await db.$client.end();
    }
  }, 30_000);
});


