import { describe, it, expect } from "vitest";
import { isTokenOrEmblem, mapProduct, parseSkuData } from "./shopify.js";
import { STORE_REGISTRY, type ShopifyStoreConfig } from "./stores.config.js";
import { CardMatcher } from "../matching/card-matcher.js";
// ─── Helpers ──────────────────────────────────────────────────────────────────
function product(title: string, product_type = "") {
  return { id: 1, title, handle: "", product_type, tags: [], options: [], variants: [] };
}
// ─── isTokenOrEmblem ──────────────────────────────────────────────────────────
describe("isTokenOrEmblem", () => {
  it("returns false for a normal card", () => {
    expect(isTokenOrEmblem(product("Lightning Bolt"))).toBe(false);
  });
  it("returns true when title contains 'token'", () => {
    expect(isTokenOrEmblem(product("Elemental Token"))).toBe(true);
  });
  it("returns true when title contains 'emblem'", () => {
    expect(isTokenOrEmblem(product("Garruk Emblem"))).toBe(true);
  });
  it("is case-insensitive for token", () => {
    expect(isTokenOrEmblem(product("TOKEN CREATURE"))).toBe(true);
  });
  it("is case-insensitive for emblem", () => {
    expect(isTokenOrEmblem(product("EMBLEM: Liliana"))).toBe(true);
  });
  it("returns true when product_type is 'token'", () => {
    expect(isTokenOrEmblem(product("Llanowar Elves", "token"))).toBe(true);
  });
  it("returns true when product_type is 'Token' (case-insensitive)", () => {
    expect(isTokenOrEmblem(product("Llanowar Elves", "Token"))).toBe(true);
  });
  // DFC regression — the bug we fixed
  it("returns false for DFC card with // in title", () => {
    expect(isTokenOrEmblem(product("Delver of Secrets // Insectile Aberration"))).toBe(false);
  });
  it("returns false for another DFC card", () => {
    expect(isTokenOrEmblem(product("Commit // Memory"))).toBe(false);
  });
  it("returns false for a card whose name contains 'token' as a substring but not a word", () => {
    // 'tokenization' should not match \btoken\b
    expect(isTokenOrEmblem(product("Tokenization"))).toBe(false);
  });
});
describe("mapProduct — art cards", () => {
  it("skips an art card whose title the parser would strip to the real card's name", () => {
    const config: ShopifyStoreConfig = { id: "s", baseUrl: "https://s.example", collectionHandle: null, titleFormat: "all-in-title" };
    expect(mapProduct(arcaneProduct("Lightning Bolt (Art Series)", ["Normal"]), config)).toEqual([]);
  });
});
describe("Shopify printing identity", () => {
  it("retains the cheapest available location variant and never reports synthetic quantity", () => {
    const config: ShopifyStoreConfig = {id:"guf",baseUrl:"https://guf.example",collectionHandle:null,locationVariants:true};
    const variants = [
      {id:1,price:"1.00",available:false}, {id:2,price:"4.00",available:true}, {id:3,price:"3.00",available:true},
    ].map((v)=>({...v,title:"Location",sku:"M11-149-EN-NF-1",compareAtPrice:"5.00",inventory_quantity:0,option1:null,option2:null,option3:null}));
    const [card]=mapProduct({...product("Lightning Bolt [Magic 2011]"),variants},config);
    expect(card).toMatchObject({price:"3.00",inStock:true,sourceVariantId:"3",originalPrice:"5.00"});
    expect(card.inventoryQuantity).toBeUndefined();
  });
  it("keeps GUF's location stock on the Japanese printing and separates same-name variants", () => {
    const setName = "Secrets of Strixhaven Mystical Archive";
    const config: ShopifyStoreConfig = { id: "guf", baseUrl: "https://guf.example", collectionHandle: null, locationVariants: true };
    const variants = [
      { id: 1, title: "Bendigo", sku: "SOA-116-JA-NF-1", price: "32.90", available: false },
      { id: 2, title: "Geelong", sku: "SOA-116-JA-NF-2", price: "32.90", available: true },
      { id: 3, title: "Bendigo", sku: "SOA-51-EN-NF-1", price: "5.00", available: true },
    ].map((variant) => ({ ...variant, inventory_quantity: 0, option1: variant.title, option2: null, option3: null }));
    const cards = mapProduct({ ...product(`Crop Rotation [${setName}]`), variants }, config);
    const matcher = new CardMatcher();
    const entry = { cardName: "Crop Rotation", setCode: "soa", setName, isFoil: false };
    matcher.buildForTesting([
      { ...entry, id: "english", collectorNumber: "51", language: "en" },
      { ...entry, id: "japanese", collectorNumber: "116", language: "ja" },
    ]);
    expect(cards.map((card) => [matcher.match(card).printingId, card.price, card.inStock])).toEqual([
      ["japanese", "32.90", true],
      ["english", "5.00", true],
    ]);
    expect(matcher.match({ ...cards[0], collectorNumber: "51" }).printingId).toBeNull();
  });
  it("extracts a Japanese artwork title with or without a Shopify SKU", () => {
    const config: ShopifyStoreConfig = { id: "s", baseUrl: "https://s.example", collectionHandle: null };
    for (const sku of ["MTG-SOA-116-OPGHCYS0EQ", ""]) {
      const listing = arcaneProduct("Crop Rotation (JP Alternate Art) - Secrets of Strixhaven Mystical Archive", ["Normal"]);
      listing.variants[0].sku = sku;
      expect(mapProduct(listing, config)).toEqual([expect.objectContaining({
        rawName: "Crop Rotation", language: "ja", finish: "nonfoil",
        setName: "Secrets of Strixhaven Mystical Archive",
      })]);
    }
  });
});
// ─── mapProduct — Arcane Alfred (set-slash-collector dialect, finish from
// the "Treatment" option) ─────────────────────────────────────────────────────
const arcaneConfig: ShopifyStoreConfig = {
  id: "arcane_alfred",
  baseUrl: "https://www.arcanealfred.com.au",
  collectionHandle: null,
  titleFormat: "set-slash-collector",
  ignoreFoilTags: true,
};
function arcaneProduct(title: string, finishes: string[], product_type = "Land", tags: string[] = []) {
  return {
    id: 1,
    title,
    handle: "test",
    product_type,
    tags,
    options: [{ name: "Condition", values: ["Near Mint"] }, { name: "Treatment", values: finishes }],
    variants: finishes.map((finish, i) => ({
      id: i, title: `Near Mint / ${finish}`, price: "2.00", sku: "B61B091C-48B4-46F3-94CA-2C941170B5F9",
      available: true, inventory_quantity: 0, option1: "Near Mint", option2: finish, option3: null,
    })),
  };
}
describe("mapProduct — Arcane Alfred titles", () => {
  it("reads set and collector from the title and finish from the Treatment option", () => {
    const cards = mapProduct(arcaneProduct("Shipwreck Marsh FRA/401", ["Regular", "Foil", "Etched"]), arcaneConfig);
    expect(cards.map((c) => [c.rawName, c.setCode, c.collectorNumber, c.finish, c.isFoil])).toEqual([
      ["Shipwreck Marsh", "fra", "401", "nonfoil", false],
      ["Shipwreck Marsh", "fra", "401", "foil", true],
      ["Shipwreck Marsh", "fra", "401", "etched", true],
    ]);
  });
  // The store tags a product "Foil" when any of its variants is foil.
  it("ignores a product-level Foil tag in favour of each variant's Treatment", () => {
    const cards = mapProduct(arcaneProduct("Forest FRA/395", ["Regular", "Foil"], "Basic Land — Forest", ["Foil", "Land"]), arcaneConfig);
    expect(cards.map((c) => c.finish)).toEqual(["nonfoil", "foil"]);
  });
  // Tokens and emblems aren't imported from Scryfall; this store puts the full type line in product_type.
  it("skips a token or emblem whose title doesn't say so", () => {
    expect(mapProduct(arcaneProduct("Treasure TFRA/15", ["Regular"], "Token Artifact — Treasure"), arcaneConfig)).toEqual([]);
    expect(mapProduct(arcaneProduct("Ajani, Adversary of Tyrants TMKM/20", ["Regular"], "Emblem — Ajani"), arcaneConfig)).toEqual([]);
  });
  it("skips a product whose title isn't a single's", () => {
    expect(mapProduct(arcaneProduct("Foundations Play Booster", ["Regular"], "Booster"), arcaneConfig)).toEqual([]);
  });
});
// ─── mapProduct — Mega Games title parsing (exercises the standard-dialect
// dispatch path end-to-end, including tag/SKU foil resolution) ───────────────
const megaConfig: ShopifyStoreConfig = {
  id: "mega_games",
  baseUrl: "https://www.megagames.com.au",
  collectionHandle: "mtg-singles",
};
function megaProduct(title: string, sku: string, tags: string[] = [], available = true) {
  return {
    id: 1,
    title,
    handle: "test",
    product_type: "Single Cards",
    tags,
    options: [{ name: "Title", values: ["Default Title"] }],
    variants: [{ id: 1, title: "Default Title", price: "5.00", sku, available, inventory_quantity: 1, option1: "Default Title", option2: null, option3: null }],
  };
}
describe("mapProduct — Mega Games titles", () => {
  it("extracts card name, set, and collector from standard title with Format C SKU", () => {
    const cards = mapProduct(megaProduct(
      "Prismari Charm (Foil) #0211 M U [SOS]",
      "SOS-U-M-0211-F",
      ["Uncommon", "Foil", "Magic Single Cards", "Secrets of Strixhaven", "SOS"],
    ), megaConfig);
    expect(cards).toHaveLength(1);
    expect(cards[0].rawName).toBe("Prismari Charm");
    expect(cards[0].setCode).toBe("sos");
    expect(cards[0].collectorNumber).toBe("211");
    expect(cards[0].isFoil).toBe(true);
  });
  it("extracts from title when SKU is absent (no-SKU product)", () => {
    const cards = mapProduct(megaProduct(
      "Blazing Firesinger // Seething Song #0109 R U [SOS]",
      "",
      ["Uncommon", "Non-Foil", "Magic Single Cards", "Secrets of Strixhaven", "SOS"],
    ), megaConfig);
    expect(cards).toHaveLength(1);
    expect(cards[0].rawName).toBe("Blazing Firesinger // Seething Song");
    expect(cards[0].setCode).toBe("sos");
    expect(cards[0].collectorNumber).toBe("109");
    expect(cards[0].isFoil).toBe(false);
  });
  it("extracts foil from 'Foil' tag for no-SKU product", () => {
    const cards = mapProduct(megaProduct(
      "Lorehold Charm (Foil) #0200 M U [SOS]",
      "",
      ["Uncommon", "Foil", "Magic Single Cards", "Secrets of Strixhaven", "SOS"],
    ), megaConfig);
    expect(cards).toHaveLength(1);
    expect(cards[0].isFoil).toBe(true);
    expect(cards[0].rawName).toBe("Lorehold Charm");
  });
  it("uses rightmost bracket as set code for two-bracket titles (no-SKU)", () => {
    const cards = mapProduct(megaProduct(
      "Scour for Scrap #0073 Bu U [EOE] [EOS]",
      "",
      ["Uncommon", "Non-Foil", "Magic Single Cards"],
    ), megaConfig);
    expect(cards).toHaveLength(1);
    expect(cards[0].rawName).toBe("Scour for Scrap");
    expect(cards[0].setCode).toBe("eos");
    expect(cards[0].collectorNumber).toBe("73");
  });
  it("uses rightmost bracket as set code for two-bracket titles (with Bu SKU)", () => {
    const cards = mapProduct(megaProduct(
      "Stock Up (Japanese Borderless) #0089 Bu U [SOS] [SOA]",
      "SOA-U-Bu-0089-N",
      ["Uncommon", "Non-Foil", "Magic Single Cards"],
    ), megaConfig);
    expect(cards).toHaveLength(1);
    expect(cards[0].rawName).toBe("Stock Up");
    expect(cards[0].setCode).toBe("soa");
    expect(cards[0].collectorNumber).toBe("89");
    expect(cards[0].isFoil).toBe(false);
  });
  it("strips Borderless parenthetical entirely from card name", () => {
    const cards = mapProduct(megaProduct(
      "Repel Calamity (Japanese Borderless) #0073 W U [SOS] [SOA]",
      "SOA-U-W-0073-N",
      ["Uncommon", "Non-Foil"],
    ), megaConfig);
    expect(cards).toHaveLength(1);
    expect(cards[0].rawName).toBe("Repel Calamity");
  });
  it("handles empty parens in title", () => {
    const cards = mapProduct(megaProduct(
      "Godless Shrine () #0280 L R [EOE]",
      "",
      ["Rare", "Non-Foil"],
    ), megaConfig);
    expect(cards).toHaveLength(1);
    expect(cards[0].rawName).toBe("Godless Shrine");
    expect(cards[0].collectorNumber).toBe("280");
    expect(cards[0].setCode).toBe("eoe");
  });
  it("handles DFC card names", () => {
    const cards = mapProduct(megaProduct(
      "Studious First-Year // Rampant Growth (Foil) #0162 G C [SOS]",
      "SOS-C-G-0162-F",
      ["Common", "Foil"],
    ), megaConfig);
    expect(cards).toHaveLength(1);
    expect(cards[0].rawName).toBe("Studious First-Year // Rampant Growth");
    expect(cards[0].setCode).toBe("sos");
    expect(cards[0].collectorNumber).toBe("162");
    expect(cards[0].isFoil).toBe(true);
  });
  it("full art product with SKU is not skipped (hasSkuMatch overrides isSkippedVariant)", () => {
    const cards = mapProduct(megaProduct(
      "Plains (Full Art) #0267 L C [SOS]",
      "SOS-C-L-0267-N",
      ["Common", "Full Art", "Non-Foil"],
    ), megaConfig);
    expect(cards).toHaveLength(1);
    expect(cards[0].rawName).toBe("Plains");
    expect(cards[0].setCode).toBe("sos");
    expect(cards[0].collectorNumber).toBe("267");
  });
});

