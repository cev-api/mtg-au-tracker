import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const url = process.env.ONBOARDING_TEST_DATABASE_URL;
describe.skipIf(!url)("marketplace channels with a disposable database", () => {
  it("retains direct and marketplace prices while counting their retailer once", async () => {
    if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname) ||
        !new URL(url).pathname.startsWith("/shopify_test_onboarding_")) throw new Error("Use a local disposable database");
    process.env.DATABASE_URL = url;
    const { db, schema } = await import("../lib/db.js");
    const { eq } = await import("drizzle-orm");
    const { refreshCardListingsForCards } = await import("./card-listings.js");
    const f = JSON.parse(readFileSync(new URL("../stores/fixtures/shopify-onboarding.json", import.meta.url), "utf8"));
    const { cardName, ...p } = f.printings[0];
    try {
      await db.insert(schema.stores).values([{ id: "channel_direct", name: "Direct", baseUrl: "https://direct.example", scraperEnabled: true },
        { id: "channel_market", name: "Market", baseUrl: "https://market.example", scraperEnabled: true, isMarketplace: true }]);
      await db.insert(schema.cards).values({ id: p.cardId, name: cardName, typeLine: p.typeLine });
      await db.insert(schema.printings).values(p);
      await db.insert(schema.marketplaceSellers).values({ marketplaceStoreId: "channel_market", sellerId: "seller", sellerName: "Direct", linkedStoreId: "channel_direct" });
      await db.insert(schema.storePrices).values([{ printingId: p.id, storeId: "channel_direct", priceAud: "10.00", shippingAud: "4.00", priceType: "sell", condition: "NM", inStock: true, url: "https://direct.example/card" },
        { printingId: p.id, storeId: "channel_market", sellerId: "seller", sellerName: "Direct", priceAud: "8.00", shippingAud: "6.00", priceType: "sell", condition: "NM", inStock: true, url: "https://market.example/card" }]);
      await refreshCardListingsForCards([p.cardId], "channel validation");
      const rows = await db.select().from(schema.cardListings).where(eq(schema.cardListings.cardId, p.cardId));
      expect(rows).toHaveLength(2); expect(rows.every((r) => !r.suppressed)).toBe(true);
      expect(new Set(rows.map((r) => r.retailerKey))).toEqual(new Set(["store:channel_direct"]));
      expect(rows.map((r) => r.priceAud).sort()).toEqual(["10.00", "8.00"]);
      expect(rows.map((r) => r.shippingAud).sort()).toEqual(["4.00", "6.00"]);
    } finally { await db.$client.end(); }
  }, 30_000);
});
