/**
 * Regression cover for the catalogue formats of the re-enabled Shopify stores.
 *
 * Each case is a real title/SKU observed on the live storefront during
 * onboarding; no synthetic success is asserted for data the store never sent.
 */
import { describe, expect, it } from "vitest";
import { CardMatcher } from "../matching/card-matcher.js";
import { matchSourceCard } from "../matching/match-source-card.js";
import { parseSkuData } from "./sku-parser.js";
import { mapProduct } from "./shopify.js";
import type { ShopifyProduct, ShopifyVariant } from "./shopify-types.js";
import { STORE_REGISTRY, type ShopifyStoreConfig } from "./stores.config.js";
import { variantLanguage } from "./title-parsers/catalogue.js";

const config = (id: string): ShopifyStoreConfig => {
  const store = STORE_REGISTRY.find((s) => s.id === id)!;
  return { id, baseUrl: store.baseUrl, ...store.shopify! };
};

let nextId = 1;
function variant(title: string, sku: string | null, price = "1.00", available = true): ShopifyVariant {
  return { id: nextId++, title, currencyCode: "AUD", price, sku, available, inventory_quantity: available ? 1 : 0,
    option1: title, option2: null, option3: null };
}
function product(title: string, variants: ShopifyVariant[], productType = "Magic: The Gathering TCG",
  optionName = "Condition"): ShopifyProduct {
  return { id: nextId++, title, handle: `p-${nextId}`, product_type: productType, tags: [],
    options: [{ name: optionName, values: variants.map((v) => v.title) }], variants };
}

const printings = [
  { id: "tmt-304", cardName: "Michelangelo, Improviser", setCode: "tmt", setName: "Teenage Mutant Ninja Turtles",
    collectorNumber: "304", isFoil: true, finish: "foil" as const, borderColor: "borderless", language: "en" },
  { id: "fic-469", cardName: "Snapcaster Mage", setCode: "fic", setName: "Final Fantasy Commander",
    collectorNumber: "469", isFoil: true, finish: "foil" as const, borderColor: "borderless", language: "en" },
  { id: "soa-176-ja", cardName: "Pyretic Ritual", setCode: "soa", setName: "Secrets of Strixhaven Mystical Archive",
    collectorNumber: "176", isFoil: true, finish: "foil" as const, language: "ja", promoTypes: ["silverscroll"] },
  { id: "fin-317", cardName: "Sephiroth, Fabled SOLDIER", setCode: "fin", setName: "Final Fantasy",
    collectorNumber: "317", isFoil: false, finish: "nonfoil" as const, language: "en", borderColor: "borderless" },
  { id: "ecc-143", cardName: "Timeless Lotus", setCode: "ecc", setName: "Lorwyn Eclipsed Commander",
    collectorNumber: "143", isFoil: false, finish: "nonfoil" as const, language: "en" },
  { id: "tla-246", cardName: "Toph, Hardheaded Teacher", setCode: "tla", setName: "Avatar: The Last Airbender",
    collectorNumber: "246", isFoil: false, finish: "nonfoil" as const, language: "en" },
  { id: "sos-85", cardName: "Grave Researcher", setCode: "sos", setName: "Secrets of Strixhaven",
    collectorNumber: "85", isFoil: false, finish: "nonfoil" as const, language: "en" },
  { id: "mh2-289", cardName: "Chainer, Nightmare Adept", setCode: "mh2", setName: "Modern Horizons 2",
    collectorNumber: "289", isFoil: false, finish: "nonfoil" as const, language: "en" },
  { id: "tla-77", cardName: "The Unagi of Kyoshi Island", setCode: "tla", setName: "Avatar: The Last Airbender",
    collectorNumber: "77", isFoil: false, finish: "nonfoil" as const, language: "en" },
  { id: "hoc-19", cardName: "Orcish Bowmasters", setCode: "hoc", setName: "The Hobbit Eternal",
    collectorNumber: "19", isFoil: true, finish: "foil" as const, borderColor: "borderless", language: "en" },
  { id: "hob-136", cardName: "Radagast of Rhosgobel", setCode: "hob", setName: "The Hobbit",
    collectorNumber: "136", isFoil: false, finish: "nonfoil" as const, language: "en" },
];
const matcher = new CardMatcher();
matcher.buildForTesting(printings);