describe("Surge Foil source evidence", () => {
  const config: ShopifyStoreConfig = { id: "mtg_singles_aus", baseUrl: "https://www.mtgsinglesaustralia.com",
    collectionHandle: null, titleFormat: "retailer-catalogue", strictMatching: true };
  const variant = { id: 49918373036246, title: "Near Mint Foil", sku: "HOB-275-EN-FO-1", price: "180.00",
    available: true, inventory_quantity: 0, option1: "Near Mint Foil", option2: null, option3: null };
  const regular = { id: "regular_foil", cardName: "Gleaming Splendor", setCode: "hob", setName: "The Hobbit",
    collectorNumber: "239", isFoil: true, finish: "foil" as const, borderColor: "borderless" };
  const surge = { ...regular, id: "surge_foil", collectorNumber: "275", promoTypes: ["surgefoil"] };
  it("quarantines the live retailer's regular-foil title with a Surge collector SKU", () => {
    const p = { ...product("Gleaming Splendor (Borderless) [The Hobbit]"), tags: ["Foil", "Normal"], variants: [variant] };
    const [offer] = mapProduct(p, config);
    const matcher = new CardMatcher(); matcher.buildForTesting([regular, surge]);
    expect(offer).toMatchObject({ sourceTitle: `${p.title} Near Mint Foil`, collectorNumber: "275", finish: "foil" });
    expect(matcher.match(offer, true).printingId).toBeNull();
    const [corrected] = mapProduct({ ...p, variants: [{ ...variant, sku: "HOB-239-EN-FO-1" }] }, config);
    expect(matcher.match(corrected, true).printingId).toBe(regular.id);
  });
  it("preserves Surge Foil even when the card-name parser strips it", () => {
    const p = { ...product("Gleaming Splendor (Borderless Surge Foil) [The Hobbit]"), variants: [variant] };
    const [offer] = mapProduct(p, config);
    const matcher = new CardMatcher(); matcher.buildForTesting([regular, surge]);
    expect(offer.rawName).toBe("Gleaming Splendor");
    expect(matcher.match(offer, true).printingId).toBe(surge.id);
  });
  it("does not collapse a location store's regular and Surge foil offers", () => {
    const offers = mapProduct({ ...product("Gleaming Splendor [The Hobbit]"), variants: [
      { ...variant, title: "Bendigo Foil", sku: "HOB-239-EN-FO-1" },
      { ...variant, id: 2, title: "Bendigo Surge Foil" },
    ] }, { ...config, titleFormat: undefined, locationVariants: true });
    const matcher = new CardMatcher(); matcher.buildForTesting([regular, surge]);
    expect(offers.map((offer) => matcher.match(offer).printingId)).toEqual([regular.id, surge.id]);
    const conflicting = mapProduct({ ...product("Gleaming Splendor [The Hobbit]"), variants: [
      { ...variant, title: "Bendigo Foil" }, { ...variant, id: 2, title: "Bendigo Surge Foil" },
    ] }, { ...config, titleFormat: undefined, locationVariants: true });
    expect(conflicting).toHaveLength(2);
    expect(conflicting.map((offer) => matcher.match(offer).printingId)).toEqual([null, surge.id]);
  });
});

