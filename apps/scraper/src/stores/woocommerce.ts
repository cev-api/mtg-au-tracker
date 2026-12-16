/**
 * Generic WooCommerce scraper — the Store API, config-driven like the Shopify and
 * CrystalCommerce adapters, so a WooCommerce store is a `STORE_REGISTRY` entry
 * rather than a new file.
 *
 * ## Why the Store API
 *
 * WooCommerce exposes `/wp-json/wc/store/v1/products` unauthenticated for public
 * catalogues: JSON, 100 products per page, `X-WP-TotalPages` for the bound, and a
 * ready-made `category` filter. For The Mana Reserve that is 17,448 singles in 175
 * requests, against HTML paging over ~1,000 pages. It also carries the fields that
 * matter: SKU (`MTG-TRK-244` = set code + collector number), `is_in_stock`, and
 * the variation axes (Condition, Finish) as both attribute terms and per-variation
 * values.
 *
 * ## The one thing the API does not give you
 *
 * A product is one (card, treatment) combination whose *variations* are the
 * condition/finish offers. The listing carries every variation's attributes but
 * only one price — the product's — so a single-variation product is fully priced
 * and a two-variation product (typically Non-Foil + Foil at different prices) is
 * not. The price per variation only exists in the product page's
 * `data-product_variations` JSON.
 *
 * Measured on a 300-product sample, 88% have one variation, so the adapter takes
 * the API price for those and fetches the product page only for the rest. That is
 * ~2,100 extra requests instead of 17,448, and every offer still carries its own
 * real price rather than a guessed one.
 *
 * ## Identity
 *
 * The SKU is a printing identifier, not an inventory id, so listings match by set
 * code + collector number + finish + condition. Prices arrive as integer minor
 * units with a `currency_minor_unit`; they are scaled by that rather than assumed
 * to be cents.
 */

import * as cheerio from "cheerio";
import { extractTreatment, normaliseCondition, stripVariant, type ScrapedCard } from "@mtg-au/shared";
import { logger } from "../lib/logger.js";
import { mapWithConcurrency } from "../lib/utils.js";
import { BaseScraper } from "./base-scraper.js";
import type { WooCommerceStoreConfig } from "./stores.config.js";

/** A product as the Store API returns it, narrowed to what the adapter reads. */
interface WooProduct {
  id: number;
  name: string;
  permalink: string;
  sku: string;
  is_in_stock: boolean;
  attributes: { name: string; terms: { name: string; slug: string }[] }[];
  variations: { id: number; attributes: { name: string; value: string }[] }[];
  prices: { price: string; regular_price?: string; currency_code: string; currency_minor_unit: number };
}

export interface WooVariation {
  variation_id?: number;
  display_price?: number;
  display_regular_price?: number;
  is_in_stock?: boolean;
  is_purchasable?: boolean;
  backorders_allowed?: boolean;
  is_on_backorder?: boolean;
  attributes?: Record<string, string>;
}

/** "95" minor units at 2 decimal places → "0.95". */
export function priceFromMinorUnits(price: string, minorUnit: number): string | null {
  const value = Number(price);
  if (!Number.isFinite(value) || value <= 0) return null;
  return (value / 10 ** minorUnit).toFixed(2);
}

/**
 * "Mountain [Star Trek] (#310) &#8211; Full Art" → name, set, collector, treatment.
 * The `&#8211;` is an entity WooCommerce leaves in `name`, not a typo.
 */
