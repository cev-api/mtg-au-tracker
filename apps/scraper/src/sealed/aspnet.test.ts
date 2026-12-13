import { describe, expect, it } from "vitest";
import { AspNetSealedScraper, parseAspNetSealedPage } from "./aspnet.js";
const pageUrl = "https://shop.example/estore/category/magic.aspx";
const item = (id: string, title = "Magic the Gathering Booster Pack") => `<div class="stylesummarybox"><div class="stylesummaryimageholder"><img src="/image.jpg"></div><div class="stylesummarytext_desc"><span class="spn_ISD"><a href="/estore/style/${id}.aspx">${title}</a></span><span class="spn_CP">$10.95</span><span class="spn_SH">Qty in stock: 2</span></div></div>`;
const page = (rows: string, next = "") => `<div id="StyleListResultBarTop_nav">${next}</div><ul id="ulProductListContainer">${rows}</ul>`;
describe("ASP.NET sealed catalogue", () => {
  it("extracts a stable product link, price and quantity", () => {
    expect(parseAspNetSealedPage(page(item("123")), pageUrl).products[0]).toMatchObject({ sourceKey: "123", priceAud: "10.95", inStock: true, inventoryQuantity: null, url: "https://shop.example/estore/style/123.aspx" });
    expect(parseAspNetSealedPage(page(item("124", "Magic the Gathering Box - in store only")), pageUrl).products[0].inStock).toBeNull();
  });
  it("rejects malformed prices, ambiguous pagination and missing next links", () => {
    expect(() => parseAspNetSealedPage(page(item("123").replace("$10.95", "unknown")), pageUrl)).toThrow();
    expect(() => parseAspNetSealedPage(page(item("123"), '<a class="page-link" href="?page=2">2</a>'), pageUrl)).toThrow("Missing ASP.NET next");
    expect(() => parseAspNetSealedPage(page(item("123"), '<a href="https://other.example/?page=2">Next &gt;</a>'), pageUrl)).toThrow("Invalid ASP.NET next");
  });
  it("rejects repeated products across category pages", async () => {
    class Replay extends AspNetSealedScraper {
      protected override async fetchHtmlDirect(url: string): Promise<string> {
        return page(item("123"), url.includes("page=2") ? "" : '<a href="?page=2">Next &gt;</a>');
      }
    }
    const scraper = new Replay();
    try { await expect((async () => { for await (const _ of scraper.offers(pageUrl)) { /* consume */ } })()).rejects.toThrow("Repeated ASP.NET category product"); }
    finally { await scraper.close(); }
  });
});