const matchOf = (p: ShopifyProduct, id: string) => {
  const cards = mapProduct(p, config(id));
  return { cards, matches: cards.map((c) => matchSourceCard(matcher, c, true).printingId) };
};

describe("SKU formats repaired for re-enabled stores", () => {
  it("reads ScryPOS SKUs with a printing sub-number", () => {
    expect(parseSkuData("MTG-EN-MH2-289-001-NO-1")).toEqual({ setCode: "mh2", collectorNumber: "289", isFoil: false });
    expect(parseSkuData("MTG-EN-SOA-34-NO-1")).toEqual({ setCode: "soa", collectorNumber: "34", isFoil: false });
  });
  it("reads Hololuck's MTG-SIN SKUs and ignores the treatment marker", () => {
    expect(parseSkuData("MTG-SIN-TLA-77")).toEqual({ setCode: "tla", collectorNumber: "77", isFoil: null });
    expect(parseSkuData("MTG-SIN-TLA-349SC")).toEqual({ setCode: "tla", collectorNumber: "349", isFoil: null });
    expect(parseSkuData("MTG-SIN-TLA-306BL")).toEqual({ setCode: "tla", collectorNumber: "306", isFoil: null });
  });
  it("never mistakes the collector number for the language", () => {
    const p = product("Grave Researcher [Secrets of Strixhaven]", [variant("Near Mint", "MTG-EN-SOS-85-NO-1")]);
    expect(variantLanguage(p, p.variants[0])).toBe("en");
  });
});

describe("Adventurers Guild (numbered catalogue)", () => {
  const p = product("Michelangelo, Improviser 304/190 (Teenage Mutant Ninja Turtles)  - Borderless Gold Signature Foil",
    [variant("NM", "461bacd7-a155-4dc3-806d-6c1d1a5e243b_store")]);
  it("maps the collector and resolves the set name", () => {
    const { cards, matches } = matchOf(p, "adventurers_guild");
    expect(cards[0]).toMatchObject({ rawName: "Michelangelo, Improviser", collectorNumber: "304", finish: "foil" });
    expect(matches).toEqual(["tmt-304"]);
  });
  it("keeps Japanese alternate-art copies distinct and strips the annotation", () => {
    const jp = product("Pyretic Ritual JP Alternate Art Silver Scroll Foil 176 (Secrets of Strixhaven: Mystical Archive)  - Foil",
      [variant("NM", "d288147a-2829-4158-a608-ad79b2641a75_store")]);
    const { cards, matches } = matchOf(jp, "adventurers_guild");
    expect(cards[0]).toMatchObject({ rawName: "Pyretic Ritual", language: "ja", treatment: "silverscroll" });
    expect(matches).toEqual(["soa-176-ja"]);
  });
});

