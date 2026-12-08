import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CardMatcher } from "../matching/card-matcher.js";
import { matchSourceCard } from "../matching/match-source-card.js";
import { mapProduct } from "./shopify.js";
import { STORE_REGISTRY } from "./stores.config.js";
import type { ShopifyProduct } from "./shopify-types.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/recovered-catalogues.json", import.meta.url), "utf8")) as {
  printings: Parameters<CardMatcher["buildForTesting"]>[0];
  samples: { store: string; product: ShopifyProduct; expected: (string | null)[] }[];
};
const matcher = new CardMatcher();
matcher.buildForTesting(fixture.printings);

describe("Previously unmatched live catalogue samples", () => {
  for (const sample of fixture.samples) {
    it(`${sample.store}: ${sample.product.title}`, () => {
      const store = STORE_REGISTRY.find((entry) => entry.id === sample.store)!;
      const cards = mapProduct(sample.product, { id: store.id, baseUrl: store.baseUrl, ...store.shopify });
      // Exercise the normal per-source entry point, including legacy sources.
      expect(cards.map((card) => matchSourceCard(matcher, card, store.shopify?.strictMatching === true).printingId)).toEqual(sample.expected);
    });
  }

  it("keeps List reprints ambiguous when the missing set prefix could mean two printings", () => {
    const ambiguous = new CardMatcher();
    ambiguous.buildForTesting(["ONE-9", "TWO-9"].map((collectorNumber) => ({
      id: collectorNumber, setCode: "plst", setName: "The List", collectorNumber,
      isFoil: false, finish: "nonfoil", cardName: "Example",
    })));
    const card = { rawName: "Example", setCode: "plst", setName: "The List Reprints",
      collectorNumber: "9", finish: "nonfoil" as const, isFoil: false,
      sourceNameCleanup: true as const, price: "1.00", priceType: "sell" as const,
      condition: "NM" as const, inStock: true, sourceUrl: "https://example.test/product" };
    expect(matchSourceCard(ambiguous, card, true).printingId).toBeNull();
    expect(matchSourceCard(ambiguous, { ...card, finish: "foil", isFoil: true }, true).printingId).toBeNull();
  });
});
