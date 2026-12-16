import { describe, expect, it, vi } from "vitest";
import { parseWooTitle, priceFromMinorUnits, readVariationsFromHtml, toOffers, WooCommerceScraper } from "./woocommerce.js";

it("does not fetch internal variation permalinks supplied by the store API", async () => {
  const scraper = new WooCommerceScraper({ id: "test", baseUrl: "https://manareserve.com.au", categoryId: 1 });
  const products = vi.spyOn(scraper as any, "fetchProductPage").mockResolvedValue([
    product({ permalink: "http://127.0.0.1:4180/", variations: [{ id: 1 }, { id: 2 }] }),
  ]);
  const network = vi.fn(async () => new Response("<html></html>"));
  vi.stubGlobal("fetch", network);
  try {
    for await (const _ of scraper.scrapeAll()) { /* consume */ }
    expect(network).not.toHaveBeenCalled();
    expect(scraper.crawlComplete).toBe(false);
  } finally { products.mockRestore(); vi.unstubAllGlobals(); await scraper.close(); }
});

const BASE = "https://manareserve.com.au/product/x/";

function product(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "Live Long and Prosper [Star Trek] (#244)",
    permalink: BASE,
    sku: "MTG-TRK-244",
    is_in_stock: true,
    attributes: [],
    variations: [{ id: 11, attributes: [{ name: "Condition", value: "near-mint" }, { name: "Finish", value: "non-foil" }] }],
    prices: { price: "95", currency_code: "AUD", currency_minor_unit: 2 },
    ...overrides,
  } as Parameters<typeof toOffers>[0];
}

describe("WooCommerce title parsing", () => {
  it("reads the card, set, collector and treatment", () => {
    expect(parseWooTitle("Live Long and Prosper [Star Trek] (#244)")).toEqual({
      cardName: "Live Long and Prosper", setName: "Star Trek", collectorNumber: "244", treatment: null,
    });
    expect(parseWooTitle("Mountain [Star Trek] (#310) &#8211; Full Art")).toEqual({
      cardName: "Mountain", setName: "Star Trek", collectorNumber: "310", treatment: "fullart",
    });
  });

  it("decodes the entities WooCommerce leaves in names", () => {
    // "&#8211;" is an en dash in the feed, not a typo, and must not reach the matcher.
    expect(parseWooTitle("Aang's Journey [Avatar] (#12) &#8211; Borderless").cardName).toBe("Aang's Journey");
    expect(parseWooTitle("Tom &amp; Jerry [Set] (#1)").cardName).toBe("Tom & Jerry");
  });

  it("unpads collector numbers and keeps letter suffixes", () => {
    expect(parseWooTitle("Card [Set] (#007)").collectorNumber).toBe("7");
    expect(parseWooTitle("Card [Set] (#12a)").collectorNumber).toBe("12a");
  });

  it("reads set code and collector from a trailing parenthesised code", () => {
    expect(parseWooTitle("Summon: Bahamut (FIN 1)")).toMatchObject({ cardName: "Summon: Bahamut", collectorNumber: "1", setName: null });
    expect(parseWooTitle("Aerith Gainsborough (FIN 098)")).toMatchObject({ cardName: "Aerith Gainsborough", collectorNumber: "98" });
  });

  it("returns no collector when the title has none", () => {
    expect(parseWooTitle("Some Sealed Bundle").collectorNumber).toBeNull();
  });
});

describe("WooCommerce prices", () => {
  it("scales by the currency's minor unit rather than assuming cents", () => {
    expect(priceFromMinorUnits("95", 2)).toBe("0.95");
    expect(priceFromMinorUnits("14000", 2)).toBe("140.00");
    expect(priceFromMinorUnits("95", 0)).toBe("95.00");
    expect(priceFromMinorUnits("0", 2)).toBeNull();
    expect(priceFromMinorUnits("abc", 2)).toBeNull();
  });
});