describe("per-variant finish isolation for all Shopify stores", () => {
  it("keeps Tabernacle Rith's $3.50 nonfoil separate from its unavailable $206 foil, regardless of tag order", async () => {
    const { default: fixture } = await import("./fixtures/tabernacle-rith.json");
    const config: ShopifyStoreConfig = { id: "tabernacle_games", baseUrl: "https://tcg.tabernaclegames.com.au", collectionHandle: "mtg-singles-instock" };
    for (const tags of [fixture.tags, [...fixture.tags].reverse()]) {
      const offers = mapProduct({ ...fixture, tags }, config);
      expect(offers.map((c) => [c.price, c.finish, c.inStock])).toEqual([["3.50", "nonfoil", true], ["206.00", "foil", false]]);
      const matcher = new CardMatcher();
      matcher.buildForTesting([false,true].map((isFoil) => ({ id: isFoil ? "rith_foil" : "rith", cardName: "Rith, the Awakener", setCode: "inv", setName: "Invasion", collectorNumber: "267", isFoil })));
      expect(offers.map((c) => matcher.match(c).printingId)).toEqual(["rith", "rith_foil"]);
    }
  });
  it("uses each variant's SKU instead of copying the first variant's nonfoil status", () => {
    const config: ShopifyStoreConfig = { id: "s", baseUrl: "https://s.example", collectionHandle: null };
    const base = { id: 1, title: "Near Mint", sku: "M11-149-EN-NF-1", price: "1.00", available: true, inventory_quantity: 0, option1: "Near Mint", option2: null, option3: null };
    const p = { ...product("Lightning Bolt [Magic 2011]"), tags: ["Foil"], variants: [base, { ...base, id: 2, title: "Near Mint Foil", option1: "Near Mint Foil", sku: "M11-149-EN-FO-1" }] };
    expect(mapProduct(p, config).map((c) => c.finish)).toEqual(["nonfoil", "foil"]);
    const conflict = mapProduct({ ...p, variants: [{ ...base, title: "Near Mint Foil", option1: "Near Mint Foil" }] }, config)[0];
    expect(conflict.unmatchedReason).toContain("contradicts");
  });
});

