import { describe, expect, it } from "vitest";
const url = process.env.ONBOARDING_TEST_DATABASE_URL;
describe.skipIf(!url || process.env.BZAAR_LIVE_TEST !== "1")("Bzaar live sample with a disposable database", () => {
  it("publishes independently verified printings from real seller responses", async () => {
    if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname) ||
        !new URL(url).pathname.startsWith("/shopify_test_onboarding_")) throw new Error("Use a local disposable database");
    process.env.DATABASE_URL = url;
    const { db, schema } = await import("../lib/db.js");
    const { eq } = await import("drizzle-orm");
    const { runStore } = await import("./run-all.js");
    const { CardMatcher } = await import("../matching/card-matcher.js");
    const { BzaarIncrementalScraper } = await import("./bzaar.js");
    const browseResponse = await fetch("https://www.bzaar.com.au/api/marketplace/browse", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tab: "newly-listed", limit: 3, offset: 0, in_stock_only: true, include_memorabilia: false }) });
    if (!browseResponse.ok) throw new Error(`Bzaar browse HTTP ${browseResponse.status}`);
    const browse = await browseResponse.json() as { results: any[]; counts: any[] };
    if (browse.results.length !== 3 || browse.results.some((p) => p.finish !== "nonfoil")) throw new Error("Live sample changed; choose independently verified printings");
    const scryfallResponse = await fetch("https://api.scryfall.com/cards/collection", { method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "MTGAUTracker/1.0 (disposable live validation)" },
      body: JSON.stringify({ identifiers: browse.results.map((p) => ({ id: p.scryfall_id })) }) });
    if (!scryfallResponse.ok) throw new Error(`Scryfall HTTP ${scryfallResponse.status}`);
    const scryfall = await scryfallResponse.json() as { data: any[]; not_found: any[] };
    expect(scryfall.not_found).toHaveLength(0); expect(scryfall.data).toHaveLength(3);
    for (const source of browse.results) {
      const p = scryfall.data.find((x) => x.id === source.scryfall_id);
      expect(p?.name).toBe(source.name); expect(p?.set).toBe(source.set_code);
      expect(p?.collector_number).toBe(source.collector_number); expect(p?.finishes).toContain("nonfoil");
    }
    await db.insert(schema.stores).values({ id: "bzaar", name: "Bzaar", baseUrl: "https://www.bzaar.com.au", scraperEnabled: false });
    await db.insert(schema.cards).values(scryfall.data.map((p) => ({ id: p.oracle_id, name: p.name, typeLine: p.type_line })));
    await db.insert(schema.printings).values(scryfall.data.map((p) => ({ id: p.id, cardId: p.oracle_id, setCode: p.set, setName: p.set_name,
      collectorNumber: p.collector_number, isFoil: false, finish: "nonfoil", language: p.lang, borderColor: p.border_color,
      frameEffects: p.frame_effects ?? [], promoTypes: p.promo_types ?? [], rarity: p.rarity, scryfallUri: p.scryfall_uri })));
    const matcher = new CardMatcher(); await matcher.build();
    class LiveSample extends BzaarIncrementalScraper {
      constructor() { super("bzaar", 3); }
      protected override async postJson<T>(): Promise<T> { return { ...browse, hasMore: false, nextOffset: 3 } as T; }
    }
    try {
      const result = await runStore("bzaar", new LiveSample(), matcher);
      expect(result.matched).toBe(3);
      const rows = await db.select().from(schema.storePrices).where(eq(schema.storePrices.storeId, "bzaar"));
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.inStock && r.sellerId && r.priceAud && r.url?.startsWith("https://www.bzaar.com.au/marketplace/card?"))).toBe(true);
    } finally { await db.$client.end(); }
  }, 45_000);
});
