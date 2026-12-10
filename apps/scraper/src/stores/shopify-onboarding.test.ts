import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CardMatcher } from "../matching/card-matcher.js";
import { matchSourceCard } from "../matching/match-source-card.js";
import { mapProduct } from "./shopify.js";
import { parseCollectionPage, parseProductsPage } from "./shopify-graphql.js";
import { STORE_REGISTRY, type ShopifyStoreConfig } from "./stores.config.js";
import type { ScrapedCard } from "@mtg-au/shared";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/shopify-onboarding.json", import.meta.url), "utf8"));
const config = (id: string): ShopifyStoreConfig => {
  const s = STORE_REGISTRY.find((s) => s.id === id)!;
  return { id, baseUrl: s.baseUrl, ...s.shopify! };
};
const matcher = new CardMatcher();
matcher.buildForTesting(fixture.printings);
// Counts verified against the printing fixture. Raised for the set+collector+finish
// resolution: nine listings that no name-based rule could place (Secret Lair DFCs,
// "Swamp 1470 (Secret Lair Drop Series) - Full Art Foil", a borderless Arcane Signet
// whose title treatment the matcher had been rejecting) now resolve uniquely. No
// listing lost its match, and each gain was checked against its printing.
const expectedMatches: Record<string, number> = { natos_tcg: 24, out_of_action: 12, mtg_singles_aus: 13,
  "good_games-all-and-secret-lair": 22, "good_games_north-all-and-secret-lair": 23,
  "good_games_adelaide-all-and-secret-lair": 24, "good_games_morley-all-and-secret-lair": 22,
  "good_games_modbury-all-and-secret-lair": 22, "good_games_greensborough-all-and-secret-lair": 22 };
function products(sample: any) {
  const seen = new Set<number>();
  return sample.pages.flatMap((p: any) => p.data.products ? parseProductsPage(p, "fixture").products : parseCollectionPage(p, "fixture").products)
    .filter((p: any) => !seen.has(p.id) && !!seen.add(p.id));
}

describe("verified Shopify onboarding samples", () => {
  for (const [key, sample] of Object.entries<any>(fixture.samples)) {
    it(`maps ${key} against independent printing references`, () => {
      const id = sample.storeId ?? key;
      const ps = products(sample);
      const cards: ScrapedCard[] = ps.flatMap((p: any) => mapProduct(p, config(id)));
      const matched = cards.filter((c) => matchSourceCard(matcher, c, true).printingId).length;
      expect(matched).toBeGreaterThan(0);
      if (key in expectedMatches) expect(matched).toBe(expectedMatches[key]);
      expect(cards.every((c) => c.priceType === "sell" && Number(c.price) > 0 && c.sourceUrl.startsWith(config(id).baseUrl))).toBe(true);
      if (id === "natos_tcg" || id === "out_of_action") expect(matched).toBe(cards.length);
    });
  }
  it("keeps Nato's canonical IDs and real foil copies distinct", () => {
    const cards = products(fixture.samples.natos_tcg).flatMap((p: any) => mapProduct(p, config("natos_tcg"))) as ScrapedCard[];
    expect(cards).toHaveLength(24);
    expect(cards.some((c) => c.finish === "foil" && c.scryfallId)).toBe(true);
    expect(cards.some((c) => c.finish === "nonfoil" && c.scryfallId)).toBe(true);
  });
  it("retains unavailable variants and rejects sealed, bundles and unverified titles", () => {
    const p = structuredClone(products(fixture.samples.out_of_action)[0]);
    p.variants[0].available = false;
    expect(mapProduct(p, config("out_of_action"))[0].inStock).toBe(false);
    for (const title of ["MTG The Hobbit Booster Box", "MTG Along the Crooked Way Bundle", "Unidentified card"]) {
      expect(mapProduct({ ...p, title }, config("out_of_action"))).toEqual([]);
    }
    expect(mapProduct({ ...p, product_type: "Sealed" }, config("out_of_action"))).toEqual([]);
    p.variants[0].sku = "unknown";
    expect(mapProduct(p, config("out_of_action"))).toEqual([]);
  });
  it.each(STORE_REGISTRY.filter((s) => s.id.startsWith("good_games") && fixture.samples[`${s.id}-all-and-secret-lair`]))("covers all MTG singles at $id with a verified type/tag filter", (s) => {
    expect(s.shopify!.collectionHandle).toBeNull();
    expect(s.shopify!.strictMatching).toBe(true);
    const p = products(fixture.samples[s.id + "-all-and-secret-lair"])[0];
    expect(mapProduct({ ...p, product_type: "Magic Sealed" }, config(s.id))).toEqual([]);
    expect(mapProduct({ ...p, tags: ["Inventory Type: SEALED"] }, config(s.id))).toEqual([]);
    expect(mapProduct(p, config(s.id)).length).toBeGreaterThan(0);
  });
  it("repairs the existing Australian store ID and excludes SpiderSteve", () => {
    expect(STORE_REGISTRY.filter((s) => s.id === "mtg_singles_aus")).toHaveLength(1);
    expect(config("mtg_singles_aus").baseUrl).toBe("https://www.mtgsinglesaustralia.com");
    expect(STORE_REGISTRY.find((s) => s.id === "spidersteve_tcg")).toBeUndefined();
    for (const id of ["natos_tcg", "out_of_action", "mtg_singles_aus"]) {
      expect(config(id).collectionHandles).toHaveLength(1);
      expect(config(id).strictMatching).toBe(true);
    }
  });
  it("does not infer an etched finish from Etched Cornfield's name", () => {
    const ps = products(fixture.samples["good_games_morley-all-and-secret-lair"]);
    const p = ps.find((p: any) => p.title.startsWith("Etched Cornfield"));
    expect(mapProduct(p, config("good_games_morley"))[0].finish).toBe("foil");
  });
  it("repairs TCG Singles' dead collection without changing its matching default", () => {
    const page = JSON.parse(readFileSync(new URL("./fixtures/tcg-singles-scope.json", import.meta.url), "utf8"));
    const cfg = config("tcg_singles");
    expect(cfg.collectionHandles).toEqual(["all-magic-the-gathering"]);
    expect(cfg.strictMatching).toBeUndefined();
    const ps = parseCollectionPage(page, "all-magic-the-gathering").products;
    expect(ps).toHaveLength(6);
    expect(ps.every((p) => p.product_type === "MTG Single")).toBe(true);
    expect(ps.flatMap((p) => mapProduct(p, cfg)).length).toBeGreaterThanOrEqual(6);
    expect(mapProduct({ ...ps[0], product_type: "Sealed" }, cfg)).toEqual([]);
  });
  it("rejects an unexpected currency instead of reading it as AUD", () => {
    const p = structuredClone(products(fixture.samples.out_of_action)[0]);
    p.variants[0].currencyCode = "USD";
    expect(() => mapProduct(p, config("out_of_action"))).toThrow("expected AUD");
  });
});

