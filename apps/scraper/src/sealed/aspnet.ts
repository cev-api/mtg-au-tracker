import * as cheerio from "cheerio";
import type { ScrapedCard } from "@mtg-au/shared";
import { BaseScraper } from "../stores/base-scraper.js";
import { classifySealedExclusion } from "./classification.js";
import type { WooSealedOffer } from "./woocommerce.js";

type AspOffer = WooSealedOffer & { inventoryQuantity: number | null };
type Page = { products: AspOffer[]; next: string | null };

/** Parse e-retailer WebForms' rendered product grid and explicit next link. */
export function parseAspNetSealedPage(html: string, pageUrl: string): Page {
  const $ = cheerio.load(html), grid = $("ul#ulProductListContainer");
  if (grid.length !== 1 || !$('[id*="StyleListResultBarTop"]').length) throw new Error("Missing ASP.NET catalogue grid or pagination");
  const current = new URL(pageUrl);
  const nextLinks = [...new Set($("a").toArray().filter((el) => /^Next\s*>$/i.test($(el).text().trim()))
    .map((el) => $(el).attr("href")).filter((href): href is string => Boolean(href)).map((href) => new URL(href, pageUrl).href))];
  if (nextLinks.length > 1) throw new Error("Conflicting ASP.NET next links");
  const next = nextLinks[0] ?? null;
  const currentPage = Number(current.searchParams.get("page") ?? "1");
  const advertised = $("a.page-link[href]").toArray().map((el) => Number(new URL($(el).attr("href")!, pageUrl).searchParams.get("page")))
    .filter((page) => Number.isSafeInteger(page) && page > 0);
  if (!next && advertised.some((page) => page > currentPage)) throw new Error("Missing ASP.NET next page");
  if (next) {
    const parsed = new URL(next), page = Number(parsed.searchParams.get("page"));
    if (parsed.origin !== current.origin || parsed.pathname !== current.pathname || !Number.isSafeInteger(page) || page !== currentPage + 1)
      throw new Error("Invalid ASP.NET next page");
  }
  const products = grid.find(".stylesummarybox").toArray().map((element): AspOffer => {
    const row = $(element), link = row.find(".spn_ISD a").first(), title = link.text().trim(), href = link.attr("href");
    const priceText = row.find(".spn_CP").first().text().trim();
    const price = /^\$\s*([\d,]+(?:\.\d{1,2})?)$/.exec(priceText)?.[1]?.replace(/,/g, "");
    const qtyText = row.find(".spn_SH").first().text().trim(), qty = /^Qty in stock:\s*(\d+)$/i.exec(qtyText)?.[1];
    if (!title || !href || !price || Number(price) <= 0 || qty === undefined) throw new Error("Incomplete ASP.NET product price or stock");
    const url = new URL(href, pageUrl), id = /^\/estore\/style\/([^/]+)\.aspx$/i.exec(url.pathname)?.[1];
    if (url.protocol !== "https:" || url.origin !== current.origin || !id) throw new Error("Invalid ASP.NET product identity");
    url.hash = ""; url.search = "";
    const img = row.find(".stylesummaryimageholder img").first().attr("src"), image = img ? new URL(img, pageUrl) : null;
    const pickupOnly = /\b(?:in[ -]?store|local)\s+(?:pickup\s+)?only\b/i.test(title);
    return { sourceKey: id, sku: id, title, variantTitle: null, url: url.href, imageUrl: image?.origin === current.origin ? image.href : null,
      priceAud: Number(price).toFixed(2), originalPriceAud: null, inStock: pickupOnly ? null : Number(qty) > 0,
      // The displayed quantity may combine physical branches; it is not proven
      // to be the amount available for online delivery.
      inventoryQuantity: null, preorder: /\bpre[ -]?order\b/i.test(title) ? true : null };
  });
  // A temporarily empty or malformed grid is not proof the source has no stock.
  if (!products.length) throw new Error("Empty ASP.NET product grid");
  return { products, next };
}

export class AspNetSealedScraper extends BaseScraper {
  protected override readonly browserFallback = false;
  protected override readonly rateLimitMs = 1000;
  async *scrapeAll(): AsyncGenerator<ScrapedCard> { throw new Error("Use sealed products contract"); }
  async *offers(categoryUrl: string): AsyncGenerator<AspOffer> {
    let page: string | null = categoryUrl; const pages = new Set<string>(), products = new Set<string>();
    for (let i = 0; i < 100 && page; i++) {
      if (pages.has(page)) throw new Error("Repeated ASP.NET category page");
      pages.add(page); const data = parseAspNetSealedPage(await this.fetchHtmlDirect(page), page);
      for (const product of data.products) {
        if (products.has(product.sourceKey)) throw new Error("Repeated ASP.NET category product");
        products.add(product.sourceKey);
        if (classifySealedExclusion(product.title, "")) continue;
        if (!/\bmagic\s+(?:the\s+)?gathering\b/i.test(product.title) || /\b(?:pok[eé]mon|one piece|yu[ -]?gi[ -]?oh|lorcana)\b/i.test(product.title)) continue;
        yield product;
      }
      page = data.next;
    }
    if (page) throw new Error("ASP.NET category exceeded pagination limit");
  }
}