it("does not treat generic Normal catalogue tags as a nonfoil finish declaration", () => {
  const config: ShopifyStoreConfig = {id:"s",baseUrl:"https://s.example",collectionHandle:null};
  const variant = { id:1,title:"Default Title",sku:null,price:"5.00",available:true,inventory_quantity:0,option1:null,option2:null,option3:null };
  const offers=mapProduct({...product("Lightning Bolt [Magic 2011]"),tags:["Foil","Normal"],variants:[variant]},config);
  expect(offers[0].finish).toBe("foil");
});
describe("finish and purchase link regressions", () => {
  const config: ShopifyStoreConfig = { id: "s", baseUrl: "https://s.example", collectionHandle: null };
  const variant = { id: 1, title: "Near Mint", sku: null, price: "5.00", available: true,
    inventory_quantity: 0, option1: "Near Mint", option2: null, option3: null };
  it("keeps an etched variant when the title only says foil", () => {
    const [offer] = mapProduct({ ...product("Lightning Bolt [Magic 2011] Foil"),
      variants: [{ ...variant, title: "Near Mint Etched Foil", option1: "Near Mint Etched Foil" }] }, config);
    expect(offer.finish).toBe("etched");
    expect(offer.unmatchedReason).toBeUndefined();
  });
  it("keeps the more specific etched title when a variant uses the generic foil label", () => {
    const [offer] = mapProduct({ ...product("Lightning Bolt [Magic 2011] Etched Foil"),
      variants: [{ ...variant, title: "Near Mint Foil", option1: "Near Mint Foil" }] }, config);
    expect(offer.finish).toBe("etched");
    expect(offer.unmatchedReason).toBeUndefined();
  });
  it("links non-strict stores to the exact variant instead of the product default", () => {
    const offers = mapProduct({ ...product("Lightning Bolt [Magic 2011]"), variants: [variant,
      { ...variant, id: 2, title: "Near Mint Foil", option1: "Near Mint Foil" }] }, config);
    expect(offers.map((o) => new URL(o.sourceUrl).searchParams.get("variant"))).toEqual(["1", "2"]);
  });
  it("updates the purchase URL when a different location supplies the chosen price", () => {
    const [offer] = mapProduct({ ...product("Lightning Bolt [Magic 2011]"), variants: [variant,
      { ...variant, id: 2, price: "2.00" }] }, { ...config, locationVariants: true });
    expect(offer.sourceVariantId).toBe("2");
    expect(new URL(offer.sourceUrl).searchParams.get("variant")).toBe("2");
  });
});
it("preserves an explicit etched inventory SKU instead of downgrading it to traditional foil", () => {
  const config: ShopifyStoreConfig = { id: "s", baseUrl: "https://s.example", collectionHandle: null };
  const variant = { id: 1, title: "Near Mint", sku: "undefined-ETCHED-0", price: "5.00", available: true,
    inventory_quantity: 0, option1: "Near Mint", option2: null, option3: null };
  for (const locationVariants of [undefined, true] as const) {
    const [offer] = mapProduct({ ...product("Lightning Bolt [Magic 2011]"), variants: [variant] }, { ...config, locationVariants });
    expect(offer.finish).toBe("etched");
  }
});
it("withholds a location SKU that contradicts the product's explicit etched finish", () => {
  const variant = { id: 1, title: "Bendigo", sku: "M11-149-EN-NF-1", price: "5.00", available: true,
    inventory_quantity: 0, option1: "Bendigo", option2: null, option3: null };
  const [offer] = mapProduct({ ...product("Lightning Bolt [Magic 2011] Etched Foil"), variants: [variant] },
    { id: "s", baseUrl: "https://s.example", collectionHandle: null, locationVariants: true });
  expect(offer.unmatchedReason).toContain("contradicts");
});
describe("Play Mantis exact printing SKUs", () => {
  it("keeps the reported DMR #122 offers off Legions #94", async () => {
    const { default: fixture } = await import("./fixtures/playmantis-gempalm.json");
    const { STORE_REGISTRY } = await import("./stores.config.js");
    const store = STORE_REGISTRY.find((s) => s.id === "playmantis")!;
    const config = { id: store.id, baseUrl: store.baseUrl, ...store.shopify! };
    const matcher = new CardMatcher();
    matcher.buildForTesting(["lgn", "dmr"].flatMap((setCode) => [false, true].map((isFoil) => ({
      id: `${setCode}${isFoil ? "_foil" : ""}`, cardName: "Gempalm Incinerator", setCode,
      setName: setCode === "dmr" ? "Dominaria Remastered" : "Legions",
      collectorNumber: setCode === "dmr" ? "122" : "94", isFoil,
    }))));
    const offers = mapProduct(fixture, config);
    expect(offers.map((o) => [o.setCode,o.collectorNumber,o.finish])).toEqual([["dmr","122","nonfoil"],["dmr","122","foil"]]);
    expect(offers.map((o) => matcher.match(o, config.strictMatching).printingId)).toEqual(["dmr", "dmr_foil"]);
    expect(new URL(offers[1].sourceUrl).searchParams.get("variant")).toBe("44411726430252");
    const unknown = mapProduct({ ...fixture, variants: [{...fixture.variants[1],sku:"stock-122"}] }, config)[0];
    expect(unknown.unmatchedReason).toBe("Unverified printing SKU");
    expect(matcher.match(unknown,config.strictMatching).printingId).toBeNull();
    const missing = new CardMatcher();
    missing.buildForTesting([{ id:"legions_foil",cardName:"Gempalm Incinerator",setCode:"lgn",setName:"Legions",collectorNumber:"94",isFoil:true }]);
    expect(missing.match(offers[1],config.strictMatching).printingId).toBeNull();
  });
});
it("opts into short finish-prefixed SKUs without confusing FIN or another store's IDs", () => {
  expect(parseSkuData("FIN-0093", "finish-prefixed-set-collector")).toEqual({setCode:"fin",collectorNumber:"93",isFoil:false});
  expect(parseSkuData("FFIN-0093", "finish-prefixed-set-collector")).toEqual({setCode:"fin",collectorNumber:"93",isFoil:true});
  expect(parseSkuData("FDMR-122").setCode).toBeNull();
});

