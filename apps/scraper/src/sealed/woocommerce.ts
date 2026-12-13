import * as cheerio from "cheerio";
import type { ScrapedCard } from "@mtg-au/shared";
import { BaseScraper } from "../stores/base-scraper.js";
import { priceFromMinorUnits, readVariationsFromHtml, type WooVariation } from "../stores/woocommerce.js";
import { classifySealedExclusion } from "./classification.js";

interface WooSealedProduct {
  id: number;
  name: string;
  type: string;
  permalink: string;
  sku?: string;
  is_in_stock?: boolean;
  is_purchasable?: boolean;
  is_on_backorder?: boolean;
  prices?: { price?: string; regular_price?: string; currency_code?: string; currency_minor_unit?: number };
  images?: { src?: string }[];
  variations?: { id: number }[];
}

export interface WooSealedOffer {
  sourceKey: string;
  title: string;
  variantTitle: string | null;
  url: string;
  imageUrl: string | null;
  priceAud: string;
  originalPriceAud: string | null;
  inStock: boolean | null;
  preorder: boolean | null;
  sku: string | null;
}

/** Decode WooCommerce HTML entities without treating the name as markup. */
function decode(text: string): string { return cheerio.load(`<body>${text}</body>`)("body").text().trim(); }

function availability(inStock: boolean | undefined, backorder: boolean | undefined, purchasable: boolean | undefined): boolean | null {
  if (inStock === false || purchasable === false) return false;
  if (backorder === true) return null;
  return inStock === true ? true : null;
}

/** The Store API's product price is not a variant price; reject unpriced variants. */
export function parseWooSealedProduct(p: WooSealedProduct, variations: WooVariation[] | null): WooSealedOffer[] {
  if (!Number.isSafeInteger(p.id) || p.id <= 0 || !p.name || !p.permalink || !p.prices || p.prices.currency_code !== "AUD") throw new Error("Incomplete or non-AUD WooCommerce product");
  const url = new URL(p.permalink);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Invalid WooCommerce product URL");
  const title = decode(p.name);
  if (classifySealedExclusion(title, p.type ?? "")) return [];
  const common = { title, url: p.permalink, imageUrl: p.images?.[0]?.src ?? null, sku: p.sku || null,
    preorder: /\bpre[ -]?order\b/i.test(title) ? true : null };
  if (p.type === "simple") {
    const minor = p.prices.currency_minor_unit;
    if (!Number.isInteger(minor) || minor! < 0 || minor! > 4) throw new Error("Invalid WooCommerce currency scale");
    const price = priceFromMinorUnits(p.prices.price ?? "", minor!);
    if (!price) throw new Error("Missing WooCommerce product price");
    return [{ ...common, sourceKey: String(p.id), variantTitle: null, priceAud: price,
      originalPriceAud: p.prices.regular_price ? priceFromMinorUnits(p.prices.regular_price, minor!) : null,
      inStock: availability(p.is_in_stock, p.is_on_backorder, p.is_purchasable) }];
  }
  if (p.type !== "variable") throw new Error(`Unsupported WooCommerce product type: ${p.type}`);
  const expected = p.variations ?? [];
  if (!expected.length || !variations?.length) throw new Error("WooCommerce variable product lacks individually priced variants");
  const ids = new Set(variations.map((v) => v.variation_id));
  if (ids.size !== expected.length || expected.some((v) => !ids.has(v.id))) throw new Error("Incomplete WooCommerce variation data");
  return variations.map((v) => {
    if (!v.variation_id || typeof v.display_price !== "number" || !Number.isFinite(v.display_price) || v.display_price <= 0) throw new Error("Invalid WooCommerce variation price");
    const variantTitle = Object.values(v.attributes ?? {}).filter(Boolean).map(decode).join(" / ") || null;
    return { ...common, sourceKey: String(v.variation_id), variantTitle, priceAud: v.display_price.toFixed(2),
      originalPriceAud: typeof v.display_regular_price === "number" && Number.isFinite(v.display_regular_price) && v.display_regular_price > 0 ? v.display_regular_price.toFixed(2) : null,
      inStock: availability(v.is_in_stock, v.is_on_backorder ?? v.backorders_allowed, v.is_purchasable),
      preorder: /\bpre[ -]?order\b/i.test(`${title} ${variantTitle ?? ""}`) ? true : common.preorder };
  });
}

export class WooSealedScraper extends BaseScraper {
  protected readonly browserFallback = false;
  async *scrapeAll(): AsyncGenerator<ScrapedCard> { throw new Error("Use sealed products contract"); }
  async *offers(baseUrl: string, categoryIds: readonly number[]): AsyncGenerator<WooSealedOffer> {
    const seen = new Set<number>();
    for (const category of categoryIds) {
      if (!Number.isSafeInteger(category) || category <= 0) throw new Error("Invalid WooCommerce category ID");
      let totalPages: number | null = null;
      let totalProducts: number | null = null;
      const categoryProducts = new Set<number>();
      for (let page = 1; page <= 100; page++) {
        const response = await this.fetchJsonWithHeaders<unknown>(`${baseUrl}/wp-json/wc/store/v1/products?per_page=100&category=${category}&page=${page}`);
        const products = response.data;
        if (!Array.isArray(products)) throw new Error("Malformed WooCommerce sealed page");
        const pagesHeader = response.headers.get("x-wp-totalpages");
        const totalHeader = response.headers.get("x-wp-total");
        const pages = pagesHeader && /^\d+$/.test(pagesHeader) ? Number(pagesHeader) : NaN;
        const total = totalHeader && /^\d+$/.test(totalHeader) ? Number(totalHeader) : NaN;
        if (!Number.isSafeInteger(pages) || pages < 0 || pages > 100 || !Number.isSafeInteger(total) || total < 0) throw new Error("Missing or invalid WooCommerce pagination metadata");
        if ((totalPages !== null && totalPages !== pages) || (totalProducts !== null && totalProducts !== total)) throw new Error("WooCommerce pagination changed during crawl");
        totalPages = pages;
        totalProducts = total;
        if ((pages > 0 && page > pages) || (page < pages && products.length === 0)) throw new Error("Incomplete WooCommerce sealed page");
        for (const p of products as WooSealedProduct[]) {
          if (!Number.isSafeInteger(p.id) || p.id <= 0) throw new Error("Invalid WooCommerce product ID");
          if (categoryProducts.has(p.id)) throw new Error("Repeated WooCommerce product within category");
          categoryProducts.add(p.id);
          if (seen.has(p.id)) continue;
          seen.add(p.id);
          let variations: WooVariation[] | null = null;
          if (p.type === "variable" && !classifySealedExclusion(decode(p.name), p.type)) {
            const productUrl = new URL(p.permalink);
            if (productUrl.hostname.replace(/^www\./, "") !== new URL(baseUrl).hostname.replace(/^www\./, "")) throw new Error("WooCommerce variant URL leaves store origin");
            variations = readVariationsFromHtml(await this.fetchHtmlDirect(p.permalink));
          }
          yield* parseWooSealedProduct(p, variations);
        }
        if (page >= pages) {
          if (categoryProducts.size !== totalProducts) throw new Error("Incomplete WooCommerce category snapshot");
          break;
        }
      }
    }
  }
}
