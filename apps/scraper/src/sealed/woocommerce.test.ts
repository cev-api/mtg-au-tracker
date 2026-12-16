import { describe, expect, it } from "vitest";
import { parseWooSealedProduct, WooSealedScraper } from "./woocommerce.js";

const simple = { id: 10, name: "Star Trek Beam Me Up Bundle", type: "simple", permalink: "https://example.com/product/bundle/",
  sku: "ABC", is_in_stock: true, is_purchasable: true, is_on_backorder: false,
  prices: { price: "14000", regular_price: "15000", currency_code: "AUD", currency_minor_unit: 2 }, images: [{ src: "https://example.com/image.jpg" }], variations: [] };

describe("WooCommerce sealed offers", () => {
  it("maps actual AUD price, original price, stock and product identity", () => {
    expect(parseWooSealedProduct(simple, null)).toEqual([expect.objectContaining({ sourceKey: "10", priceAud: "140.00", originalPriceAud: "150.00",
      inStock: true, sku: "ABC", imageUrl: "https://example.com/image.jpg", url: simple.permalink })]);
  });
  it("never guesses variable-product prices or availability", () => {
    const p = { ...simple, type: "variable", variations: [{ id: 11 }, { id: 12 }] };
    const a = { variation_id: 11, display_price: 21, display_regular_price: 25, is_in_stock: true, attributes: { attribute_deck: "Alpha" } };
    const b = { variation_id: 12, display_price: 43, is_in_stock: true, is_on_backorder: true, attributes: { attribute_deck: "Beta" } };
    expect(parseWooSealedProduct(p, [a, b])).toMatchObject([{ sourceKey: "11", variantTitle: "Alpha", priceAud: "21.00", inStock: true },
      { sourceKey: "12", variantTitle: "Beta", priceAud: "43.00", inStock: null }]);
    expect(() => parseWooSealedProduct(p, [a])).toThrow(/Incomplete/);
    expect(() => parseWooSealedProduct(p, null)).toThrow(/individually priced/);
  });
  it("fails closed on invalid currency or price and excludes accessories", () => {
    expect(() => parseWooSealedProduct({ ...simple, prices: { ...simple.prices, currency_code: "USD" } }, null)).toThrow(/non-AUD/);
    expect(() => parseWooSealedProduct({ ...simple, prices: { ...simple.prices, price: "0" } }, null)).toThrow(/price/);
    expect(parseWooSealedProduct({ ...simple, name: "Magic The Gathering Playmat" }, null)).toEqual([]);
    expect(parseWooSealedProduct({ ...simple, name: "Example &#8211; Booster Box", is_on_backorder: true }, null)[0]).toMatchObject({ title: "Example – Booster Box", inStock: null });
  });
});

describe("WooCommerce pagination completeness", () => {
  class SampleScraper extends WooSealedScraper {
    protected override async fetchStoreJsonWithHeaders<T>(url: string): Promise<{ data: T; headers: Headers }> {
      const page = Number(new URL(url).searchParams.get("page"));
      const products = page === 1 ? [simple] : [{ ...simple, id: 11, name: "Example Booster Box" }];
      return { data: products as T, headers: new Headers({ "x-wp-total": "2", "x-wp-totalpages": "2" }) };
    }
  }
  it("continues after a short page when headers show more pages", async () => {
    const scraper = new SampleScraper();
    const offers = [];
    for await (const offer of scraper.offers("https://example.com", [10])) offers.push(offer);
    expect(offers.map((o) => o.sourceKey)).toEqual(["10", "11"]);
  });
});