describe("directory audit stores — 2026-12-14", () => {
  const storeConfig = (id: string): ShopifyStoreConfig => {
    const store = STORE_REGISTRY.find((s) => s.id === id)!;
    return { id, baseUrl: store.baseUrl, ...store.shopify! };
  };
  const variant = (title: string, sku: string | null, option1: string, id = 1) => ({
    id, title, price: "1.00", sku, available: true, inventory_quantity: 1,
    compareAtPrice: null, option1, option2: null, option3: null,
  });

  it("reads DeckADice's parenthesised collector and bracketed set from title and SKU", () => {
    const nonfoil = mapProduct({
      ...product("Lotus Cobra (0174) [Iconic Masters]", "MTG Single"),
      options: [{ name: "Title", values: ["Near Mint"] }],
      variants: [variant("Near Mint", "IMA-174-EN-NF-1", "Near Mint")],
    }, storeConfig("deckadice"));
    expect(nonfoil).toHaveLength(1);
    expect(nonfoil[0]).toMatchObject({ rawName: "Lotus Cobra", setCode: "ima", collectorNumber: "174", finish: "nonfoil" });

    const foil = mapProduct({
      ...product("Steam Vents (0267) [Lorwyn Eclipsed]", "MTG Single"),
      options: [{ name: "Title", values: ["Near Mint Foil"] }],
      variants: [variant("Near Mint Foil", "ECL-267-EN-FO-1", "Near Mint Foil")],
    }, storeConfig("deckadice"));
    expect(foil[0]).toMatchObject({ rawName: "Steam Vents", setCode: "ecl", collectorNumber: "267", finish: "foil" });
  });

  it("reads Reefside's set and collector from the parenthetical and finish from the tag", () => {
    const config = storeConfig("reefside_games");
    const nonfoil = mapProduct({
      ...product("Kona, Rescue Beastie (0187) (DSK-187) - Duskmourn: House of Horror", "MTG Single"),
      tags: ["Printing_Non-Foil"],
      options: [{ name: "Condition", values: ["Near Mint"] }],
      variants: [variant("Near Mint", "MTG-DSK-187-ZBOLD0O59V-1", "Near Mint")],
    }, config);
    expect(nonfoil[0]).toMatchObject({ rawName: "Kona, Rescue Beastie", setCode: "dsk", collectorNumber: "187", finish: "nonfoil" });

    const foil = mapProduct({
      ...product("Kona, Rescue Beastie (0187) (DSK-187) - Duskmourn: House of Horror Foil", "MTG Single"),
      tags: ["Printing_Foil"],
      options: [{ name: "Condition", values: ["Near Mint"] }],
      variants: [variant("Near Mint", "MTG-DSK-187-F-ZBOLD0O59V-1", "Near Mint")],
    }, config);
    expect(foil[0]).toMatchObject({ rawName: "Kona, Rescue Beastie", setCode: "dsk", collectorNumber: "187", finish: "foil" });
  });

  it("reads Scenic Isle's set name from the title and printing from the SKU", () => {
    const config = storeConfig("scenic_isle_gaming");
    const nonfoil = mapProduct({
      ...product("Bloodline Bidding [Lorwyn Eclipsed]", "MTG Single"),
      options: [{ name: "Title", values: ["Near Mint"] }],
      variants: [variant("Near Mint", "ECL-91-EN-NF-2", "Near Mint")],
    }, config);
    expect(nonfoil[0]).toMatchObject({ rawName: "Bloodline Bidding", setName: "Lorwyn Eclipsed", setCode: "ecl", collectorNumber: "91", finish: "nonfoil" });

    const foil = mapProduct({
      ...product("Bloodline Bidding [Lorwyn Eclipsed]", "MTG Single"),
      options: [{ name: "Title", values: ["Near Mint Foil"] }],
      variants: [variant("Near Mint Foil", "ECL-91-EN-FO-2", "Near Mint Foil")],
    }, config);
    expect(foil[0]).toMatchObject({ setCode: "ecl", collectorNumber: "91", finish: "foil" });
  });

  it("reads Steel City's bare collector before the set parenthetical and the foil suffix", () => {
    const config = storeConfig("steel_city_games");
    const nonfoil = mapProduct({
      ...product("Way of the Pyromancer 254 (Reality Fracture)", "Magic: The Gathering TCG"),
      options: [{ name: "Condition", values: ["NM"] }],
      variants: [variant("NM", "inventory-hash", "NM")],
    }, config);
    expect(nonfoil[0]).toMatchObject({ rawName: "Way of the Pyromancer", setName: "Reality Fracture", collectorNumber: "254", finish: "nonfoil" });

    const foil = mapProduct({
      ...product("Way of the Pyromancer 254 (Reality Fracture)  - Foil", "Magic: The Gathering TCG"),
      options: [{ name: "Condition", values: ["NM"] }],
      variants: [variant("NM", "inventory-hash", "NM")],
    }, config);
    expect(foil[0]).toMatchObject({ rawName: "Way of the Pyromancer", setName: "Reality Fracture", collectorNumber: "254", finish: "foil" });
  });
});

