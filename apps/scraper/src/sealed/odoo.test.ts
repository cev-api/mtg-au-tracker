import { describe, expect, it } from "vitest";
import { OdooSealedScraper, parseOdooSealedPage } from "./odoo.js";
const base = "https://shop.example";
const product = (id: number, title: string, currency = "AUD") => `<div class="tp-product-item" data-product-template-id="${id}">
  <a itemprop="name" href="/shop/item-${id}?category=386">${title}</a><img itemprop="image" src="/web/image/${id}"/>
  <div class="product_price"><span><span class="oe_currency_value">10.95</span></span><del><span class="oe_currency_value">12.95</span></del>
  <span itemprop="priceCurrency">${currency}</span></div></div>`;
const page = (total: number, rows: string) => `<div class="oe_website_sale" data-ppg="2"><div class="tp-shop-topbar"><span>${total} items found.</span></div>${rows}</div>`;
describe("Odoo sealed categories", () => {
  it("uses visible sale and regular prices and canonical product links", () => {
    const data = parseOdooSealedPage(page(1, product(12, "Magic: The Gathering - Star Trek Play Booster Pack")), base);
    expect(data.products[0]).toMatchObject({ id: "12", priceAud: "10.95", originalPriceAud: "12.95", url: `${base}/shop/item-12`, imageUrl: `${base}/web/image/12` });
  });
  it("rejects missing currency or pagination evidence", () => {
    expect(() => parseOdooSealedPage(page(1, product(12, "Magic", "USD")), base)).toThrow();
    expect(() => parseOdooSealedPage("<html></html>", base)).toThrow();
  });
  it("keeps mixed-category products out and never assumes online stock", async () => {
    class Replay extends OdooSealedScraper {
      protected override async fetchHtmlDirect(url: string): Promise<string> {
        return url.endsWith("/page/2") ? page(3, product(3, "Magic The Gathering Draft Night"))
          : page(3, product(1, "Magic: The Gathering Play Booster Pack") + product(2, "Socks"));
      }
    }
    const scraper = new Replay();
    try {
      const offers = []; for await (const offer of scraper.offers(base, "/shop/category/magic-386")) offers.push(offer);
      expect(offers).toHaveLength(2); expect(offers.every((offer) => offer.inStock === null)).toBe(true);
    } finally { await scraper.close(); }
  });
  it("fails an incomplete or duplicated category rather than replacing prior stock", async () => {
    class Replay extends OdooSealedScraper { protected override async fetchHtmlDirect(): Promise<string> { return page(3, product(1, "Magic: The Gathering Pack")); } }
    const scraper = new Replay();
    try { await expect((async () => { for await (const _ of scraper.offers(base, "/shop/category/magic-386")) { /* consume */ } })()).rejects.toThrow("Incomplete"); }
    finally { await scraper.close(); }
  });
});