describe("WooCommerce offers", () => {
  it("uses the product price and the single variation's condition and finish", () => {
    const [offer] = toOffers(product(), null, BASE);
    expect(offer).toMatchObject({
      rawName: "Live Long and Prosper",
      setCode: "trk",
      collectorNumber: "244",
      finish: "nonfoil",
      isFoil: false,
      condition: "NM",
      price: "0.95",
      priceType: "sell",
      inStock: true,
      sourceUrl: BASE,
    });
  });

  it("prices each variation separately when the page supplied them", () => {
    const offers = toOffers(product(), [
      { display_price: 0.95, is_in_stock: true, attributes: { attribute_pa_condition: "near-mint", attribute_pa_finish: "non-foil" } },
      { display_price: 3.5, is_in_stock: true, attributes: { attribute_pa_condition: "near-mint", attribute_pa_finish: "foil" } },
    ], BASE);
    expect(offers).toHaveLength(2);
    expect(offers[0]).toMatchObject({ price: "0.95", finish: "nonfoil" });
    expect(offers[1]).toMatchObject({ price: "3.50", finish: "foil", isFoil: true });
  });

  it("skips an out-of-stock variation but keeps the in-stock one", () => {
    const offers = toOffers(product(), [
      { display_price: 0.95, is_in_stock: false, attributes: { attribute_pa_finish: "non-foil" } },
      { display_price: 3.5, is_in_stock: true, attributes: { attribute_pa_finish: "foil" } },
    ], BASE);
    expect(offers.map((o) => o.price)).toEqual(["3.50"]);
  });

  it("rejects out-of-stock products, other currencies and titles with no collector", () => {
    expect(toOffers(product({ is_in_stock: false }), null, BASE)).toEqual([]);
    expect(toOffers(product({ prices: { price: "95", currency_code: "USD", currency_minor_unit: 2 } }), null, BASE)).toEqual([]);
    expect(toOffers(product({ name: "Mystery Bundle", sku: "" }), null, BASE)).toEqual([]);
  });

  it("maps every condition a store may use", () => {
    for (const [label, expected] of [["near-mint", "NM"], ["lightly-played", "LP"], ["moderately-played", "MP"], ["heavily-played", "HP"], ["damaged", "DMG"]] as const) {
      const [offer] = toOffers(product(), [
        { display_price: 1, is_in_stock: true, attributes: { attribute_pa_condition: label, attribute_pa_finish: "non-foil" } },
      ], BASE);
      expect(offer.condition).toBe(expected);
    }
  });

  it("treats a non-foil label as non-foil even though it contains 'foil'", () => {
    const [offer] = toOffers(product(), [
      { display_price: 1, is_in_stock: true, attributes: { attribute_pa_finish: "non-foil" } },
    ], BASE);
    expect(offer.finish).toBe("nonfoil");
    expect(offer.isFoil).toBe(false);
  });
});

describe("WooCommerce variation page parsing", () => {
  it("reads the embedded variation JSON", () => {
    const json = JSON.stringify([{ display_price: 3.5, is_in_stock: true, attributes: { attribute_pa_finish: "foil" } }]);
    const html = `<form class="variations_form" data-product-variations='${json.replace(/'/g, "&#39;")}'></form>`;
    expect(readVariationsFromHtml(html)).toHaveLength(1);
  });

  it("returns nothing rather than throwing when the page has no variation data", () => {
    // A failed parse must leave the product unpublished, not fail the run.
    expect(readVariationsFromHtml("<html></html>")).toEqual([]);
    expect(readVariationsFromHtml(`<form class="variations_form" data-product-variations="not json"></form>`)).toEqual([]);
  });
});


it("retains unseen inventory when a WooCommerce variation page fails", async () => {  const scraper = new WooCommerceScraper({ id: "test", baseUrl: "https://x.test", categoryId: 1 });
  const fetchProducts = vi.spyOn(scraper as any, "fetchProductPage").mockResolvedValue([
    product({ variations: [{ id: 1 }, { id: 2 }] }),
  ]);
  const fetchHtml = vi.spyOn(scraper as any, "fetchStoreHtml").mockRejectedValue(new Error("HTTP 502"));
  try {
    for await (const _ of scraper.scrapeAll()) { /* consume */ }
    expect(scraper.crawlComplete).toBe(false);
  } finally {
    fetchProducts.mockRestore();
    fetchHtml.mockRestore();
    await scraper.close();
  }
});

describe("XOTIK-style single-variation products", () => {
  const xotik = (overrides: Record<string, unknown> = {}) => ({
    id: 10925, name: "Summon: Bahamut (FIN 1)", permalink: "https://xotiktcg.com/product/summon-bahamut-fin-1/",
    sku: "MTG-FIN-1", is_in_stock: true, attributes: [],
    variations: [{ id: 11, attributes: [{ name: "Condition", value: "Near Mint" }, { name: "Finish", value: "Normal" }, { name: "Language", value: "English" }] }],
    prices: { price: "2061", currency_code: "AUD", currency_minor_unit: 2 }, ...overrides,
  }) as Parameters<typeof toOffers>[0];

  it("publishes the declared language, condition, finish and printing", () => {
    expect(toOffers(xotik(), null, "https://xotiktcg.com/product/summon-bahamut-fin-1/")).toMatchObject([{
      rawName: "Summon: Bahamut", setCode: "fin", collectorNumber: "1", condition: "NM", finish: "nonfoil", language: "en", price: "20.61",
    }]);
  });

  it("maps a declared non-English language and refuses an unknown one", () => {
    const japanese = { variations: [{ id: 12, attributes: [{ name: "Language", value: "Japanese" }, { name: "Condition", value: "Near Mint" }, { name: "Finish", value: "Normal" }] }] };
    expect(toOffers(xotik(japanese), null, "x")).toMatchObject([{ language: "ja" }]);
    const unknown = { variations: [{ id: 13, attributes: [{ name: "Language", value: "Klingon" }] }] };
    expect(toOffers(xotik(unknown), null, "x")).toEqual([]);
  });

  it("requires the declared language exactly, and leaves an undeclared one tolerant", () => {
    // A language the store states is evidence and must not be relaxed by the
    // matcher's language-free fallback — including when it states English.
    expect(toOffers(xotik(), null, "x")[0]).toMatchObject({ language: "en", requireExactLanguage: true });
    const noLanguage = { variations: [{ id: 14, attributes: [{ name: "Condition", value: "Near Mint" }, { name: "Finish", value: "Normal" }] }] };
    const [undeclared] = toOffers(xotik(noLanguage), null, "x");
    expect(undeclared).toMatchObject({ language: "en" });
    expect(undeclared.requireExactLanguage).toBeUndefined();
  });
});
