import { describe, expect, it, vi } from "vitest";
const url = process.env.ONBOARDING_TEST_DATABASE_URL;
describe.skipIf(!url)("sealed source publication with a disposable database", () => {
  it("publishes verified sources and preserves their snapshot after an incomplete crawl", async () => {
    if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname) ||
        !new URL(url).pathname.startsWith("/shopify_test_onboarding_")) throw new Error("Use a local disposable database");
    process.env.DATABASE_URL = url;
    const { db, schema } = await import("../lib/db.js");
    const { eq } = await import("drizzle-orm");
    const { NetoSealedScraper } = await import("./neto.js");
    const { AspNetSealedScraper } = await import("./aspnet.js");
    const { scrapeSealedStore } = await import("./scrape.js");
    await db.insert(schema.sealedProducts).values({ id: "test-trek-bundle", game: "mtg", source: "mtgjson", name: "Star Trek Bundle", identifiers: {}, sourceData: {} });
    const offer = { sourceKey: "123", title: "Magic the Gathering - Star Trek Bundle", variantTitle: null,
      url: "https://example.com/product", imageUrl: null, priceAud: "91.95", originalPriceAud: null,
      inStock: true, inventoryQuantity: 3, preorder: null, sku: "123" };
    const fixtures = [["milsims", NetoSealedScraper], ["the_games_shop", AspNetSealedScraper]] as const;
    try {
      for (const [storeId, Scraper] of fixtures) {
        const mock = vi.spyOn(Scraper.prototype, "offers").mockImplementation(async function* () { yield offer; } as never);
        await scrapeSealedStore(storeId);
        const rows = await db.select().from(schema.sealedListings).where(eq(schema.sealedListings.storeId, storeId));
        expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ productId: "test-trek-bundle", priceAud: "91.95", inStock: true, inventoryQuantity: 3 });
        mock.mockImplementation(async function* () { yield { ...offer, priceAud: "1.00" }; throw new Error("incomplete page"); } as never);
        await expect(scrapeSealedStore(storeId)).rejects.toThrow("incomplete page");
        expect(await db.select().from(schema.sealedListings).where(eq(schema.sealedListings.storeId, storeId))).toEqual(rows);
        mock.mockRestore();
      }
    } finally { vi.restoreAllMocks(); await db.$client.end(); }
  }, 30_000);
});