describe("Urban Empire (collector before treatment)", () => {
  it("reads a set code without a treatment bracket and a collector after treatments", () => {
    const plain = product("Marsh Flats - Zendikar (ZEN)", [variant("Default Title", "1")], "Singles", "Title");
    expect(mapProduct(plain, config("urban_empire"))[0]).toMatchObject({ rawName: "Marsh Flats", setCode: "zen" });
    const numbered = product("Uldaros Theorix (Showcase) (Fracture Foil) (0421) - Reality Fracture (FRA)", [variant("Default Title", "2")], "Singles", "Title");
    expect(mapProduct(numbered, config("urban_empire"))[0]).toMatchObject({ rawName: "Uldaros Theorix", setCode: "fra", collectorNumber: "421", finish: "foil" });
  });
  it("extracts the live Picard image identifier and multiple treatments", () => {
    const p = product("Captain Jean-Luc Picard (Showcase) (Surge Foil) - Star Trek (TRK)",
      [variant("Default Title", "42824", "260.00")], "Singles", "Title");
    p.imageAlt = "Captain Jean-Luc Picard #497 Showcase Surge Foil Mythic Rare from Magic the Gathering Star Trek (TRK), Near Mint";
    expect(mapProduct(p, config("urban_empire"))[0]).toMatchObject({ rawName: "Captain Jean-Luc Picard", setCode: "trk", collectorNumber: "497", treatment: "showcase", finish: "foil" });
    p.imageAlt = "Unrelated card #123";
    expect(mapProduct(p, config("urban_empire"))[0].collectorNumber).toBeNull();
    p.description = "Card: Captain Jean-Luc Picard\nSet: Star Trek (TRK)\nCollector Number: #497\nRarity: Mythic Rare";
    expect(mapProduct(p, config("urban_empire"))[0].collectorNumber).toBe("497");
    p.imageAlt = "Captain Jean-Luc Picard #498 Showcase Surge Foil";
    expect(mapProduct(p, config("urban_empire"))[0].unmatchedReason).toMatch(/Conflicting/);
  });
  it("uses the numeric collector instead of the treatment bracket", () => {
    const p = product("Sephiroth, Fabled SOLDIER (0317) (Borderless) - FINAL FANTASY (FIN)",
      [variant("Default Title", "42824", "92.00", false)], "Singles", "Title");
    const { cards, matches } = matchOf(p, "urban_empire");
    expect(cards[0]).toMatchObject({ collectorNumber: "317", setCode: "fin", treatment: "borderless" });
    expect(matches).toEqual(["fin-317"]);
  });
});

describe("HOKO Collectables (collector, rarity, set, game)", () => {
  it("removes the game prefix from live numbered titles", () => {
    const p = product("Magic Cecil, Dark Knight (Borderless) 380 Final Fantasy Magic: The Gathering",
      [variant("Default Title", "mtg-088")], "Magic: The Gathering Single", "Title");
    expect(mapProduct(p, config("hoko_collectables"))[0]).toMatchObject({ rawName: "Cecil, Dark Knight", collectorNumber: "380", setName: "Final Fantasy", treatment: "borderless" });
  });
  it("normalises HOKO condition and Commander metadata from the live title", () => {
    const p = product("Magic Vernal Fen 63 Rare Commander: Lorwyn Eclipsed Magic: The Gathering Near Mint",
      [variant("Default Title", "stock-1")], "Magic: The Gathering Single", "Title");
    expect(mapProduct(p, config("hoko_collectables"))[0]).toMatchObject({ rawName: "Vernal Fen", setCode: "ecc", collectorNumber: "63", condition: "NM" });
    p.title = "Vernal Fen 63 Rare Commander: Lorwyn Eclipsed Magic: The Gathering Near Mint";
    expect(mapProduct(p, config("hoko_collectables"))[0]).toMatchObject({ rawName: "Vernal Fen", setCode: "ecc", collectorNumber: "63" });
  });
  it("excludes a sealed item and a graded card", () => {
    const sealed = product("MTG Teenage Mutant Ninja Turtles Commander Deck Sealed", [variant("Default Title", null)], "Sealed Product", "Title");
    const graded = product("Magic Lightning Bolt PSA 10", [variant("Default Title", null)], "MTG Single", "Title");
    expect(mapProduct(sealed, config("hoko_collectables"))).toEqual([]);
    expect(mapProduct(graded, config("hoko_collectables"))).toEqual([]);
  });
  it("resolves a Commander set label and keeps the collector", () => {
    const p = product("Timeless Lotus 143 Mythic Commander: Lorwyn Eclipsed Magic: The Gathering NM",
      [variant("Default Title", "mtgbruh-088", "11.00", false)], "Magic: The Gathering Single", "Title");
    const { cards, matches } = matchOf(p, "hoko_collectables");
    expect(cards[0]).toMatchObject({ collectorNumber: "143", setCode: "ecc" });
    expect(matches).toEqual(["ecc-143"]);
  });
  it("reads a collector that follows a treatment bracket", () => {
    const p = product("Ran and Shaw (Borderless) 325 Avatar: The Last Airbender Magic: The Gathering NM",
      [variant("Default Title", "mtg003--073", "7.00", false)], "Magic: The Gathering Single", "Title");
    const { cards } = matchOf(p, "hoko_collectables");
    expect(cards[0]).toMatchObject({ collectorNumber: "325", setName: "Avatar: The Last Airbender" });
  });
  it("does not invent a set for a title that names none", () => {
    const p = product("Earthbender Ascension 175", [variant("Default Title", "mtgkkk31", "8.00", false)],
      "MTG Single", "Title");
    const { matches } = matchOf(p, "hoko_collectables");
    expect(matches.every((m) => m === null)).toBe(true);
  });
});