describe("public deals regressions — 2026-12-10", () => {
  it("keeps Fabled Games' unavailable $53.30 foil off its $1.00 nonfoil", async () => {
    const { default: fixture } = await import("./fixtures/fabled-aether-spellbomb.json");
    const { STORE_REGISTRY } = await import("./stores.config.js");
    const store = STORE_REGISTRY.find((s) => s.id === "fabled_games")!;
    const offers = mapProduct(fixture, { id: store.id, baseUrl: store.baseUrl, ...store.shopify! });
    expect(offers.map((o) => [o.price, o.finish, o.inStock])).toEqual([
      ["1.00", "nonfoil", true],
      ["53.30", "foil", false],
    ]);
    const matcher = new CardMatcher();
    matcher.buildForTesting([false, true].map((isFoil) => ({ id: isFoil ? "mrd_foil" : "mrd", cardName: "Aether Spellbomb",
      setCode: "mrd", setName: "Mirrodin", collectorNumber: "141", isFoil })));
    expect(offers.map((o) => matcher.match(o).printingId)).toEqual(["mrd", "mrd_foil"]);
  });

  it("reads The Card Hub's parenthesised collector and set instead of an older printing", async () => {
    const { default: fixture } = await import("./fixtures/cardhub-loyal-retainers.json");
    const { STORE_REGISTRY } = await import("./stores.config.js");
    const store = STORE_REGISTRY.find((s) => s.id === "the_card_hub_australia")!;
    const [offer] = mapProduct(fixture, { id: store.id, baseUrl: store.baseUrl, ...store.shopify! });
    expect(offer).toMatchObject({ collectorNumber: "136", setName: "Commander: Marvel Super Heroes", finish: "nonfoil" });
    const matcher = new CardMatcher();
    matcher.buildForTesting([
      { id: "ptk", cardName: "Loyal Retainers", setCode: "ptk", setName: "Portal Three Kingdoms", collectorNumber: "12", isFoil: false },
      { id: "msc", cardName: "Loyal Retainers", setCode: "msc", setName: "Marvel Super Heroes Commander", collectorNumber: "136", isFoil: false },
    ]);
    expect(matcher.match(offer).printingId).toBe("msc");
  });
});

