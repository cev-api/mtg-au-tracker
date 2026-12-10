/**
 * Generic Magento (Adobe Commerce) scraper — config-driven like the Shopify,
 * CrystalCommerce and WooCommerce adapters.
 *
 * ## Why HTML rather than the REST API
 *
 * Magento's `/rest/V1/products` needs a bearer token we do not have, and NJ
 * Collectables answers it with 401. The storefront's category listing is plain
 * server-rendered HTML though, and it is unusually well structured: every product
 * title is
 *
 *     Set Name - Collector - Card Name - Rarity [- Foil]
 *
 * which is a printing identifier in prose — set, collector number, finish and
 * rarity — so listings match exactly without visiting a single product page.
 * Prices come from the `data-price-amount` attribute Magento emits for its own
 * price JS.
 *
 * ## What it refuses to do
 *
 * A title that does not split into those fields is skipped, not guessed at: the
 * second segment has to look like a collector number, or the row is not a
 * reliably identified single. That matters because Magento category pages also
 * list sealed product and accessories whose titles look similar.
 *
 * Pagination is `?p=N` with the toolbar's own next-link as the stop condition, so
 * a catalogue that shrinks mid-crawl ends cleanly rather than requesting pages
 * that never existed.
 */

import * as cheerio from "cheerio";
import { normaliseCondition, stripVariant, type ScrapedCard } from "@mtg-au/shared";
import { logger } from "../lib/logger.js";
import { BaseScraper } from "./base-scraper.js";
import type { MagentoStoreConfig } from "./stores.config.js";

const RARITIES = new Set(["common", "uncommon", "rare", "mythic", "mythic rare", "special", "bonus", "land", "basic land", "token"]);

export interface MagentoTitle {
  cardName: string;
  setName: string;
  collectorNumber: string;
  finish: "nonfoil" | "foil" | "etched";
  rarity: string | null;
}

/**
 * "Adventures in the Forgotten Realms - 1 - +2 Mace - Common - Foil" →
 *   set, collector, name, rarity, finish.
 *
 * Split from the right: card names legitimately contain " - ", so only the leading
 * set, the collector in position 1, and the trailing rarity/finish are fixed.
 */
export function parseMagentoTitle(title: string): MagentoTitle | null {
  const parts = title.split(/\s+-\s+/).map((p) => p.trim());
  if (parts.length < 4) return null;
  const [setName, collector, ...rest] = parts;
  if (!/^[0-9]{1,4}[a-z]?$/i.test(collector)) return null;

  let finish: "nonfoil" | "foil" | "etched" = "nonfoil";
  let tail = [...rest];
  const last = (tail.at(-1) ?? "").toLowerCase();
  if (/^(foil|etched|etched foil)$/.test(last)) {
    finish = last.startsWith("etched") ? "etched" : "foil";
    tail = tail.slice(0, -1);
  } else if (/^(non[ -]?foil)$/.test(last)) {
    tail = tail.slice(0, -1);
  }

  let rarity: string | null = null;
  if (tail.length > 1 && RARITIES.has((tail.at(-1) ?? "").toLowerCase())) {
    rarity = tail.at(-1)!.toLowerCase();
    tail = tail.slice(0, -1);
  }
  const cardName = stripVariant(tail.join(" - "));
  if (!cardName) return null;

  return {
    cardName,
    setName,
    collectorNumber: collector.replace(/^0+(?=\d)/, "").toLowerCase(),
    finish,
    rarity,
  };
}

/** One listing tile. Returns null for anything that is not an identified single. */
export function parseMagentoTile($: cheerio.CheerioAPI, el: Parameters<cheerio.CheerioAPI>[0]): ScrapedCard | null {
  const tile = $(el);
  const link = tile.find("a.product-item-link").first();
  const href = link.attr("href");
  const title = link.text().trim();
  if (!href || !title) return null;
  const parsed = parseMagentoTitle(title);
  if (!parsed) return null;

  const price = tile.find("[data-price-amount]").first().attr("data-price-amount");
  const amount = Number(price);
  if (!Number.isFinite(amount) || amount <= 0) return null;

  // Magento marks an unavailable tile with the class rather than a text label.
  const inStock = !/unavailable|out-of-stock/.test(tile.attr("class") ?? "");

  return {
    ...(tile.find("[data-product-id]").first().attr("data-product-id") ? { sourceProductId: tile.find("[data-product-id]").first().attr("data-product-id") } : {}),
    rawName: parsed.cardName,
    sourceTitle: title,
    setCode: null, // resolved from the set name by the matcher's set index
    setName: parsed.setName,
    collectorNumber: parsed.collectorNumber,
    language: "en",
    finish: parsed.finish,
    isFoil: parsed.finish !== "nonfoil",
    condition: normaliseCondition("near mint"),
    price: amount.toFixed(2),
    priceType: "sell",
    inStock,
    sourceUrl: href,
  };
}

// ── Scraper ───────────────────────────────────────────────────────────────────

export class MagentoScraper extends BaseScraper {
  private readonly log;

  constructor(private readonly config: MagentoStoreConfig) {
    super();
    this.log = logger.child({ component: "magento", store: config.id });
  }

  async *scrapeAll(): AsyncGenerator<ScrapedCard> {
    const started = Date.now();
    let offers = 0;
    const maxPages = this.config.maxPages ?? 600;
    const cap = Number(process.env.MAGENTO_MAX_PAGES ?? 0) || maxPages;
    if (cap < maxPages) {
      this.crawlComplete = false;
      this.log.warn({ cap }, "MAGENTO_MAX_PAGES truncates the crawl — this run publishes a partial catalogue");
    }

    for (let page = 1; page <= cap; page++) {
      const url = this.pageUrl(page);
      const $ = cheerio.load(await this.fetchHtmlDirect(url));
      const tiles = $("li.product-item, .product-item-info").toArray();
      if (tiles.length === 0) break;

      for (const el of tiles) {
        const card = parseMagentoTile($, el);
        if (!card) continue;
        offers++;
        yield card;
      }

      // Stop on the toolbar's next-link rather than on a short page: Magento pads
      // the last page, so "fewer tiles" is not a reliable end.
      if ($("a.action.next, .pages-item-next a").length === 0) break;
      if (page === cap) this.crawlComplete = false;
      if (page % 25 === 0) this.log.info({ page, offers }, "Magento progress");
    }

    this.log.info({ offers, seconds: Math.round((Date.now() - started) / 1000) }, "Magento catalogue finished");
  }

  private pageUrl(page: number): string {
    const { baseUrl, categoryPath, productListLimit } = this.config;
    const limit = productListLimit ? `&product_list_limit=${productListLimit}` : "";
    return `${baseUrl}/${categoryPath.replace(/^\/+/, "")}?p=${page}${limit}`;
  }
}
