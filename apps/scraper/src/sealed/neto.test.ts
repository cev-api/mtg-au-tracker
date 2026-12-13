import { describe, expect, it } from "vitest";
import { NetoSealedScraper, parseNetoSealedPage } from "./neto.js";
const base = "https://shop.example";
const product = (sku: string, status: string) => `<div class="product-box"><meta itemprop="name" content="Magic: The Gathering Booster Pack"><meta itemprop="sku" content="${sku}">
 <a itemprop="url" href="${base}/${sku}"><img itemprop="image" src="/image/${sku}"></a>
 <a itemprop="offers"><meta itemprop="priceCurrency" content="AUD"><span itemprop="price" content="8.95"></span><span class="price--rrp">RRP $11.00</span></a>
 <div class="product-box__status">${status}</div></div>`;
const page = (total: number, products: string) => `<span class="cat-main__product-count">${total} Products Found</span><div id="jsProductsWrap">${products}</div>`;
describe("Neto sealed category", () => {
  it("retains the price, quantity, sale price and stock semantics", () => {
    const rows = parseNetoSealedPage(page(3, product("a", "10 In Stock") + product("b", "Out of Stock") + product("c", "Out of Stock - Backorder Available")), base).rows;
    expect(rows.map((x) => [x.inStock, x.inventoryQuantity])).toEqual([[true, 10], [false, null], [null, null]]);
    expect(rows[0]).toMatchObject({ priceAud: "8.95", originalPriceAud: "11.00", sku: "a" });
  });
  it("rejects missing pagination or currency", () => {
    expect(() => parseNetoSealedPage("", base)).toThrow();
    expect(() => parseNetoSealedPage(page(1, product("a", "1 In Stock").replace("AUD", "USD")), base)).toThrow();
  });
  it("fails an incomplete catalogue instead of inferring vanished products", async () => {
    class Replay extends NetoSealedScraper { protected override async fetchHtmlDirect(): Promise<string> { return page(2, product("a", "1 In Stock")); } }
    const scraper = new Replay();
    try { await expect((async () => { for await (const _ of scraper.offers(base, "/magic/")) { /* consume */ } })()).rejects.toThrow("Duplicate"); }
    finally { await scraper.close(); }
  });
});