describe("The Games District finish-only variants", () => {
  const config: ShopifyStoreConfig = {
    id: "the_games_district",
    baseUrl: "https://thegamesdistrict.com",
    collectionHandle: "mtg-singles",
  };
  function tgdProduct(variants: Array<[title: string, sku: string]>) {
    return {
      id: 1,
      title: "Hide on the Ceiling (Marvel's Spider-Man)(SPM-32)(R)",
      handle: "hide-on-the-ceiling",
      product_type: "MTG Single",
      tags: ["MTG", "Rarity: Rare", "Set: SPM"],
      options: [{ name: "Title", values: variants.map(([title]) => title) }],
      variants: variants.map(([title, sku], i) => ({
        id: i, title, price: "1.20", sku, available: true,
        option1: title, option2: null, option3: null,
      })),
    };
  }

  it("reads a lone finish as the finish and lists it as NM", () => {
    const cards = mapProduct(tgdProduct([
      ["Non-Foil", "SPM-32-EN-NF-1"],
      ["Foil", "SPM-32-EN-FO-1"],
      ["Surge Foil", "SPM-32-EN-FO-1"],
    ]), config);
    expect(cards.map((c) => [c.setCode, c.collectorNumber, c.condition, c.finish])).toEqual([
      ["spm", "32", "NM", "nonfoil"],
      ["spm", "32", "NM", "foil"],
      ["spm", "32", "NM", "foil"],
    ]);
  });

  it("still drops a played variant whose title carries a foil suffix", () => {
    expect(mapProduct(tgdProduct([["Lightly Played Foil", "SPM-32-EN-FO-2"]]), config)).toEqual([]);
  });

  it("carries each variant's id for cart links, and none when the id didn't parse", () => {
    const product = tgdProduct([["Non-Foil", "SPM-32-EN-NF-1"], ["Foil", "SPM-32-EN-FO-1"]]);
    product.variants[1].id = 44123456789012;
    expect(mapProduct(product, config).map((c) => c.variantId)).toEqual([null, 44123456789012]);
  });

  it("location variants: pairs the chosen cheapest in-stock branch's variant with its price", () => {
    const branch = (id: number, price: string, available: boolean) => ({
      id, title: `Branch ${id}`, price, sku: null, available,
      option1: `Branch ${id}`, option2: null, option3: null,
    });
    const product = { ...tgdProduct([]), variants: [branch(11, "2.00", false), branch(12, "1.80", true), branch(13, "1.50", true)] };
    const cards = mapProduct(product, { ...config, locationVariants: true });
    expect(cards.map((c) => [c.finish, c.price, c.inStock, c.variantId])).toEqual([["nonfoil", "1.50", true, 13]]);
  });
});
