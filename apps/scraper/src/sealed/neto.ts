import * as cheerio from "cheerio";
import type { ScrapedCard } from "@mtg-au/shared";
import { BaseScraper } from "../stores/base-scraper.js";
import { classifySealedExclusion } from "./classification.js";
import type { WooSealedOffer } from "./woocommerce.js";

type NetoOffer = WooSealedOffer & { inventoryQuantity: number | null };
type Page = { total: number; rows: NetoOffer[] };
/** Parse the rendered Neto product grid; every row counts towards pagination. */
export function parseNetoSealedPage(html: string, baseUrl: string): Page {
  const $ = cheerio.load(html);
  const totalText = $(".cat-main__product-count").first().text().trim();
  const totalMatch = /^(\d+)\s+products?\s+found$/i.exec(totalText);
  if (!totalMatch || !$("#jsProductsWrap").length) throw new Error("Missing Neto catalogue count or grid");
  const total = Number(totalMatch[1]);
  const rows = $("#jsProductsWrap .product-box").toArray().map((element): NetoOffer => {
    const row = $(element), title = row.find("meta[itemprop=name]").last().attr("content")?.trim(), sku = row.find("meta[itemprop=sku]").first().attr("content")?.trim();
    const href = row.find("a[itemprop=url]").first().attr("href"), offer = row.find("[itemprop=offers]").first();
    const currency = offer.find("meta[itemprop=priceCurrency]").attr("content"), rawPrice = offer.find("[itemprop=price]").first().attr("content");
    if (!title || !sku || !href || currency !== "AUD" || !rawPrice || !/^\d+(?:\.\d{1,2})?$/.test(rawPrice) || Number(rawPrice) <= 0)
      throw new Error("Incomplete Neto product or unverified currency");
    const url = new URL(href, baseUrl), base = new URL(baseUrl);
    if (url.protocol !== "https:" || url.origin !== base.origin) throw new Error("Unexpected Neto product URL");
    url.hash = ""; url.search = "";
    const imageRaw = row.find("img[itemprop=image]").first().attr("src"), image = imageRaw ? new URL(imageRaw, baseUrl) : null;
    const status = row.find(".product-box__status").text().replace(/\s+/g, " ").trim();
    const amount = /\b(\d+)\s+in stock\b/i.exec(status);
    const inStock = /\bbackorder\b/i.test(status) ? null : /\bout of stock\b/i.test(status) ? false : amount ? true : null;
    const rrp = /\bRRP\s*\$\s*([\d,]+(?:\.\d{1,2})?)/i.exec(row.find(".price--rrp").text())?.[1]?.replace(/,/g, "");
    return { sourceKey: sku, sku, title, variantTitle: null, url: url.href, imageUrl: image?.origin === base.origin ? image.href : null,
      priceAud: Number(rawPrice).toFixed(2), originalPriceAud: rrp ? Number(rrp).toFixed(2) : null,
      inStock, inventoryQuantity: amount && inStock ? Number(amount[1]) : null,
      preorder: /\bpre[ -]?order\b/i.test(`${title} ${status}`) ? true : null };
  });
  if (!Number.isSafeInteger(total) || total < 0) throw new Error("Invalid Neto product count");
  return { total, rows };
}

/** Sequential, count-checked crawl of a Neto MTG category. */
export class NetoSealedScraper extends BaseScraper {
  protected override readonly browserFallback = false;
  protected override readonly rateLimitMs = 1000;
  async *scrapeAll(): AsyncGenerator<ScrapedCard> { throw new Error("Use sealed products contract"); }
  async *offers(baseUrl: string, categoryPath: string): AsyncGenerator<NetoOffer> {
    if (!/^\/(?:[a-z0-9-]+\/)+$/i.test(categoryPath)) throw new Error("Invalid Neto category path");
    let total: number | null = null; const seen = new Set<string>();
    for (let page = 1; page <= 100; page++) {
      const parsed = parseNetoSealedPage(await this.fetchHtmlDirect(`${baseUrl}${categoryPath}?pgnum=${page}`), baseUrl);
      if (total === null) total = parsed.total;
      if (parsed.total !== total) throw new Error("Neto catalogue changed during pagination");
      for (const item of parsed.rows) {
        if (seen.has(item.sourceKey)) throw new Error("Duplicate Neto product during pagination");
        seen.add(item.sourceKey);
        if (classifySealedExclusion(item.title, "")) continue;
        if (/\b(?:pok[eé]mon|one piece|yu[ -]?gi[ -]?oh|lorcana)\b/i.test(item.title)) continue;
        yield item;
      }
      if (seen.size === total) return;
      if (!parsed.rows.length || seen.size > total) throw new Error("Incomplete Neto category crawl");
    }
    throw new Error("Neto category exceeded pagination limit");
  }
}
