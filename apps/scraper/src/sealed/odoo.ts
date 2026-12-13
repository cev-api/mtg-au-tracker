import * as cheerio from "cheerio";
import type { ScrapedCard } from "@mtg-au/shared";
import { BaseScraper } from "../stores/base-scraper.js";
import { classifySealedExclusion } from "./classification.js";
import type { WooSealedOffer } from "./woocommerce.js";

type Product = { id: string; title: string; url: string; imageUrl: string | null; priceAud: string; originalPriceAud: string | null };
type Page = { total: number; perPage: number; products: Product[] };

/** Parse Odoo's rendered category, including items later excluded from MTG coverage. */
export function parseOdooSealedPage(html: string, baseUrl: string): Page {
  const $ = cheerio.load(html);
  const container = $(".oe_website_sale[data-ppg]").first();
  const perPage = Number(container.attr("data-ppg"));
  const totals = [...new Set($(".tp-shop-topbar span").toArray().map((el) => /^(\d+)\s+items?\s+found\.$/i.exec($(el).text().trim())?.[1]).filter(Boolean))];
  if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100 || totals.length !== 1) throw new Error("Missing Odoo category pagination evidence");
  const total = Number(totals[0]);
  const products = $(".tp-product-item[data-product-template-id]").toArray().map((element) => {
    const row = $(element), id = row.attr("data-product-template-id") ?? "", name = row.find("[itemprop=name]").first();
    const title = name.text().trim(), href = name.attr("href"), price = row.find(".product_price > span .oe_currency_value").first().text().replace(/,/g, "").trim();
    const currency = row.find("[itemprop=priceCurrency]").first().text().trim(), rawOriginal = row.find(".product_price del .oe_currency_value").first().text().replace(/,/g, "").trim();
    if (!/^\d+$/.test(id) || !title || !href || currency !== "AUD" || !/^\d+(?:\.\d{1,2})?$/.test(price) || Number(price) <= 0)
      throw new Error("Incomplete Odoo product or unverified currency");
    const url = new URL(href, baseUrl), base = new URL(baseUrl);
    if (url.protocol !== "https:" || url.origin !== base.origin || !url.pathname.startsWith("/shop/")) throw new Error("Unexpected Odoo product URL");
    url.search = ""; url.hash = "";
    const rawImage = row.find("img[itemprop=image]").first().attr("src");
    const image = rawImage ? new URL(rawImage, baseUrl) : null;
    return { id, title, url: url.href, imageUrl: image?.origin === base.origin ? image.href : null,
      priceAud: Number(price).toFixed(2), originalPriceAud: /^\d+(?:\.\d{1,2})?$/.test(rawOriginal) ? Number(rawOriginal).toFixed(2) : null };
  });
  if (products.length > perPage || !Number.isSafeInteger(total) || total < 0) throw new Error("Invalid Odoo page size or total");
  return { total, perPage, products };
}

/** Rendered category crawl; unknown online fulfilment stays unknown. */
export class OdooSealedScraper extends BaseScraper {
  protected override readonly browserFallback = false;
  async *scrapeAll(): AsyncGenerator<ScrapedCard> { throw new Error("Use sealed products contract"); }
  async *offers(baseUrl: string, categoryPath: string): AsyncGenerator<WooSealedOffer> {
    if (!/^\/shop\/category\/[a-z0-9-]+$/i.test(categoryPath)) throw new Error("Invalid Odoo category path");
    const seen = new Set<string>(); let total: number | null = null, perPage: number | null = null;
    for (let page = 1; page <= 100; page++) {
      const parsed = parseOdooSealedPage(await this.fetchHtmlDirect(`${baseUrl}${categoryPath}${page === 1 ? "" : `/page/${page}`}`), baseUrl);
      if (total === null) { total = parsed.total; perPage = parsed.perPage; }
      if (parsed.total !== total || parsed.perPage !== perPage) throw new Error("Odoo category changed during pagination");
      for (const product of parsed.products) {
        if (seen.has(product.id)) throw new Error("Duplicate Odoo product during pagination");
        seen.add(product.id);
        if (!/\bmagic\s*(?::|the)?\s*the\s+gathering\b/i.test(product.title) && !/\bmagic:\s*the gathering\b/i.test(product.title)) continue;
        if (/\b(?:pok[eé]mon|one piece|yu[ -]?gi[ -]?oh|lorcana)\b/i.test(product.title)) continue;
        if (classifySealedExclusion(product.title, "")) continue;
        yield { sourceKey: product.id, title: product.title, variantTitle: null, url: product.url, imageUrl: product.imageUrl,
          priceAud: product.priceAud, originalPriceAud: product.originalPriceAud, inStock: null,
          preorder: /\bpre[ -]?order\b/i.test(product.title) ? true : null, sku: null };
      }
      if (seen.size === total) return;
      if (!parsed.products.length || seen.size > total || parsed.products.length < perPage!) throw new Error("Incomplete Odoo category crawl");
    }
    throw new Error("Odoo category exceeded pagination limit");
  }
}
