import { describe, expect, it } from "vitest";
import type { ScrapedCard } from "@mtg-au/shared";
import {
  canonicalPageKey,
  identityFingerprint,
  offersFingerprint,
  sourceKeyFor,
} from "./identity.js";

function card(overrides: Partial<ScrapedCard> = {}): ScrapedCard {
  return {
    rawName: "Braided Net // Braided Quipu",
    setCode: "lci",
    setName: "The Lost Caverns of Ixalan",
    collectorNumber: "47",
    language: "en",
    finish: "nonfoil",
    treatment: undefined,
    price: "0.50",
    priceType: "sell",
    condition: "NM",
    isFoil: false,
    inStock: true,
    sourceUrl: "https://gamelocker.co/cards/magic-the-gathering/lci/braided-net/",
    sourceProductId: "catalogue-1",
    sourceVariantId: "card-1",
    ...overrides,
  };
}

describe("source keys", () => {
  it("prefers the finest identity the source exposes", () => {
    expect(sourceKeyFor(card())).toBe("variant:card-1");
    expect(sourceKeyFor(card({ sourceVariantId: null }))).toBe("product:catalogue-1");
    expect(sourceKeyFor(card({ sourceVariantId: null, sourceProductId: null })))
      .toBe("url:https://gamelocker.co/cards/magic-the-gathering/lci/braided-net");
  });

  it("canonicalises page URLs without losing what identifies the page", () => {
    expect(canonicalPageKey("https://gamelocker.co/cards/lci/a/?utm_source=x#offers"))
      .toBe("https://gamelocker.co/cards/lci/a");
    expect(canonicalPageKey("https://gamelocker.co/cards/lci/a")).toBe("https://gamelocker.co/cards/lci/a");
    expect(canonicalPageKey("https://gamelocker.co/cards/lci/a/")).toBe("https://gamelocker.co/cards/lci/a");
  });
});

describe("identity fingerprints", () => {
  it("changes for every field that can alter the printing", () => {
    const base = identityFingerprint(card(), false);
    const variants: Partial<ScrapedCard>[] = [
      { rawName: "Braided Net" },
      { setCode: "xln" },
      { setName: "Ixalan" },
      { collectorNumber: "48" },
      { language: "ja" },
      { finish: "foil" },
      { treatment: "borderless" },
      { scryfallId: "abc" },
      { unmatchedReason: "non-single" },
      { alternateName: "Braided Quipu" },
      { requiresExactPrinting: true },
      { requireExactLanguage: true },
      { languageFromScryfallId: true },
      { finishFromExactPrinting: true },
      { requiredPromoType: "prerelease" },
      { sourceNameCleanup: true },
      { resolveSetFromCollector: true },
    ];
    for (const variant of variants) {
      expect(identityFingerprint(card(variant), false), JSON.stringify(variant)).not.toBe(base);
    }
    expect(identityFingerprint(card(), true)).not.toBe(base);
  });

  it("separates matching semantics that produce different printings from identical source data", () => {
    // Two offers can carry exactly the same name, set and collector number and still
    // resolve to different printings because one adapter withholds the finish or
    // derives the language from a Scryfall id. Reusing a mapping across them would
    // quote one printing's price for another.
    const finishFromPrintedFinish = card({ finish: undefined, isFoil: false, finishFromExactPrinting: true });
    const finishStatedNonfoil = card({ finish: "nonfoil", isFoil: false });
    const fromId = card({ language: undefined, scryfallId: "5805f64c-dd88-4e94-8f0a-a01dae67e3ba", languageFromScryfallId: true });
    const declaredEnglish = card({ language: "en", scryfallId: "5805f64c-dd88-4e94-8f0a-a01dae67e3ba" });
    expect(identityFingerprint(finishFromPrintedFinish, true)).not.toBe(identityFingerprint(finishStatedNonfoil, true));
    expect(identityFingerprint(fromId, true)).not.toBe(identityFingerprint(declaredEnglish, true));
  });

  it("ignores commercial fields, which must never cause a rematch", () => {
    const base = identityFingerprint(card(), false);
    expect(identityFingerprint(card({ price: "99.00", condition: "LP", inStock: false, inventoryQuantity: 0 }), false)).toBe(base);
  });

  it("is stable for the same inputs", () => {
    expect(identityFingerprint(card(), false)).toBe(identityFingerprint(card(), false));
    expect(identityFingerprint(card(), false)).toHaveLength(16);
  });
});

describe("offer fingerprints", () => {
  it("is independent of the order offers arrive in", () => {
    const a = offersFingerprint(["seller-1|NM|5.00", "seller-2|LP|4.50"]);
    const b = offersFingerprint(["seller-2|LP|4.50", "seller-1|NM|5.00"]);
    expect(a).toBe(b);
  });

  it("changes when a price, seller, condition or availability changes", () => {
    const base = offersFingerprint(["seller-1|NM|5.00|in"]);
    expect(offersFingerprint(["seller-1|NM|5.50|in"])).not.toBe(base);
    expect(offersFingerprint(["seller-2|NM|5.00|in"])).not.toBe(base);
    expect(offersFingerprint(["seller-1|LP|5.00|in"])).not.toBe(base);
    expect(offersFingerprint(["seller-1|NM|5.00|out"])).not.toBe(base);
  });
});