describe("Hololuck (emoji title, SKU printing)", () => {
  it("recovers the card name from the decorated title", () => {
    const p = product("\u{1F4AB}  The Unagi of Kyoshi Island  - TLA 77 \u{1F4AB} Avatar: The Last Airbender \u{1F4AB} MTG NM",
      [variant("Default Title", "MTG-SIN-TLA-77", "8.00", false)], "Singles", "Title");
    const { cards, matches } = matchOf(p, "hololuck");
    expect(cards[0]).toMatchObject({ rawName: "The Unagi of Kyoshi Island", setCode: "tla", collectorNumber: "77" });
    expect(matches).toEqual(["tla-77"]);
  });
  it("drops a title without a verified SKU printing instead of guessing", () => {
    const p = product("\u{1F4AB}  Set of Full Art Appa Lands FOIL - TLA \u{1F4AB} Avatar: The Last Airbender",
      [variant("Default Title", "MTG-SIN-TLA-APPAF", "40.00", false)], "Singles", "Title");
    expect(mapProduct(p, config("hololuck"))).toEqual([]);
  });
});

describe("Mighty Cool Games (ScryPOS SKU + bracketed set)", () => {
  it("matches a printing from the SKU even when the set bracket uses prose", () => {
    const p = product("Grave Researcher [Secrets of Strixhaven]", [variant("Near Mint", "MTG-EN-SOS-85-NO-1", "3.10")],
      "MTG Single");
    const { cards, matches } = matchOf(p, "mighty_cool_games");
    expect(cards[0]).toMatchObject({ setCode: "sos", collectorNumber: "85", finish: "nonfoil" });
    expect(matches).toEqual(["sos-85"]);
  });
  it("reads the sub-numbered Modern Horizons SKU", () => {
    const p = product("Chainer, Nightmare Adept [Modern Horizons 2]",
      [variant("Near Mint", "MTG-EN-MH2-289-001-NO-1", "1.40")], "MTG Single");
    expect(matchOf(p, "mighty_cool_games").matches).toEqual(["mh2-289"]);
  });
});

describe("Good Games Cannington (per-set collections)", () => {
  const tags = ["Inventory Type: SINGLES", "Location: Cannington", "Magic: The Gathering", "Set: The Hobbit"];
  const mtg = product("Radagast of Rhosgobel 136 (The Hobbit)", [variant("NM", "ad540cc600995c6ea6d3172cd0c0bb1b_store", "4.50")]);
  it("maps an MTG single and resolves the Hobbit set label", () => {
    const { cards, matches } = matchOf({ ...mtg, tags }, "good_games_cannington");
    expect(cards[0]).toMatchObject({ collectorNumber: "136", setCode: "hob", condition: "NM" });
    expect(matches).toEqual(["hob-136"]);
  });
  it("rejects sealed and non-MTG products in the same collection page", () => {
    expect(mapProduct({ ...mtg, tags, product_type: "Magic Sealed" }, config("good_games_cannington"))).toEqual([]);
    expect(mapProduct({ ...mtg, tags: ["Pokemon"], product_type: "Pokemon TCG" }, config("good_games_cannington"))).toEqual([]);
  });
});

describe("Omega Games (numbered catalogue, mixed store)", () => {
  it("maps singles and skips sealed titles", () => {
    const single = product("Orcish Bowmasters 19 (The Hobbit: Eternal-Legal)  - Borderless Foil",
      [variant("NM", "hash_store", "101.32")]);
    const sealed = product("Magic Star Trek - Bundle (PREORDER)", [variant("Default Title", null, "95.00")],
      "Magic: The Gathering TCG", "Title");
    expect(matchOf(single, "omega_games").matches).toEqual(["hoc-19"]);
    expect(mapProduct(sealed, config("omega_games"))).toEqual([]);
  });
});
