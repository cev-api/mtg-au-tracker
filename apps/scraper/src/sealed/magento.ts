import * as cheerio from "cheerio";
import type { ScrapedCard } from "@mtg-au/shared";
import { BaseScraper } from "../stores/base-scraper.js";

export interface MagentoSealedOffer {
  sourceKey: string;
  title: string;
  url: string;
  imageUrl: string | null;
  priceAud: string;
  originalPriceAud: string | null;
  inStock: boolean | null;
  preorder: boolean | null;
}

/** Parse only complete, priced tiles; unknown availability remains unknown. */
export function parseMagentoSealedPage(html: string): { offers: MagentoSealedOffer[]; hasNext: boolean; tiles: number } {
  const $ = cheerio.load(html);
  const tiles = $("li.product-item").toArray();
  const offers: MagentoSealedOffer[] = [];
  for (const el of tiles) {
    const tile = $(el);
    const link = tile.find("a.product-item-link").first();
    const title = link.text().trim();
    const url = link.attr("href");
    const id = tile.find("[data-product-id]").first().attr("data-product-id");
    const price = tile.find('[data-price-type="finalPrice"]').first().attr("data-price-amount");
    if (!title || !url || !id || !price || !Number.isFinite(Number(price)) || Number(price) <= 0) {
      throw new Error("Incomplete Magento sealed product tile");
    }
    const old = tile.find('[data-price-type="oldPrice"]').first().attr("data-price-amount");
    const inStock = tile.find(".sold-out-label, .stock.unavailable").length ? false : tile.find('form[data-role="tocart-form"]').length ? true : null;
    offers.push({ sourceKey: id, title, url, imageUrl: tile.find("img").first().attr("data-src") ?? null,
      priceAud: price, originalPriceAud: old && Number.isFinite(Number(old)) ? old : null,
      inStock, preorder: /\bpre[ -]?order\b/i.test(title) ? true : null });
  }
  return { offers, hasNext: $("a.action.next, .pages-item-next a").length > 0, tiles: tiles.length };
}

export class MagentoSealedScraper extends BaseScraper {
  async *scrapeAll(): AsyncGenerator<ScrapedCard> { throw new Error("Use sealed products contract"); }
  async *offers(baseUrl: string, categoryPath: string): AsyncGenerator<MagentoSealedOffer> {
    const ids = new Set<string>();
    for (let page = 1; page <= 100; page++) {
      const url = `${baseUrl}/${categoryPath}?product_filter=143&p=${page}`;
      const result = parseMagentoSealedPage(await this.fetchHtmlDirect(url));
      if (!result.tiles) throw new Error(`Magento sealed page ${page} was empty or unavailable`);
      for (const offer of result.offers) {
        if (ids.has(offer.sourceKey)) throw new Error(`Repeated Magento sealed product: ${offer.sourceKey}`);
        ids.add(offer.sourceKey);
        yield offer;
      }
      if (!result.hasNext) return;
    }
    throw new Error("Magento sealed catalogue exceeded page limit");
  }
}
