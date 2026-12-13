import { describe, expect, it } from "vitest";
import type { ScrapedCard } from "@mtg-au/shared";

const url = process.env.ONBOARDING_TEST_DATABASE_URL;
describe.skipIf(!url)("finishFromExactPrinting through the ingestion pipeline", () => {
  it("persists the printing's own finish and its metadata for an offer that stated none", async () => {
    if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname) ||
        !new URL(url).pathname.startsWith("/shopify_test_onboarding_")) throw new Error("Use a local disposable database");
    process.env.DATABASE_URL = url;
    const { db, schema } = await import("../lib/db.js");
    const { eq, sql } = await import("drizzle-orm");
    const { runStore } = await import("./run-all.js");
    const { CardMatcher } = await import("../matching/card-matcher.js");
    const { BaseScraper } = await import("./base-scraper.js");

    const foilOnly = { id: "fin-1_foil", cardId: "fin-card-1", setCode: "tst", setName: "Test Set",
      collectorNumber: "1", rarity: "rare", isFoil: true, finish: "foil" as const, scryfallUri: "https://s", language: "en" };
    const dualNonfoil = { id: "fin-2", cardId: "fin-card-2", setCode: "tst", setName: "Test Set",
      collectorNumber: "2", rarity: "rare", isFoil: false, finish: "nonfoil" as const, scryfallUri: "https://s", language: "en" };
    const dualFoil = { id: "fin-2_foil", cardId: "fin-card-2", setCode: "tst", setName: "Test Set",
      collectorNumber: "2", rarity: "rare", isFoil: true, finish: "foil" as const, scryfallUri: "https://s", language: "en" };

    await db.execute(sql`TRUNCATE cards, printings, stores, store_prices, unmatched_cards,
      scrape_runs, scrape_stage_offers, scrape_stage_pages, source_match_cache RESTART IDENTITY CASCADE`);
    await db.insert(schema.stores).values({ id: "tst_store", name: "Test Store", baseUrl: "https://example.test", scraperEnabled: false });
    await db.insert(schema.cards).values([
      { id: "fin-card-1", name: "Only Foil", typeLine: "Instant" },
      { id: "fin-card-2", name: "Both Finishes", typeLine: "Instant" },
    ]);
    await db.insert(schema.printings).values([foilOnly, dualNonfoil, dualFoil]);

    const matcher = new CardMatcher();
    await matcher.build();

    // The adapter states no finish (the retailer's title does not carry one), which is
    // exactly the Crystal Collectables shape.
    const card = (overrides: Partial<ScrapedCard>): ScrapedCard => ({
      rawName: "Only Foil", setCode: "tst", setName: null, collectorNumber: "1",
      price: "3.50", priceType: "sell", condition: "NM", isFoil: false, inStock: true,
      finishFromExactPrinting: true, requiresExactPrinting: true,
      sourceUrl: "https://example.test/only-foil", sourceVariantId: "v-1", ...overrides,
    });
    class Replay extends BaseScraper {
      async *scrapeAll(): AsyncGenerator<ScrapedCard> {
        yield card({});
        yield card({ rawName: "Both Finishes", collectorNumber: "2", sourceVariantId: "v-2",
          sourceUrl: "https://example.test/both-finishes" });
      }
    }

    const summary = await runStore("tst_store", new Replay(), matcher);
    expect(summary).toMatchObject({ total: 2, matched: 1 });

    const rows = await db.select().from(schema.storePrices).where(eq(schema.storePrices.storeId, "tst_store"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ printingId: "fin-1_foil", inStock: true });
    // The finish is written from the printing, so the inferred finish is auditable
    // instead of being lost with the source's silence.
    expect((rows[0]!.sourceMetadata as Record<string, unknown>).finish).toBe("foil");
  }, 30_000);
});