export function parseWooTitle(title: string): {
  cardName: string;
  setName: string | null;
  collectorNumber: string | null;
  treatment: string | null;
} {
  const decoded = title
    .replace(/&#8211;|&#8212;|&ndash;|&mdash;/gi, "-")
    .replace(/&amp;/g, "&")
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .trim();
  // Trailing treatment after the collector: "– Full Art", "– Borderless".
  const numbered = /^(.*?)\s*\[([^\]]+)\]\s*\(#([0-9]+[a-z]?)\)\s*(?:-\s*(.+))?$/i.exec(decoded);
  if (numbered) {
    return {
      cardName: stripVariant(numbered[1]),
      setName: numbered[2].trim(),
      collectorNumber: numbered[3].replace(/^0+(?=\d)/, "").toLowerCase(),
      treatment: extractTreatment(numbered[4] ?? "") ?? null,
    };
  }
  // Same shape without the set bracket.
  const bare = /^(.*?)\s*\(#([0-9]+[a-z]?)\)\s*(?:-\s*(.+))?$/i.exec(decoded);
  if (bare) {
    return {
      cardName: stripVariant(bare[1]),
      setName: null,
      collectorNumber: bare[2].replace(/^0+(?=\d)/, "").toLowerCase(),
      treatment: extractTreatment(bare[3] ?? "") ?? null,
    };
  }
  // "Summon: Bahamut (FIN 1)" — set code and collector inside the parentheses.
  const coded = /^(.*?)\s*\(([a-z0-9]{2,6})\s+([0-9]+[a-z]?)\)$/i.exec(decoded);
  if (coded) {
    return {
      cardName: stripVariant(coded[1]),
      setName: null,
      collectorNumber: coded[3].replace(/^0+(?=\d)/, "").toLowerCase(),
      treatment: null,
    };
  }
  return { cardName: stripVariant(decoded.split(/\s+-\s+/)[0]), setName: null, collectorNumber: null, treatment: null };
}

/** The variation axes, which WooCommerce exposes as `pa_`-prefixed attribute keys. */
function axisOf(attributes: Record<string, string> | undefined, axis: string): string | null {
  if (!attributes) return null;
  for (const [key, value] of Object.entries(attributes)) {
    if (key.replace(/^attribute_/, "").replace(/^pa_/, "") === axis) return value;
  }
  return null;
}

const LANGUAGE_CODES: Record<string, string> = {
  english: "en", japanese: "ja", german: "de", french: "fr", italian: "it",
  spanish: "es", portuguese: "pt", korean: "ko", russian: "ru", chinese: "zh",
};

/** A declared language the adapter cannot map is never silently treated as English. */
function languageOf(value: string | null): string | null {
  if (!value) return null;
  const normalised = value.trim().toLowerCase();
  if (LANGUAGE_CODES[normalised]) return LANGUAGE_CODES[normalised];
  return /^[a-z]{2}$/.test(normalised) ? normalised : null;
}

function finishOf(label: string | null): "nonfoil" | "foil" | "etched" {
  if (!label) return "nonfoil";
  if (/etched/i.test(label)) return "etched";
  return /foil/i.test(label) && !/non[\s-]?foil/i.test(label) ? "foil" : "nonfoil";
}

/**
 * WooCommerce publishes conditions as slugs ("near-mint", "moderately-played"),
 * which the shared normaliser does not read — it handles the spelled-out and
 * abbreviated forms other stores use. Mapping them here keeps that vocabulary
 * local to the source that uses it instead of loosening the shared function for
 * every caller.
 */
const CONDITION_SLUGS: Record<string, string> = {
  "near-mint": "NM",
  "lightly-played": "LP",
  "moderately-played": "MP",
  "heavily-played": "HP",
  "damaged": "DMG",
};

function conditionOf(label: string | null): string | null {
  const slug = (label ?? "").trim().toLowerCase();
  if (!slug) return null;
  return CONDITION_SLUGS[slug] ?? normaliseCondition(slug.replace(/-/g, " "));
}

/** Per-variation price JSON embedded in a WooCommerce product page. */
export function readVariationsFromHtml(html: string): WooVariation[] {
  const $ = cheerio.load(html);
  const raw = $("form.variations_form").attr("data-product-variations")
    ?? $("[data-product_variations]").first().attr("data-product_variations");
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as WooVariation[]) : [];
  } catch {
    return [];
  }
}

/**
 * Offers for one product. `variationPrices` is present only for products whose
 * variations the API could not price; absent means the single price applies.
 */
export function toOffers(
  product: WooProduct,
  variationPrices: WooVariation[] | null,
  sourceUrl: string,
): ScrapedCard[] {
  if (!product.is_in_stock) return [];
  if (product.prices.currency_code !== "AUD") return [];
  const parsed = parseWooTitle(product.name);
  const sku = /^MTG-([A-Z0-9]{2,6})-(\d+[a-z]?)$/i.exec(product.sku ?? "");
  const setCode = sku?.[1]?.toLowerCase() ?? null;
  const collectorNumber = sku?.[2]?.replace(/^0+(?=\d)/, "").toLowerCase() ?? parsed.collectorNumber;
  if (!collectorNumber) return [];

  const out: ScrapedCard[] = [];
  const push = (price: string | null, condition: string | null, finish: "nonfoil" | "foil" | "etched", variantId?: number, originalPrice?: string | null, finishLabel?: string | null, language = "en", languageDeclared = false) => {
    if (!price) return;
    out.push({
      sourceProductId: String(product.id), sourceVariantId: variantId == null ? null : String(variantId),
      sourceSku: product.sku ?? null, originalPrice: originalPrice ?? null,
      rawName: parsed.cardName,
      sourceTitle: `${product.name} ${finishLabel ?? ""}`,
      setCode,
      setName: parsed.setName,
      collectorNumber,
      language,
      // A language the store states is evidence; a language it omits is not. Only a
      // declared one forbids the matcher's language-free fallback, so an untagged
      // catalogue keeps the tolerance it needs for mislabelled English stock.
      ...(languageDeclared ? { requireExactLanguage: true as const } : {}),
      finish,
      isFoil: finish !== "nonfoil",
      treatment: parsed.treatment ?? undefined,
      condition,
      price,
      priceType: "sell",
      inStock: true,
      sourceUrl,
    });
  };

  if (variationPrices && variationPrices.length > 0) {
    // Each variation is a condition/finish offer with its own price.
    for (const variation of variationPrices) {
      if (variation.is_in_stock === false) continue;
      const price = variation.display_price == null ? null : variation.display_price.toFixed(2);
      const declaredLanguage = axisOf(variation.attributes, "language");
      const language = languageOf(declaredLanguage);
      if (declaredLanguage && !language) continue;
      push(
        price,
        conditionOf(axisOf(variation.attributes, "condition")),
        finishOf(axisOf(variation.attributes, "finish")),
        variation.variation_id,
        variation.display_regular_price == null ? null : variation.display_regular_price.toFixed(2),
        axisOf(variation.attributes, "finish"),
        language ?? "en",
        declaredLanguage !== null,
      );
    }
    return out;
  }

  // Single price. Condition and finish come from the one variation's own axes.
  const only = product.variations?.[0];
  const axes = Object.fromEntries(
    (only?.attributes ?? []).map((a) => [`attribute_pa_${a.name.toLowerCase()}`, a.value]),
  );
  const declaredLanguage = axisOf(axes, "language");
  const language = languageOf(declaredLanguage);
  if (declaredLanguage && !language) return out;
  push(
    priceFromMinorUnits(product.prices.price, product.prices.currency_minor_unit ?? 2),
    conditionOf(axisOf(axes, "condition")),
    finishOf(axisOf(axes, "finish")),
    only?.id,
    product.prices.regular_price ? priceFromMinorUnits(product.prices.regular_price, product.prices.currency_minor_unit ?? 2) : null,
    axisOf(axes, "finish"),
    language ?? "en",
    declaredLanguage !== null,
  );
  return out;
}

