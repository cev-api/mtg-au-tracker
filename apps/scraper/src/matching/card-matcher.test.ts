import type { ScrapedCard } from "@mtg-au/shared";
import { describe, it, expect, beforeEach } from "vitest";
import { CardMatcher } from "./card-matcher.js";
// ─── Fixture data ─────────────────────────────────────────────────────────────
//
// A minimal in-memory card catalogue used across all tests.
// Real Scryfall IDs are not required — we only test matching logic.
const LIGHTNING_BOLT_M10_NF = {
  id: "lb-m10-nf",
  setCode: "m10",
  setName: "Magic 2010",
  collectorNumber: "149",
  isFoil: false,
  cardName: "Lightning Bolt",
};
const LIGHTNING_BOLT_M10_F = {
  id: "lb-m10-f",
  setCode: "m10",
  setName: "Magic 2010",
  collectorNumber: "149",
  isFoil: true,
  cardName: "Lightning Bolt",
};
// A second set printing of Lightning Bolt (e.g. M11)
const LIGHTNING_BOLT_M11_NF = {
  id: "lb-m11-nf",
  setCode: "m11",
  setName: "Magic 2011",
  collectorNumber: "149",
  isFoil: false,
  cardName: "Lightning Bolt",
};
// A borderless variant (high collector number) in the same set
const TARMOGOYF_FST_NF = {
  id: "tgoyf-fst-nf",
  setCode: "fst",
  setName: "Future Sight",
  collectorNumber: "153",
  isFoil: false,
  borderColor: null,
  frameEffects: [] as string[],
  cardName: "Tarmogoyf",
};
const TARMOGOYF_FST_BORDERLESS = {
  id: "tgoyf-fst-brd",
  setCode: "fst",
  setName: "Future Sight",
  collectorNumber: "310",
  isFoil: false,
  borderColor: "borderless",   // enables byTreatment("borderless") filter
  frameEffects: [] as string[],
  cardName: "Tarmogoyf",
};
// DFC card
const DELVER_ISD_NF = {
  id: "delver-isd-nf",
  setCode: "isd",
  setName: "Innistrad",
  collectorNumber: "51",
  isFoil: false,
  cardName: "Delver of Secrets // Insectile Aberration",
};
const DELVER_ISD_F = {
  id: "delver-isd-f",
  setCode: "isd",
  setName: "Innistrad",
  collectorNumber: "51",
  isFoil: true,
  cardName: "Delver of Secrets // Insectile Aberration",
};
const ALL_ENTRIES = [
  LIGHTNING_BOLT_M10_NF,
  LIGHTNING_BOLT_M10_F,
  LIGHTNING_BOLT_M11_NF,
  TARMOGOYF_FST_NF,
  TARMOGOYF_FST_BORDERLESS,
  DELVER_ISD_NF,
  DELVER_ISD_F,
];
// ─── Setup ────────────────────────────────────────────────────────────────────
let matcher: CardMatcher;
beforeEach(() => {
  matcher = new CardMatcher();
  matcher.buildForTesting(ALL_ENTRIES);
});
// ─── Level 0 — set + collector + foil ─────────────────────────────────────────
describe("Level 0 — set_collector", () => {
  it("requires exact identifiers for strict stores and refuses mismatched finish or Scryfall ID", () => {
    const card = {
      rawName: "Lightning Bolt", setCode: "m10", setName: null, collectorNumber: "0149",
      isFoil: false, price: "1.00", priceType: "sell" as const, condition: "NM",
      inStock: true, sourceUrl: "https://example.com",
    };
    expect(matcher.match(card, true).printingId).toBe("lb-m10-nf");
    expect(matcher.match({ ...card, collectorNumber: null }, true).printingId).toBe("lb-m10-nf");
    expect(matcher.match({ ...card, rawName: "Tarmogoyf", setCode: "fst", collectorNumber: null }, true).printingId).toBeNull();
    expect(matcher.match({ ...card, rawName: "Tarmogoyf", setCode: "fst", collectorNumber: null, treatment: "borderless" }, true).printingId).toBe("tgoyf-fst-brd");
    expect(matcher.match({ ...card, finish: "etched" }, true).printingId).toBeNull();
    expect(matcher.match({ ...card, scryfallId: "incorrect-id" }, true).printingId).toBeNull();
  });
  it("matches nonfoil via set+collector+foil", () => {
    const result = matcher.match({
      rawName: "Lightning Bolt",
      setCode: "m10",
      collectorNumber: "149",
      isFoil: false,
      price: "1.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.matchType).toBe("set_collector");
    expect(result.printingId).toBe("lb-m10-nf");
    expect(result.confidence).toBe(1.0);
  });
  it("matches foil via set+collector+foil", () => {
    const result = matcher.match({
      rawName: "Lightning Bolt",
      setCode: "m10",
      collectorNumber: "149",
      isFoil: true,
      price: "3.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.matchType).toBe("set_collector");
    expect(result.printingId).toBe("lb-m10-f");
  });
  it("rejects a listing when its collector number does not identify the printing", () => {
    const result = matcher.match({
      rawName: "Lightning Bolt",
      setCode: "m10",
      collectorNumber: "999",
      isFoil: false,
      price: "1.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    }, true);
    expect(result.matchType).toBe("unmatched");
  });
  // Raptor listed "Strike It Rich (Retro Frame) 12 Foil Uncommon Modern Horizons 2 NM/M";
  // MH2 #12 is Esper Sentinel. The collector number must not win over the name.
  describe("printing-referenced language and finish", () => {
    const AKROMA_EN_NF = {
      id: "aaa111_en", setCode: "soa", setName: "Secrets of Strixhaven: Mystical Archive",
      collectorNumber: "131", isFoil: false, finish: "nonfoil" as const, cardName: "Akroma's Will",
    };
    const AKROMA_JA_F = {
      id: "aaa111_ja", setCode: "soa", setName: "Secrets of Strixhaven: Mystical Archive",
      collectorNumber: "131", isFoil: true, finish: "foil" as const, cardName: "Akroma's Will", language: "ja",
    };
    const ONLY_FOIL = {
      id: "bbb222_en", setCode: "tst", setName: "Test Set",
      collectorNumber: "7", isFoil: true, finish: "foil" as const, cardName: "Only Foil",
    };
    const BOTH_FINISHES_NF = {
      id: "ccc333_en", setCode: "tst", setName: "Test Set",
      collectorNumber: "8", isFoil: false, finish: "nonfoil" as const, cardName: "Both Finishes",
    };
    const BOTH_FINISHES_F = {
      id: "ccc333_en_f", setCode: "tst", setName: "Test Set",
      collectorNumber: "8", isFoil: true, finish: "foil" as const, cardName: "Both Finishes",
    };
    const base = {
      price: "1.00", priceType: "sell" as const, condition: "NM",
      inStock: true, sourceUrl: "https://example.com", setName: null,
    };
    beforeEach(() => matcher.buildForTesting([AKROMA_EN_NF, AKROMA_JA_F, ONLY_FOIL, BOTH_FINISHES_NF, BOTH_FINISHES_F]));

    it("resolves the language from a Scryfall id instead of assuming English", () => {
      const japanese = matcher.match({ ...base, rawName: "Akroma's Will", setCode: "soa", collectorNumber: "131",
        scryfallId: "aaa111", languageFromScryfallId: true, finish: "foil", isFoil: true });
      expect(japanese.printingId).toBe("aaa111_ja");
      expect(japanese.matchType).toBe("set_collector");
      expect(matcher.match({ ...base, rawName: "Akroma's Will", setCode: "soa", collectorNumber: "131", isFoil: false, scryfallId: "not-in-catalogue", languageFromScryfallId: true }).printingId).toBeNull();
    });

    it("uses a printing's only finish, and refuses an ambiguous one", () => {
      expect(matcher.match({ ...base, rawName: "Only Foil", setCode: "tst", collectorNumber: "7", isFoil: false, finishFromExactPrinting: true }).printingId).toBe("bbb222_en");
      expect(matcher.match({ ...base, rawName: "Both Finishes", setCode: "tst", collectorNumber: "8", isFoil: false, finishFromExactPrinting: true }).printingId).toBeNull();
    });

    it("resolves finishFromExactPrinting to the printing's own finish, not the source's default", () => {
      // The adapter emitted isFoil: false because it had no finish to report. The
      // resolved printing must be the foil one, and the matcher must not report a
      // nonfoil printing for it.
      const onlyFoil = matcher.match({ ...base, rawName: "Only Foil", setCode: "tst", collectorNumber: "7", isFoil: false, finishFromExactPrinting: true });
      expect(onlyFoil).toMatchObject({ printingId: "bbb222_en", matchType: "set_collector" });
      // A printing that exists in two finishes cannot be resolved from set+collector.
      expect(matcher.match({ ...base, rawName: "Both Finishes", setCode: "tst", collectorNumber: "8", isFoil: false, finishFromExactPrinting: true }).printingId).toBeNull();
    });

    describe("requireExactLanguage", () => {
      // Real Scryfall UUIDs: ids are allocated per physical language, so a Japanese
      // printing and its English equivalent are different cards to Scryfall.
      const SOL_RING_LTC_EN = {
        id: "5805f64c-dd88-4e94-8f0a-a01dae67e3ba", setCode: "ltc", setName: "Tales of Middle-earth Commander",
        collectorNumber: "284", isFoil: false, finish: "nonfoil" as const, cardName: "Sol Ring",
      };
      // Abrade, Secrets of Strixhaven Mystical Archive #37 — Scryfall reports lang: ja.
      const ABRADE_SOA_JA = {
        id: "5426f829-c726-4c57-a33b-dcb5df927519_foil", setCode: "soa", setName: "Secrets of Strixhaven: Mystical Archive",
        collectorNumber: "37", isFoil: true, finish: "foil" as const, cardName: "Abrade", language: "ja",
      };
      const ABRADE_SOA_EN = {
        id: "11111111-2222-4333-8444-555555555555", setCode: "soa", setName: "Secrets of Strixhaven: Mystical Archive",
        collectorNumber: "37", isFoil: false, finish: "nonfoil" as const, cardName: "Abrade",
      };
      beforeEach(() => matcher.buildForTesting([SOL_RING_LTC_EN, ABRADE_SOA_JA, ABRADE_SOA_EN]));

      it("keeps the language-free legacy tolerance for an unlabelled English listing", () => {
        // Legacy (non-exact) matching lets set + collector + finish identify the only
        // printing of that number, even when it is not the English one.
        expect(matcher.match({ ...base, rawName: "Abrade", setCode: "soa", collectorNumber: "37", finish: "foil", isFoil: true }).printingId)
          .toBe(ABRADE_SOA_JA.id);
      });

      it("forbids the legacy shortcut when the source declared its language", () => {
        expect(matcher.match({ ...base, rawName: "Abrade", setCode: "soa", collectorNumber: "37", finish: "foil", isFoil: true, requireExactLanguage: true }).printingId)
          .toBeNull();
      });

      it("forbids the exact-pipeline language relaxation for a declared language", () => {
        expect(matcher.match({ ...base, rawName: "Abrade", setCode: "soa", collectorNumber: "37", finish: "foil", isFoil: true }, true).printingId)
          .toBe(ABRADE_SOA_JA.id);
        expect(matcher.match({ ...base, rawName: "Abrade", setCode: "soa", collectorNumber: "37", finish: "foil", isFoil: true, requireExactLanguage: true }, true).printingId)
          .toBeNull();
      });

      it("takes the language from the Scryfall id and rejects contradictory or unresolved evidence", () => {
        const fromId = matcher.match({ ...base, rawName: "Abrade", setCode: "soa", collectorNumber: "37", finish: "foil", isFoil: true,
          scryfallId: "5426f829-c726-4c57-a33b-dcb5df927519", languageFromScryfallId: true });
        expect(fromId.printingId).toBe(ABRADE_SOA_JA.id);
        // A stated language that disagrees with the id identifies nothing.
        expect(matcher.match({ ...base, rawName: "Abrade", setCode: "soa", collectorNumber: "37", finish: "foil", isFoil: true,
          scryfallId: "5426f829-c726-4c57-a33b-dcb5df927519", language: "en", languageFromScryfallId: true }).printingId).toBeNull();
        // An id the index does not know is unresolved, not English.
        expect(matcher.match({ ...base, rawName: "Abrade", setCode: "soa", collectorNumber: "37", finish: "foil", isFoil: true,
          scryfallId: "99999999-8888-4777-8666-555555555555", languageFromScryfallId: true }).printingId).toBeNull();
      });
    });
  });

  describe("name cross-check", () => {
    const ESPER_SENTINEL_MH2_F = {
      id: "esper-mh2-f", setCode: "mh2", setName: "Modern Horizons 2",
      collectorNumber: "12", isFoil: true, cardName: "Esper Sentinel",
    };
    const STRIKE_IT_RICH_MH2_F = {
      id: "sir-mh2-f", setCode: "mh2", setName: "Modern Horizons 2",
      collectorNumber: "141", isFoil: true, cardName: "Strike It Rich",
    };
    const base = {
      price: "12.00", priceType: "sell" as const, condition: "NM",
      inStock: true, sourceUrl: "https://example.com", setName: null,
    };
    beforeEach(() => {
      matcher.buildForTesting([ESPER_SENTINEL_MH2_F, STRIKE_IT_RICH_MH2_F]);
    });
    it("rejects a set+collector hit whose name is a different card", () => {
      const result = matcher.match({
        ...base, rawName: "Strike It Rich", setCode: "mh2", collectorNumber: "12", isFoil: true,
      });
      expect(result.printingId).toBe("sir-mh2-f");
      expect(result.matchType).not.toBe("set_collector");
    });
    // Flavour-name-only titles ("Godzilla, King of the Monsters" for Zilortha) name no
    // card in the index, so the collector number is the only evidence left — but only
    // when the printing records that printed name as its flavor name.
    it("keeps a disputed hit only for a printing that carries the printed name", () => {
      const result = matcher.match({
        ...base, rawName: "Sentinel of Esper, the Watcher", setCode: "mh2", collectorNumber: "12", isFoil: true,
      });
      expect(result.printingId).toBeNull();
      const reskin = new CardMatcher();
      reskin.buildForTesting([{ ...ESPER_SENTINEL_MH2_F, flavorName: "Sentinel of Esper, the Watcher" }]);
      const viaFlavor = reskin.match({
        ...base, rawName: "Sentinel of Esper, the Watcher", setCode: "mh2", collectorNumber: "12", isFoil: true,
      });
      expect(viaFlavor.printingId).toBe("esper-mh2-f");
      expect(viaFlavor.matchType).toBe("set_collector");
    });
    it("still accepts a hit with a small typo in the name", () => {
      const result = matcher.match({
        ...base, rawName: "Esper Sentinal", setCode: "mh2", collectorNumber: "12", isFoil: true,
      });
      expect(result.matchType).toBe("set_collector");
      expect(result.printingId).toBe("esper-mh2-f");
    });
    it("accepts a hit whose listing prefixes a flavour name to the real name", () => {
      const result = matcher.match({
        ...base, rawName: "Sentinel of Esper, the Watcher Esper Sentinel", setCode: "mh2", collectorNumber: "12", isFoil: true,
      });
      expect(result.matchType).toBe("set_collector");
      expect(result.printingId).toBe("esper-mh2-f");
    });
    it("ignores 'foil' injected into the listing name", () => {
      const result = matcher.match({
        ...base, rawName: "Esper Foil Sentinel", setCode: "mh2", collectorNumber: "12", isFoil: true,
      });
      expect(result.matchType).toBe("set_collector");
      expect(result.printingId).toBe("esper-mh2-f");
    });
    it("accepts a DFC hit listed by front face only", () => {
      const result = matcher.match({
        ...base, rawName: "Delver of Secrets", setCode: "isd", collectorNumber: "51", isFoil: false,
      });
      expect(result.matchType).toBe("set_collector");
      expect(result.printingId).toBe("delver-isd-nf");
    });
    it("accepts a DFC hit listed by full name", () => {
      const result = matcher.match({
        ...base, rawName: "Delver of Secrets // Insectile Aberration", setCode: "isd", collectorNumber: "51", isFoil: false,
      });
      expect(result.matchType).toBe("set_collector");
      expect(result.printingId).toBe("delver-isd-nf");
    });
  });
});
// ─── Level 1 — exact (name + set + foil) ──────────────────────────────────────
describe("Level 1 — exact", () => {
  it("leaves same-set artwork unmatched when no treatment distinguishes it", () => {
    const result = matcher.match({
      rawName: "Tarmogoyf",
      setCode: "fst",
      collectorNumber: null,
      isFoil: false,
      price: "50.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    }, true);
    expect(result).toMatchObject({ matchType: "unmatched", printingId: null });
  });
  it("resolves set from set name index when setCode not provided", () => {
    const result = matcher.match({
      rawName: "Lightning Bolt",
      setCode: null,
      setName: "Magic 2010",
      collectorNumber: null,
      isFoil: false,
      price: "1.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
    });
    // Should resolve "Magic 2010" → "m10" and find a single m10 nonfoil
    expect(result.matchType).toBe("exact");
    expect(result.printingId).toBe("lb-m10-nf");
    expect(result.confidence).toBe(1.0);
  });
});
// ─── Level 2 — name + foil ────────────────────────────────────────────────────
describe("Level 2 — name_foil", () => {
  it("matches single foil candidate across all sets at confidence 0.85", () => {
    // Only one foil Lightning Bolt in our index (m10)
    const result = matcher.match({
      rawName: "Lightning Bolt",
      setCode: null,
      collectorNumber: null,
      isFoil: true,
      price: "3.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.matchType).toBe("name_foil");
    expect(result.printingId).toBe("lb-m10-f");
    expect(result.confidence).toBe(0.85);
  });
  it("leaves multiple foil reprints unmatched when the set is missing", () => {
    const matcher2 = new CardMatcher();
    matcher2.buildForTesting([
      LIGHTNING_BOLT_M10_F,
      { ...LIGHTNING_BOLT_M10_F, id: "lb-m11-f", setCode: "m11" },
    ]);
    const result = matcher2.match({
      rawName: "Lightning Bolt",
      setCode: null,
      collectorNumber: null,
      isFoil: true,
      price: "3.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    }, true);
    expect(result).toMatchObject({ matchType: "unmatched", printingId: null });
  });
});
// ─── Level 3 — name only ──────────────────────────────────────────────────────
describe("Level 3 — name_only", () => {
  it("does not pick an arbitrary nonfoil reprint by name", () => {
    const result = matcher.match({
      rawName: "Lightning Bolt",
      setCode: null,
      collectorNumber: null,
      isFoil: false,
      price: "1.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    }, true);
    expect(result).toMatchObject({ matchType: "unmatched", printingId: null });
  });
  it("rejects a foil listing if only nonfoil printings exist", () => {
    const result = matcher.match({
      rawName: "Tarmogoyf",
      setCode: null,
      collectorNumber: null,
      isFoil: true,
      price: "100.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    }, true);
    expect(result).toMatchObject({ matchType: "unmatched", printingId: null }); // multiple nonfoil tarmogoyf candidates
  });
});
// ─── Level 4 — front-face DFC ─────────────────────────────────────────────────
describe("Level 4 — front_face", () => {
  it("matches DFC by front face name alone at confidence 0.85 when single printing", () => {
    const singleMatcher = new CardMatcher();
    singleMatcher.buildForTesting([DELVER_ISD_NF]);
    const result = singleMatcher.match({
      rawName: "Delver of Secrets",
      setCode: null,
      collectorNumber: null,
      isFoil: false,
      price: "5.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.matchType).toBe("front_face");
    expect(result.printingId).toBe("delver-isd-nf");
    expect(result.confidence).toBe(0.85);
  });
  it("narrows to correct printing via finish when both foil and nonfoil DFC exist", () => {
    // ALL_ENTRIES has DELVER_ISD_NF and DELVER_ISD_F.
    // Finish narrowing resolves to 1 → confidence 0.85.
    const result = matcher.match({
      rawName: "Delver of Secrets",
      setCode: null,
      collectorNumber: null,
      isFoil: false,
      price: "5.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.matchType).toBe("front_face");
    expect(result.printingId).toBe("delver-isd-nf");
    expect(result.confidence).toBe(0.85);
  });
  it("prefers foil DFC when isFoil matches", () => {
    const result = matcher.match({
      rawName: "Delver of Secrets",
      setCode: null,
      collectorNumber: null,
      isFoil: true,
      price: "10.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.matchType).toBe("front_face");
    expect(result.printingId).toBe("delver-isd-f");
  });
  it("leaves same-name front faces unmatched when multiple variants remain", () => {
    const matcher2 = new CardMatcher();
    matcher2.buildForTesting([
      DELVER_ISD_NF,
      { ...DELVER_ISD_NF, id: "delver-inr-nf", setCode: "inr" },
    ]);
    const result = matcher2.match({
      rawName: "Delver of Secrets",
      setCode: null,
      collectorNumber: null,
      isFoil: false,
      price: "5.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    }, true);
    expect(result).toMatchObject({ matchType: "unmatched", printingId: null });
  });
});
// ─── Level 5 — fuzzy ──────────────────────────────────────────────────────────
describe("Level 5 — fuzzy", () => {
  it("matches at confidence 0.8 for 1 typo", () => {
    const result = matcher.match({
      rawName: "Lighning Bolt",   // missing 't' in lightning
      setCode: "m10",
      collectorNumber: null,
      isFoil: false,
      price: "1.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.matchType).toBe("fuzzy");
    expect(result.confidence).toBeCloseTo(0.8);
  });
  it("matches at confidence 0.6 for 2 typos", () => {
    const result = matcher.match({
      rawName: "Lghtning Blt",   // two missing characters
      setCode: "m10",
      collectorNumber: null,
      isFoil: false,
      price: "1.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.matchType).toBe("fuzzy");
    expect(result.confidence).toBeCloseTo(0.6);
  });
});
// ─── Level 6 — unmatched ──────────────────────────────────────────────────────
describe("Level 6 — unmatched", () => {
  it("returns unmatched for a completely unknown card name", () => {
    const result = matcher.match({
      rawName: "Zzzyxxx Unknown Card Name",
      setCode: null,
      collectorNumber: null,
      isFoil: false,
      price: "1.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    }, true);
    expect(result.matchType).toBe("unmatched");
    expect(result.printingId).toBeNull();
    expect(result.confidence).toBe(0);
  });
  // Art Series cards aren't imported from Scryfall, so any name match is the real card.
  describe("art cards", () => {
    const listing = {
      setCode: null, collectorNumber: null, isFoil: false, price: "0.50", priceType: "sell" as const,
      condition: "NM", inStock: true, sourceUrl: "https://example.com",
    };
    it.each([
      ["name", { rawName: "Lightning Bolt (Art Series)", setName: null }],
      ["set name", { rawName: "Lightning Bolt", setName: "Art Series: Magic 2010" }],
      ["art card", { rawName: "Lightning Bolt Art Card (Gold-Stamped Signature)", setName: null }],
    ])("rejects an art card identified by its %s", (_label, fields) => {
      const result = matcher.match({ ...listing, ...fields });
      expect(result.matchType).toBe("unmatched");
      expect(result.printingId).toBeNull();
    });
  });
});
// ─── Treatment filtering ──────────────────────────────────────────────────────
describe("treatment filtering", () => {
  it("does not prefer standard art when another printing also fits", () => {
    const result = matcher.match({
      rawName: "Tarmogoyf",
      setCode: "fst",
      collectorNumber: null,
      isFoil: false,
      price: "50.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    }, true);
    expect(result).toMatchObject({ matchType: "unmatched", printingId: null });
  });
  it("filters to borderless via treatment field, confidence 1.0", () => {
    const result = matcher.match({
      rawName: "Tarmogoyf",
      setCode: "fst",
      collectorNumber: null,
      isFoil: false,
      treatment: "borderless",
      price: "80.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.printingId).toBe("tgoyf-fst-brd"); // borderColor: "borderless"
    expect(result.confidence).toBe(1.0); // set + treatment narrowed to 1
  });
  it("filters to borderless via treatment field", () => {
    const result = matcher.match({
      rawName: "Tarmogoyf",
      setCode: "fst",
      collectorNumber: null,
      isFoil: false,
      treatment: "borderless",
      price: "80.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.printingId).toBe("tgoyf-fst-brd");
    expect(result.confidence).toBe(1.0);
  });
  it("handles showcase treatment via frameEffects", () => {
    const matcher2 = new CardMatcher();
    matcher2.buildForTesting([
      { id: "card-regular", setCode: "neo", setName: "Kamigawa: Neon Dynasty", collectorNumber: "100", isFoil: false, frameEffects: [], borderColor: null, cardName: "Invoke Calamity" },
      { id: "card-showcase", setCode: "neo", setName: "Kamigawa: Neon Dynasty", collectorNumber: "380", isFoil: false, frameEffects: ["showcase"], borderColor: null, cardName: "Invoke Calamity" },
    ]);
    const result = matcher2.match({
      rawName: "Invoke Calamity",
      setCode: "neo",
      collectorNumber: null,
      isFoil: false,
      treatment: "showcase",
      price: "10.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.printingId).toBe("card-showcase");
    expect(result.confidence).toBe(1.0);
  });
  it("handles extendedart treatment via frameEffects", () => {
    const matcher2 = new CardMatcher();
    matcher2.buildForTesting([
      { id: "card-regular", setCode: "mh3", setName: "Modern Horizons 3", collectorNumber: "50", isFoil: false, frameEffects: [], borderColor: null, cardName: "Flare of Cultivation" },
      { id: "card-ea", setCode: "mh3", setName: "Modern Horizons 3", collectorNumber: "280", isFoil: false, frameEffects: ["extendedart"], borderColor: null, cardName: "Flare of Cultivation" },
    ]);
    const result = matcher2.match({
      rawName: "Flare of Cultivation (Extended Art)",
      setCode: "mh3",
      collectorNumber: null,
      isFoil: false,
      treatment: "extendedart",
      price: "25.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    });
    expect(result.printingId).toBe("card-ea");
    expect(result.confidence).toBe(1.0);
  });
  it("rejects a treatment that disagrees with all matching printings", () => {
    const result = matcher.match({
      rawName: "Tarmogoyf",
      setCode: "fst",
      collectorNumber: null,
      isFoil: false,
      treatment: "showcase", // no showcase tarmogoyf exists in fixture
      price: "50.00",
      priceType: "sell",
      condition: "NM",
      inStock: true,
      sourceUrl: "https://example.com",
      setName: null,
    }, true);
    expect(result).toMatchObject({ matchType: "unmatched", printingId: null });
  });
});

describe("localized listings without collector numbers", () => {
  const card: ScrapedCard = { rawName: "Crop Rotation", setName: "Mystical Archive", setCode: null, collectorNumber: null,
    language: "ja", finish: "nonfoil", isFoil: false, condition: "NM", price: "33.17", priceType: "sell", inStock: true, sourceUrl: "https://example.test" };
  it("matches only an unambiguous Japanese printing, never English or another finish", () => {
    const m = new CardMatcher();
    const entry = { id: "jp", cardName: "Crop Rotation", setCode: "soa", setName: "Mystical Archive", collectorNumber: "116", isFoil: false, language: "ja" };
    m.buildForTesting([entry, { ...entry, id: "en", language: "en", collectorNumber: "51" }]);
    expect(m.match(card).printingId).toBe("jp");
    m.buildForTesting([entry, { ...entry, id: "ambiguous", collectorNumber: "117" }]);
    expect(m.match(card).printingId).toBeNull();
    m.buildForTesting([{ ...entry, language: "en" }]);
    expect(m.match(card).printingId).toBeNull();
  });
  it("requires the declared special treatment when several Japanese foils share a name", () => {
    const matcher = new CardMatcher();
    const entry = { cardName: "Crop Rotation", setCode: "soa", setName: "Mystical Archive", isFoil: true, language: "ja" };
    matcher.buildForTesting([
      { ...entry, id: "regular-foil", collectorNumber: "116" },
      { ...entry, id: "silver-scroll", collectorNumber: "181", promoTypes: ["silverscroll"] },
    ]);
    const foil = { ...card, finish: "foil" as const, isFoil: true };
    expect(matcher.match(foil).printingId).toBeNull();
    expect(matcher.match({ ...foil, treatment: "silverscroll" }).printingId).toBe("silver-scroll");
    expect(matcher.match({ ...foil, collectorNumber: "116", treatment: "silverscroll" }).printingId).toBeNull();
  });
});
describe("matching policy scope", () => {
  const listing: ScrapedCard = { rawName: "Tarmogoyf", setCode: "fst", setName: null, collectorNumber: null,
    isFoil: false, price: "1", priceType: "sell", condition: "NM", inStock: true, sourceUrl: "https://example.test" };
  it("preserves fallback matching at existing stores while strict stores reject ambiguity", () => {
    expect(matcher.match(listing).printingId).toBe("tgoyf-fst-nf");
    expect(matcher.match(listing, true).printingId).toBeNull();
  });
  it("uses the normal printing when an existing store has a bad collector number", () => {
    expect(matcher.match({ ...listing, collectorNumber: "999" }).printingId).toBe("tgoyf-fst-nf");
    expect(matcher.match({ ...listing, collectorNumber: "999" }, true).printingId).toBeNull();
  });
  it("never falls from a localized listing into the legacy English pipeline", () => {
    expect(matcher.match({ ...listing, language: "ja" }).printingId).toBeNull();
  });
});
// ─── An unknown set code must not resolve across sets ─────────────────────────
//
// A reskin set reprints a card under a new printed name while keeping the oracle
// name, so one card name has several printings in unrelated sets. A store that
// names a set we cannot resolve (its own promo abbreviation, say) used to be
// matched by taking the first candidate — the lowest collector number — which put
// a Throne of Eldraine promo's price on a Star Trek reprint. This is that case.
describe("unknown set code", () => {
  const KENRITH_ELD_303 = {
    id: "ken-eld-303", setCode: "eld", setName: "Throne of Eldraine", collectorNumber: "303",
    isFoil: false, finish: "nonfoil" as const, cardName: "Kenrith, the Returned King", promoTypes: ["buyabox"],
  };
  const KENRITH_ELD_303_F = { ...KENRITH_ELD_303, id: "ken-eld-303-f", isFoil: true, finish: "foil" as const };
  // A Star Trek reskin: same oracle name, low collector number, different set.
  const KENRITH_SDS_3 = {
    id: "ken-sds-3", setCode: "sds", setName: "Stardates", collectorNumber: "3", isFoil: false,
    finish: "nonfoil" as const, borderColor: "borderless", frameEffects: ["legendary", "inverted"],
    promoTypes: ["universesbeyond"], flavorName: "General Picard, Earth Warlord",
    cardName: "Kenrith, the Returned King",
  };
  const KENRITH_SDS_3_F = { ...KENRITH_SDS_3, id: "ken-sds-3-f", isFoil: true, finish: "foil" as const };
  const listing = {
    rawName: "Kenrith, the Returned King", setName: null, price: "3.40", priceType: "sell" as const,
    condition: "NM", inStock: true, sourceUrl: "https://shuffled.test/p",
  };
  let kenrith: CardMatcher;
  beforeEach(() => {
    kenrith = new CardMatcher();
    kenrith.buildForTesting([KENRITH_ELD_303, KENRITH_ELD_303_F, KENRITH_SDS_3, KENRITH_SDS_3_F]);
  });
  it("resolves by the printed collector number instead of another set's printing", () => {
    // "BABP" is the store's name for the Buy-a-Box promo; Scryfall files it as eld #303.
    const result = kenrith.match({ ...listing, setCode: "babp", collectorNumber: "303", finish: "foil", isFoil: true });
    expect(result).toMatchObject({ printingId: "ken-eld-303-f", matchType: "name_only", confidence: 0.9 });
    expect(kenrith.match({ ...listing, setCode: "peld", collectorNumber: "303", finish: "nonfoil", isFoil: false }))
      .toMatchObject({ printingId: "ken-eld-303" });
  });
  it("refuses when the unknown set supplies no collector to disambiguate it", () => {
    // Previously this returned the lowest collector number — the Star Trek reprint.
    const result = kenrith.match({ ...listing, setCode: "babp", collectorNumber: null, finish: "foil", isFoil: true });
    expect(result).toMatchObject({ printingId: null, matchType: "unmatched" });
  });
  it("still resolves a known set with a collector the set does not contain", () => {
    // Legacy behaviour, deliberately kept: a known set pins the printing family, so a
    // store's own numbering slip is tolerated rather than dropping the listing.
    const single = new CardMatcher();
    single.buildForTesting([KENRITH_ELD_303, KENRITH_ELD_303_F]);
    expect(single.match({ ...listing, setCode: "eld", collectorNumber: "999", finish: "nonfoil", isFoil: false }).printingId)
      .toBe("ken-eld-303");
  });
  it("prefers the collector over an inferred treatment", () => {
    // "Full Art" in a title is marketing text; the printed number is better evidence.
    const swamp = new CardMatcher();
    swamp.buildForTesting([
      { id: "sw-264", setCode: "one", setName: "Phyrexia: All Will Be One", collectorNumber: "264", isFoil: true, finish: "foil" as const, cardName: "Swamp" },
      { id: "sw-367", setCode: "one", setName: "Phyrexia: All Will Be One", collectorNumber: "367", isFoil: true, finish: "foil" as const, frameEffects: [] as string[], cardName: "Swamp" },
    ]);
    expect(swamp.match({
      rawName: "Swamp", setCode: "one", setName: null, collectorNumber: "367", finish: "foil", isFoil: true,
      treatment: "fullart", price: "35.00", priceType: "sell", condition: "NM", inStock: true, sourceUrl: "https://x.test",
    }).printingId).toBe("sw-367");
  });
});
// ─── The store's Language label must not hide the correct printing ────────────
//
// A store can file a printing under the wrong language. Crit Hit lists the
// Phyrexian-script Swamp as "English"; the index then has no English #367, so the
// old lookup fell through to name matching and priced the ~$100 card at the
// common Swamp's cost. Set + collector + finish identify the printing on their
// own, so the language is only allowed to narrow, never to hide.
describe("language disagreement", () => {
  const swamp = (collector: string, language: string, id: string) => ({
    id, setCode: "one", setName: "Phyrexia: All Will Be One", collectorNumber: collector,
    isFoil: true, finish: "foil" as const, language, cardName: "Swamp",
  });
  const listing = {
    rawName: "Swamp", setCode: "one", setName: null, collectorNumber: "367", finish: "foil" as const,
    isFoil: true, treatment: "fullart", price: "35.00", priceType: "sell" as const,
    condition: "NM", inStock: true, sourceUrl: "https://x.test",
  };
  it("matches the uniquely identified printing when the store says English", () => {
    const m = new CardMatcher();
    m.buildForTesting([swamp("264", "en", "sw-264-f"), swamp("367", "ph", "sw-367-f"), swamp("274", "en", "sw-274-f")]);
    // The store says English; the only #367 is the Phyrexian print. Set + collector +
    // finish identify it, so the label must not hide it.
    expect(m.match({ ...listing, language: "en" }).printingId).toBe("sw-367-f");
  });
  it("still refuses when two language variants share set, collector and finish", () => {
    // Then the language is the only thing that can decide it, and the store's is wrong.
    const m = new CardMatcher();
    m.buildForTesting([swamp("367", "ph", "sw-367-ph"), swamp("367", "en", "sw-367-en")]);
    expect(m.match({ ...listing, language: "ja" }).printingId).toBeNull();
  });
  it("does not relax a source-confirmed language", () => {
    const m = new CardMatcher();
    m.buildForTesting([swamp("367", "ph", "sw-367-ph")]);
    expect(m.match({ ...listing, language: "en", requireExactLanguage: true }, true).printingId).toBeNull();
  });
  it("keeps a real language match ahead of the language-free fallback", () => {
    const m = new CardMatcher();
    m.buildForTesting([swamp("367", "en", "sw-367-en"), swamp("9", "ph", "sw-9-ph")]);
    expect(m.match({ ...listing, collectorNumber: "367", language: "en" }).printingId).toBe("sw-367-en");
  });
  it("does not let an inferred treatment reject the collector's printing", () => {
    // "Full Art" in a title is marketing text; #367 is what the store printed.
    const m = new CardMatcher();
    m.buildForTesting([swamp("264", "en", "sw-264-f"), swamp("367", "ph", "sw-367-f")]);
    expect(m.match({ ...listing, treatment: "showcase" }).printingId).toBe("sw-367-f");
  });
});
describe("Surge Foil identity across all matching paths", () => {
  const regular = { id: "regular_foil", cardName: "Gleaming Splendor", setCode: "hob", setName: "The Hobbit",
    collectorNumber: "239", isFoil: true, finish: "foil" as const, borderColor: "borderless" };
  const surge = { ...regular, id: "surge_foil", collectorNumber: "275", promoTypes: ["surgefoil"] };
  const card: ScrapedCard = { rawName: "Gleaming Splendor", setCode: "hob", setName: null,
    collectorNumber: null, isFoil: true, finish: "foil", treatment: "borderless", condition: "NM",
    price: "180.00", priceType: "sell", inStock: true, sourceUrl: "https://example.com/card" };
  beforeEach(() => { matcher = new CardMatcher(); matcher.buildForTesting([regular, surge]); });
  it.each([false, true])("separates traditional and surge with exact matching = %s", (exact) => {
    expect(matcher.match(card, exact).printingId).toBe(regular.id);
    expect(matcher.match({ ...card, sourceTitle: "Gleaming Splendor (Borderless Surge Foil)" }, exact).printingId).toBe(surge.id);
  });
  it.each([false, true])("rejects the live retailer's contradictory HOB-275 foil SKU, exact = %s", (exact) => {
    expect(matcher.match({ ...card, collectorNumber: "275", sourceTitle: "Gleaming Splendor (Borderless) Near Mint Foil" }, exact).printingId).toBeNull();
    expect(matcher.match({ ...card, collectorNumber: "239", sourceTitle: "Gleaming Splendor (Surge Foil)" }, exact).printingId).toBeNull();
  });
  it("cannot relax a language lookup into a different foil treatment", () => {
    matcher = new CardMatcher();
    matcher.buildForTesting([{ ...surge, language: "ph" }]);
    expect(matcher.match({ ...card, collectorNumber: "275" }, true).printingId).toBeNull();
  });
  it("cannot use fuzzy fallback to cross foil treatments", () => {
    matcher = new CardMatcher();
    matcher.buildForTesting([surge]);
    expect(matcher.match({ ...card, rawName: "Gleaming Splendorr" }).printingId).toBeNull();
    expect(matcher.match({ ...card, rawName: "Gleaming Splendorr", sourceTitle: "Gleaming Splendor Surge Foil" }).printingId).toBe(surge.id);
  });
  it("cannot bypass the constraint through catalogue cleanup", () => {
    expect(matcher.matchCatalogueName({ ...card, collectorNumber: "275", sourceNameCleanup: true }).printingId).toBeNull();
  });
  it("requires the source's Scryfall ID to agree with its foil label", () => {
    expect(matcher.match({ ...card, scryfallId: "surge" }, true).printingId).toBeNull();
    expect(matcher.match({ ...card, scryfallId: "surge", sourceTitle: "Gleaming Splendor Surgefoil" }, true).printingId).toBe(surge.id);
  });
});

describe("hard finish constraints for every source", () => {
  it("requires a source-confirmed special finish on the Scryfall printing", () => {
    const m = new CardMatcher();
    m.buildForTesting([{ id: "special_foil", cardName: "Cloud, Midgar Mercenary", setCode: "fin", setName: "Final Fantasy",
      collectorNumber: "564", language: "en", isFoil: true, finish: "foil", promoTypes: ["chocobotrackfoil"] }]);
    const offer: ScrapedCard = { rawName: "Cloud, Midgar Mercenary", setCode: "fin", setName: "Final Fantasy", collectorNumber: "564",
      language: "en", finish: "foil", isFoil: true, condition: "NM", price: "6.00", priceType: "sell", inStock: true,
      requiredPromoType: "chocobotrackfoil", sourceUrl: "https://example.com/card" };
    expect(m.match(offer, true).printingId).toBe("special_foil");
    expect(m.match({ ...offer, requiredPromoType: "rainbowfoil" }, true).printingId).toBeNull();
  });
  it.each([false,true])("never substitutes foil for nonfoil or vice versa, strict = %s", (strict) => {
    const card: ScrapedCard = { rawName: "Rith, the Awakener", setCode: "inv", setName: null, collectorNumber: null,
      isFoil: false, finish: "nonfoil", price: "3.50", priceType: "sell", condition: "NM", inStock: true, sourceUrl: "https://example.com" };
    const m = new CardMatcher();
    m.buildForTesting([{ id: "rith_foil", cardName: card.rawName, setCode: "inv", setName: "Invasion", collectorNumber: "267", isFoil: true }]);
    expect(m.match(card, strict).printingId).toBeNull();
    expect(m.match({ ...card, rawName: "Rith, the Awakenerr" }, strict).printingId).toBeNull();
    expect(m.match({ ...card, collectorNumber: "267" }, strict).printingId).toBeNull();
    expect(m.match({ ...card, finish: "foil", isFoil: true }, strict).printingId).toBe("rith_foil");
    expect(m.match({ ...card, finish: "etched", isFoil: true }, strict).printingId).toBeNull();
  });
});

// ─── Store category labels ────────────────────────────────────────────────────

const RIDDLES_HOB_EA = { id: "riddles_hob", cardName: "Riddles in the Dark", setCode: "hob", setName: "The Hobbit",
  collectorNumber: "292", isFoil: false, finish: "nonfoil" as const, frameEffects: ["extendedart"] };
const RIDDLES_HOB_EA_F = { ...RIDDLES_HOB_EA, id: "riddles_hob_foil", isFoil: true, finish: "foil" as const };
const RIDDLES_PSPL_EA = { id: "riddles_pspl", cardName: "Riddles in the Dark", setCode: "pspl", setName: "Spotlight Series",
  collectorNumber: "12", isFoil: false, finish: "nonfoil" as const, frameEffects: ["extendedart"] };
const FORGE_APC_F = { id: "forge_apc_foil", cardName: "Battlefield Forge", setCode: "apc", setName: "Apocalypse",
  collectorNumber: "139", isFoil: true, finish: "foil" as const };
const FORGE_TRC_SURGE = { id: "forge_trc_surge", cardName: "Battlefield Forge", setCode: "trc", setName: "Star Trek Commander",
  collectorNumber: "514", isFoil: true, finish: "foil" as const, promoTypes: ["surgefoil"] };
const AVACYN_2XM_F = { id: "avacyn_2xm_foil", cardName: "Avacyn, Angel of Hope", setCode: "2xm", setName: "Double Masters",
  collectorNumber: "8", isFoil: true, finish: "foil" as const };
const RISE_SLD_233 = { id: "rise_sld_233", cardName: "Rise of the Dark Realms", setCode: "sld", setName: "Secret Lair Drop",
  collectorNumber: "233", isFoil: false, finish: "nonfoil" as const, borderColor: "borderless" };
const ZILORTHA_IKO = { id: "zilortha_iko", cardName: "Zilortha, Strength Incarnate", setCode: "iko", setName: "Ikoria: Lair of Behemoths",
  collectorNumber: "275", isFoil: false, finish: "nonfoil" as const, flavorName: "Godzilla, King of the Monsters" };

const base = (fields: Partial<ScrapedCard>): ScrapedCard => ({ rawName: "Riddles in the Dark", price: "1.00",
  priceType: "sell", condition: "NM", isFoil: false, inStock: true, sourceUrl: "https://example.com",
  setCode: null, setName: null, collectorNumber: null, ...fields });

describe("store category labels", () => {
  const catalogue = [RIDDLES_HOB_EA, RIDDLES_HOB_EA_F, RIDDLES_PSPL_EA, FORGE_APC_F, FORGE_TRC_SURGE];
  beforeEach(() => { matcher = new CardMatcher(); matcher.buildForTesting(catalogue); });

  it("resolves a category's packaging qualifier to the parent set", () => {
    const card = base({ rawName: "Riddles in the Dark", setName: "The Hobbit Variants", treatment: "extendedart" });
    expect(matcher.match(card).printingId).toBe("riddles_hob");
    expect(matcher.match({ ...card, finish: "foil", isFoil: true }).printingId).toBe("riddles_hob_foil");
  });

  it("does not let a surge foil category settle for an ordinary foil of another set", () => {
    const card = base({ rawName: "Battlefield Forge", setName: "Star Trek Commander Variants", finish: "foil", isFoil: true,
      sourceTitle: "Battlefield Forge - Surge Foil" });
    expect(matcher.match(card).printingId).toBe("forge_trc_surge");
    expect(matcher.match({ ...card, setName: null, sourceTitle: "Battlefield Forge - Foil" }).printingId).toBe("forge_apc_foil");
  });

  it("refuses to guess when an unknown category leaves more than one set", () => {
    const m = new CardMatcher(); m.buildForTesting([LIGHTNING_BOLT_M10_NF, LIGHTNING_BOLT_M11_NF]);
    const card = base({ rawName: "Lightning Bolt", setName: "Singles Bin", finish: "nonfoil" });
    expect(m.match(card).printingId).toBeNull();
    // With no set named at all the legacy best-effort path still applies.
    expect(m.match({ ...card, setName: null }).printingId).not.toBeNull();
  });
});

describe("contradictory collector numbers", () => {
  it("does not price a token product as the card sharing its number", () => {
    const m = new CardMatcher(); m.buildForTesting([AVACYN_2XM_F]);
    const token = base({ rawName: "Beast Token // Thopter Token", setCode: "2xm", collectorNumber: "8", finish: "foil", isFoil: true });
    expect(m.match(token).printingId).toBeNull();
    expect(m.match(token, true).printingId).toBeNull();
  });

  it("does not price a store's wrong SKU beside a different card title", () => {
    const m = new CardMatcher(); m.buildForTesting([RISE_SLD_233]);
    const wrong = base({ rawName: "Ludevic, Necrogenius // Olag, Ludevic's Hubris", setCode: "sld", collectorNumber: "233" });
    expect(m.match(wrong).printingId).toBeNull();
    expect(m.match(wrong, true).printingId).toBeNull();
  });

  it("accepts a collector number for a reskin named by its printed flavor name", () => {
    const m = new CardMatcher(); m.buildForTesting([ZILORTHA_IKO]);
    const reskin = base({ rawName: "Godzilla, King of the Monsters", setCode: "iko", collectorNumber: "275" });
    expect(m.match(reskin).printingId).toBe("zilortha_iko");
    expect(m.match(reskin, true).printingId).toBe("zilortha_iko");
  });
});

describe("catalogue set-name spellings", () => {
  const dgm = { id: "dgm", cardName: "Legion Loyalist", setCode: "dgm", setName: "Dragon's Maze",
    collectorNumber: "3", isFoil: false, finish: "nonfoil" as const };
  const v14 = { id: "v14", cardName: "Exalted Angel", setCode: "v14", setName: "From the Vault: Annihilation",
    collectorNumber: "1", isFoil: false, finish: "nonfoil" as const };
  const msc = { id: "msc", cardName: "Loyal Retainers", setCode: "msc", setName: "Marvel Super Heroes Commander",
    collectorNumber: "136", isFoil: false, finish: "nonfoil" as const };

  it("treats an omitted apostrophe as the same set", () => {
    const m = new CardMatcher(); m.buildForTesting([dgm]);
    expect(m.match(base({ rawName: "Legion Loyalist", setName: "Dragons Maze", collectorNumber: "3" })).printingId).toBe("dgm");
  });

  it("expands the storefront's FTV shorthand", () => {
    const m = new CardMatcher(); m.buildForTesting([v14]);
    expect(m.match(base({ rawName: "Exalted Angel", setName: "Ftv Annihilation", collectorNumber: "1" })).printingId).toBe("v14");
  });

  it("maps a Commander: label the same way on the legacy path", () => {
    const m = new CardMatcher(); m.buildForTesting([msc]);
    expect(m.match(base({ rawName: "Loyal Retainers", setName: "Commander: Marvel Super Heroes", collectorNumber: "136" })).printingId).toBe("msc");
  });
});

it("resolves a plain set's singles category", () => {
  const m = new CardMatcher();
  m.buildForTesting([
    { id: "trk", cardName: "Engineered Explosives", setCode: "trk", setName: "Star Trek", collectorNumber: "382", isFoil: false, finish: "nonfoil" as const },
    { id: "5dn", cardName: "Engineered Explosives", setCode: "5dn", setName: "Fifth Dawn", collectorNumber: "118", isFoil: false, finish: "nonfoil" as const },
  ]);
  expect(m.match(base({ rawName: "Engineered Explosives", setName: "Star Trek Singles" })).printingId).toBe("trk");
});

describe("catalogue set labels that are not Scryfall names", () => {
  const catalogue = [
    { id: "lea", cardName: "Northern Paladin", setCode: "lea", setName: "Limited Edition Alpha", collectorNumber: "29", isFoil: false, finish: "nonfoil" as const },
    { id: "leb", cardName: "Northern Paladin", setCode: "leb", setName: "Limited Edition Beta", collectorNumber: "30", isFoil: false, finish: "nonfoil" as const },
    { id: "3ed", cardName: "Northern Paladin", setCode: "3ed", setName: "Revised Edition", collectorNumber: "29", isFoil: false, finish: "nonfoil" as const },
    { id: "7ed", cardName: "Northern Paladin", setCode: "7ed", setName: "Seventh Edition", collectorNumber: "28", isFoil: false, finish: "nonfoil" as const },
  ];

  it.each([
    ["Alpha", "lea"], ["Beta", "leb"], ["Revised", "3ed"], ["Revised/3rd Edition", "3ed"],
  ])("resolves %s to %s", (label, code) => {
    const m = new CardMatcher();
    m.buildForTesting(catalogue);
    expect(m.resolveSetLabel(label)).toBe(code);
  });

  it("prices the Alpha listing to Alpha instead of the cheapest printing of that name", () => {
    const m = new CardMatcher();
    m.buildForTesting(catalogue);
    const card = base({ rawName: "Northern Paladin", setName: "Alpha", price: "1267.18" });
    expect(m.match(card).printingId).toBe("lea");
  });

  it("withholds an aggregate category label rather than choosing a set", () => {
    const m = new CardMatcher();
    m.buildForTesting(catalogue);
    const card = base({ rawName: "Northern Paladin", setName: "Magic Singles" });
    expect(m.match(card).printingId).toBeNull();
  });
});


// ─── Unmatched causes ─────────────────────────────────────────────────────────
describe("diagnose", () => {
  function card(overrides: Partial<ScrapedCard> = {}): ScrapedCard {
    return {
      rawName: "Lightning Bolt", setCode: "m10", setName: "Magic 2010", collectorNumber: "149",
      price: "1.00", priceType: "sell", condition: "NM", isFoil: false, inStock: true,
      sourceUrl: "https://example.com", ...overrides,
    };
  }

  it("separates a missing set label from a missing collector number", () => {
    expect(matcher.diagnose(card({ setCode: null, setName: "Definitely Not A Set" }))).toBe("unknown_set");
    expect(matcher.diagnose(card({ collectorNumber: null }))).toBe("missing_collector");
    expect(matcher.diagnose(card({ collectorNumber: "14/149" }))).toBe("collector_format");
  });

  it("separates an unknown name from a finish or treatment contradiction", () => {
    expect(matcher.diagnose(card({ rawName: "Not A Real Card" }))).toBe("unknown_name");
    expect(matcher.diagnose(card({ rawName: "Tarmogoyf", setCode: "fst", setName: "Future Sight",
      collectorNumber: "153", finish: "foil" }))).toBe("finish_mismatch");
    expect(matcher.diagnose(card({ rawName: "Tarmogoyf", setCode: "fst", setName: "Future Sight",
      collectorNumber: "153", treatment: "showcase" }))).toBe("alternate_treatment");
  });

  it("does not call an art card or a source-declared non-single a matching failure", () => {
    expect(matcher.diagnose(card({ rawName: "Lightning Bolt Art Card", setCode: null, setName: null }))).toBe("art_card");
    expect(matcher.diagnose(card({ unmatchedReason: "sealed product" }))).toBe("source_incomplete");
  });

  it("reports an unsupported language rather than a missing card", () => {
    expect(matcher.diagnose(card({ language: "ja" }))).toBe("unsupported_language");
  });
});

it("uses the requested printing id when collector index entries collide", () => {
  const m = new CardMatcher();
  const printing = { cardName: "Sol Ring", setCode: "ltc", setName: "Commander", collectorNumber: "284", isFoil: false };
  m.buildForTesting([
    { ...printing, id: "5805f64c-dd88-4e94-8f0a-a01dae67e3ba" },
    { ...printing, id: "synthetic-collision" },
  ]);
  const offer: ScrapedCard = { rawName: "Sol Ring", setCode: "ltc", setName: "Commander", sourceUrl: "https://example.test/1", collectorNumber: "284", isFoil: false,
    condition: "NM", price: "3.36", priceType: "sell", inStock: true,
    scryfallId: "5805f64c-dd88-4e94-8f0a-a01dae67e3ba", languageFromScryfallId: true, requiresExactPrinting: true };
  expect(m.match(offer).printingId).toBe("5805f64c-dd88-4e94-8f0a-a01dae67e3ba");
  expect(m.match({ ...offer, setCode: "other" }).printingId).toBeNull();
});
