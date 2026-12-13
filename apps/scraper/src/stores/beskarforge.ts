/**
 * Beskar Forge — https://beskarforge.com.au
 *
 * A custom React storefront whose catalogue is served server-rendered (24
 * products per `?page=N`), backed by Shopify product variants. The store's own
 * Storefront token is deliberately not used: it was issued to the store's
 * widget, so this adapter reads the public HTML only.
 *
 * Titles are unusually good — `Name (Treatment) (SET-###) - Set Name [Foil]` —
 * so identity is set + collector number + finish, not a name guess. The finish
 * is read from the tile's own Non-Foil/Foil badge; the title suffix is only a
 * fallback.
 *
 * Condition is a per-product control. The default page shows the condition the
 * store picked (normally Near Mint); every other condition in stock is a link
 * to the same product with `?Condition=…`, which is fetched to read its own
 * price and quantity. A condition the store does not hold is a disabled span
 * and is never invented.
 */

import * as cheerio from "cheerio";
import type { ScrapedCard } from "@mtg-au/shared";
import { extractTreatment } from "@mtg-au/shared";
import { BaseScraper } from "./base-scraper.js";
import { logger } from "../lib/logger.js";
import { storeBaseUrl } from "./stores.config.js";

const log = logger.child({ component: "beskarforge" });

const PAGE_SIZE = 24;
const MAX_PAGES = 200;
const CONDITIONS: Record<string, string> = {
  "near mint": "NM",
  "lightly played": "LP",
  "moderately played": "MP",
  "heavily played": "HP",
  damaged: "DMG",
};

export interface BeskarTile {
  href: string;
  title: string;
  price: string;
  available: number;
  finish: "nonfoil" | "foil" | "etched" | null;
}

export interface BeskarTitle {
  cardName: string;
  setCode: string;
  collectorNumber: string;
  setName: string;
  treatment?: string;
}

const TREATMENT_EVIDENCE = /borderless|showcase|extended\s*art|full\s*art|retro\s*frame|surge\s*foil|chocobo|serialized|etched|textured|bundle/i;