// ── Scraper ───────────────────────────────────────────────────────────────────

const PER_PAGE = 100;
/** Stop-guard: 17,448 singles is 175 pages; this only bites on a runaway. */
const MAX_PAGES = 600;

export class WooCommerceScraper extends BaseScraper {
  private readonly log;

  constructor(private readonly config: WooCommerceStoreConfig) {
    super();
    if (!(config.categoryIds?.length ?? 0) && !config.categoryId) throw new Error(`${config.id}: configure a WooCommerce category`);
    this.log = logger.child({ component: "woocommerce", store: config.id });
  }

  async *scrapeAll(): AsyncGenerator<ScrapedCard> {
    let offers = 0;
    let products = 0;
    const multiVariation: WooProduct[] = [];
    const seenProducts = new Set<number>();
    // A deliberate truncation for bounded test runs only. Like GL_MAX_CARDS it
    // publishes a partial catalogue, so it warns rather than passing quietly and
    // also marks the crawl incomplete so nothing is inferred about skipped rows.
    const pageCap = Number(process.env.WOO_MAX_PAGES ?? 0) || MAX_PAGES;
    if (pageCap < MAX_PAGES) {
      this.crawlComplete = false;
      this.log.warn({ pageCap }, "WOO_MAX_PAGES truncates the crawl — this run publishes a partial catalogue");
    }
    const categories = this.config.categoryIds?.length ? this.config.categoryIds : [this.config.categoryId!];

    // Paged to exhaustion rather than to `X-WP-TotalPages`: the plain fetch helper
    // returns a body, not headers, and a short page is an unambiguous end.
    for (const category of categories) {
      for (let page = 1; page <= pageCap; page++) {
        const batch = await this.fetchProductPage(category, page);
        products += batch.length;
        for (const product of batch) {
          if (!product.is_in_stock || seenProducts.has(product.id)) continue;
          seenProducts.add(product.id);
          if ((product.variations?.length ?? 0) > 1) {
            multiVariation.push(product);
            continue;
          }
          for (const card of toOffers(product, null, product.permalink)) {
            offers++;
            yield card;
          }
        }
        if (batch.length < PER_PAGE) break;
        if (page === pageCap) {
          this.crawlComplete = false;
          break;
        }
        if (page % 25 === 0) this.log.info({ category, page, products, offers }, "WooCommerce progress");
      }
    }

    // Only the products the listing could not price individually need their page.
    if (multiVariation.length > 0) {
      this.log.info({ products: multiVariation.length }, "Fetching per-variation prices");
      const results = await mapWithConcurrency(multiVariation, this.config.concurrency ?? 4, async (product) => {
        try {
          const html = await this.fetchStoreHtml(product.permalink, this.config.baseUrl);
          return toOffers(product, readVariationsFromHtml(html), product.permalink);
        } catch (err) {
          // Retain unseen inventory when a product page fails.
          this.crawlComplete = false;
          this.log.warn({ sku: product.sku, err: String(err) }, "WooCommerce variation page failed");
          return [];
        }
      });
      for (const cards of results) {
        for (const card of cards) {
          offers++;
          yield card;
        }
      }
    }

    this.log.info({ products, offers }, "WooCommerce catalogue finished");
  }

  private pageUrl(category: number, page: number): string {
    return `${this.config.baseUrl}/wp-json/wc/store/v1/products?per_page=${PER_PAGE}&category=${category}&page=${page}`;
  }

  private async fetchProductPage(category: number, page: number): Promise<WooProduct[]> {
    return (await this.fetchStoreJsonWithHeaders<WooProduct[]>(this.pageUrl(category, page), this.config.baseUrl)).data;
  }
}