describe("source-specific identity conversions", () => {
  const printing = { id: "one", cardName: "Test Card", setCode: "aaa", setName: "Actual set", collectorNumber: "123s", isFoil: true, finish: "foil" as const, promoTypes: ["prerelease"] };
  const card: ScrapedCard = { rawName: "Printed name // Test Card", alternateName: "Test Card", setCode: null, setName: "Prerelease Cards",
    collectorNumber: "123s", finish: "foil", isFoil: true, condition: "NM", price: "1.00", priceType: "sell", inStock: true, sourceUrl: "https://example.test" };
  it("requires an explicit conversion flag and a unique name/collector/finish/language", () => {
    const m = new CardMatcher(); m.buildForTesting([printing]);
    expect(matchSourceCard(m, card, true).printingId).toBeNull();
    expect(matchSourceCard(m, { ...card, resolveSetFromCollector: true }, true).printingId).toBe("one");
    m.buildForTesting([{ ...printing, id: "two", setCode: "bbb", setName: "Another set" }]);
    expect(matchSourceCard(m, { ...card, resolveSetFromCollector: true }, true).printingId).toBeNull();
  });
  it("does not override explicit source conflicts, malformed metadata or language", () => {
    const m = new CardMatcher(); m.buildForTesting([printing]);
    for (const change of [{ setCode: "zzz" }, { unmatchedReason: "Unknown finish" }, { language: "ja" }, { collectorNumber: "124s" }]) {
      expect(matchSourceCard(m, { ...card, resolveSetFromCollector: true, ...change }, true).printingId).toBeNull();
    }
  });
  it("requires set and collector evidence for catalogue spelling cleanup", () => {
    const m = new CardMatcher(); m.buildForTesting([{ ...printing, cardName: "Garruk's Harbinger" }]);
    const c = { ...card, rawName: "Garruks Harbinger Extended Art", alternateName: undefined, sourceNameCleanup: true as const, setCode: "aaa" };
    expect(matchSourceCard(m, c, true).printingId).toBe("one");
    expect(matchSourceCard(m, { ...c, collectorNumber: "999" }, true).printingId).toBeNull();
    expect(matchSourceCard(m, { ...c, setCode: null, setName: null }, true).printingId).toBeNull();
    expect(matchSourceCard(m, { ...c, rawName: "Unrelated Card" }, true).printingId).toBeNull();
  });
  it("cross-checks a combined printed/oracle title against the exact printing's flavor name", () => {
    const m = new CardMatcher(); m.buildForTesting([{ ...printing, cardName: "Kor Haven", flavorName: "Osgiliath, Fallen Capital", promoTypes: ["surgefoil"] }]);
    const c = { ...card, rawName: "Osgiliath Fallen Capital Kor Haven Borderless Surge Foil", alternateName: undefined, sourceNameCleanup: true as const, setCode: "aaa" };
    expect(matchSourceCard(m, c, true).printingId).toBe("one");
    expect(matchSourceCard(m, { ...c, rawName: "Unverified Reskin Kor Haven Borderless Surge Foil" }, true).printingId).toBeNull();
    expect(matchSourceCard(m, { ...c, rawName: "Osgiliath Fallen Capital Kor Haven Borderless Foil" }, true).printingId).toBeNull();
  });
});