/** "Inventors' Fair (Borderless) (EOS-021) - Edge of Eternities: Stellar Sights". */
export function parseBeskarTitle(title: string): BeskarTitle | null {
  const decoded = title
    .replace(/&#8211;|&#8212;|&ndash;|&mdash;/gi, "-")
    .replace(/&amp;/g, "&")
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
  const match = /^(.*?)\s+\(([A-Za-z0-9]{2,6})-([0-9]{1,4}[a-z]?)\)\s+-\s+(.+?)(?:\s+Foil)?$/i.exec(decoded);
  if (!match) return null;
  let cardName = match[1]!.trim();
  // Strip trailing treatment phrases, both "(Borderless)" and "- Borderless …".
  for (;;) {
    const paren = /\s*\(([^()]*)\)\s*$/.exec(cardName);
    if (paren && TREATMENT_EVIDENCE.test(paren[1]!)) {
      cardName = cardName.slice(0, paren.index).trim();
      continue;
    }
    const dashed = /\s+-\s+([^-]*)$/.exec(cardName);
    if (dashed && TREATMENT_EVIDENCE.test(dashed[1]!)) {
      cardName = cardName.slice(0, dashed.index).trim();
      continue;
    }
    break;
  }
  if (!cardName) return null;
  return {
    cardName,
    setCode: match[2]!.toLowerCase(),
    collectorNumber: match[3]!.replace(/^0+(?=\d)/, "").toLowerCase(),
    setName: match[4]!.trim(),
    treatment: extractTreatment(decoded),
  };
}

function finishOf(text: string): "nonfoil" | "foil" | "etched" | null {
  const value = text.trim();
  if (/^etched$/i.test(value)) return "etched";
  if (/^non[\s-]*foil$/i.test(value)) return "nonfoil";
  if (/^foil$/i.test(value)) return "foil";
  return null;
}

function priceOf(text: string): string | null {
  const match = /\$\s*([\d,]+\.\d{2})/.exec(text);
  return match ? match[1]!.replace(/,/g, "") : null;
}

/** Total results, from the "337 results" line above the grid. */
export function parseBeskarTotal(html: string): number | null {
  const $ = cheerio.load(html);
  const match = /(\d+)\s+results?/i.exec($("main").text());
  return match ? Number(match[1]) : null;
}

export function parseBeskarListingPage(html: string, baseUrl: string): BeskarTile[] {
  const $ = cheerio.load(html);
  const tiles: BeskarTile[] = [];
  const seen = new Set<string>();
  for (const anchor of $('a[href^="/product/"]').toArray()) {
    const $a = $(anchor);
    const href = $a.attr("href");
    const title = $a.text().replace(/\s+/g, " ").trim();
    if (!href || !title || seen.has(href)) continue;
    // Price, availability and finish live beside the title inside the tile.
    const $tile = $a.parent();
    const containerText = $tile.text().replace(/\s+/g, " ");
    const price = priceOf(containerText);
    if (!price) continue;
    seen.add(href);
    let finish: "nonfoil" | "foil" | "etched" | null = null;
    let available = 0;
    $tile.find("span, div, p").each((_, element) => {
      const text = $(element).text().replace(/\s+/g, " ").trim();
      if (!finish) finish = finishOf(text);
      const count = /^(\d+)\s+available$/i.exec(text);
      if (!available && count) available = Number(count[1]);
    });
    tiles.push({
      href: `${baseUrl}${href}`,
      title,
      price,
      available,
      finish: finish ?? (/foil$/i.test(title) ? "foil" : null),
    });
  }
  return tiles;
}

export interface BeskarConditionOffer {
  condition: string;
  price: string;
  available: number;
  url: string;
  /** The condition the page itself is rendering, whose price is on the page. */
  active?: boolean;
}

export interface BeskarProduct {
  title: string;
  price: string | null;
  available: number;
  offers: BeskarConditionOffer[];
}

/**
 * The product page states the condition it is showing and links the other
 * conditions that are in stock. Disabled conditions carry no price and are not
 * returned.
 */
export function parseBeskarProductPage(html: string, url: string): BeskarProduct {
  const $ = cheerio.load(html);
  const title = $("h1").first().text().replace(/\s+/g, " ").trim();
  const pageText = $("main").text().replace(/\s+/g, " ");
  const price = priceOf(pageText);
  let available = 0;
  $("p, span").each((_, element) => {
    const text = $(element).text().replace(/\s+/g, " ").trim();
    const match = /^(\d+)\s+available$/i.exec(text);
    if (!available && match) available = Number(match[1]);
  });
  const offers: BeskarConditionOffer[] = [];
  const seen = new Set<string>();
  for (const anchor of $('a[href*="Condition="]').toArray()) {
    const $a = $(anchor);
    const condition = CONDITIONS[$a.text().trim().toLowerCase()];
    const href = $a.attr("href");
    if (!condition || !href || seen.has(condition)) continue;
    seen.add(condition);
    const absolute = new URL(href, url).toString();
    offers.push({ condition, price: "", available: 0, url: absolute, active: /\bbg-black\b/.test($a.attr("class") ?? "") });
  }
  return { title, price, available, offers };
}

export class BeskarForgeScraper extends BaseScraper {
  protected readonly browserFallback = false;
  constructor(private readonly baseUrl = storeBaseUrl("beskar_forge"), private readonly maxPages = MAX_PAGES) {
    super();
    if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES) throw new Error("Invalid Beskar Forge page limit");
  }

  private async productOffers(url: string): Promise<{ product: BeskarProduct; offers: BeskarConditionOffer[] }> {
    const product = parseBeskarProductPage(await this.fetchHtml(url), url);
    const offers: BeskarConditionOffer[] = [];
    if (product.offers.length === 0) {
      if (!product.price) throw new Error(`Beskar Forge product page has no price: ${url}`);
      // The storefront's own default condition; no other condition is in stock.
      offers.push({ condition: "NM", price: product.price, available: product.available, url });
      return { product, offers };
    }
    // The rendered price belongs to the highlighted condition; fall back to the first.
    if (!product.offers.some((o) => o.active)) product.offers[0]!.active = true;
    for (const offer of product.offers) {
      if (offer.active) {
        if (!product.price) throw new Error(`Beskar Forge product page has no price: ${url}`);
        offers.push({ ...offer, price: product.price, available: product.available });
        continue;
      }
      const page = parseBeskarProductPage(await this.fetchHtml(offer.url), offer.url);
      if (!page.price) throw new Error(`Beskar Forge condition page has no price: ${offer.url}`);
      offers.push({ ...offer, price: page.price, available: page.available });
    }
    return { product, offers };
  }

  async *scrapeAll(): AsyncGenerator<ScrapedCard> {
    const firstUrl = `${this.baseUrl}/singles/magic-the-gathering?page=1`;
    const first = await this.fetchHtml(firstUrl);
    const total = parseBeskarTotal(first);
    const firstTiles = parseBeskarListingPage(first, this.baseUrl);
    if (firstTiles.length === 0) {
      this.crawlComplete = false;
      throw new Error("Beskar Forge singles page returned no products");
    }
    const pages = Math.min(this.maxPages, Math.max(1, Math.ceil((total ?? firstTiles.length) / PAGE_SIZE)));
    if (total !== null && Math.ceil(total / PAGE_SIZE) > this.maxPages) {
      this.crawlComplete = false;
      log.warn({ total, max_pages: this.maxPages }, "Beskar Forge exceeds the page cap — listings are being dropped");
    }
    this.crawlStats.targetsDiscovered = total ?? firstTiles.length;

    for (let page = 1; page <= pages; page++) {
      let tiles = firstTiles;
      if (page > 1) {
        try {
          tiles = parseBeskarListingPage(await this.fetchHtml(`${this.baseUrl}/singles/magic-the-gathering?page=${page}`), this.baseUrl);
        } catch (err) {
          this.crawlComplete = false;
          log.warn({ page, err: String(err) }, "Giving up on Beskar Forge listing page");
          break;
        }
      }
      for (const tile of tiles) {
        const parsed = parseBeskarTitle(tile.title);
        if (!parsed) {
          this.crawlStats.targetsSkipped++;
          continue;
        }
        let product: { product: BeskarProduct; offers: BeskarConditionOffer[] };
        try {
          product = await this.productOffers(tile.href);
        } catch (err) {
          this.crawlComplete = false;
          log.warn({ url: tile.href, err: String(err) }, "Giving up on Beskar Forge product");
          break;
        }
        this.crawlStats.targetsVerified++;
        for (const offer of product.offers) {
          const finish = tile.finish ?? "nonfoil";
          yield {
            rawName: parsed.cardName,
            sourceTitle: tile.title,
            language: "en",
            requireExactLanguage: true,
            requiresExactPrinting: true,
            setCode: parsed.setCode,
            setName: parsed.setName,
            collectorNumber: parsed.collectorNumber,
            price: offer.price,
            priceType: "sell",
            condition: offer.condition,
            isFoil: finish !== "nonfoil",
            finish,
            treatment: parsed.treatment,
            inStock: offer.available > 0,
            inventoryQuantity: offer.available,
            sourceProductId: new URL(tile.href).pathname.replace(/^\/product\//, ""),
            sourceVariantId: `${new URL(tile.href).pathname.replace(/^\/product\//, "")}:${offer.condition}`,
            sourceUrl: tile.href,
          };
        }
      }
    }
  }
}
