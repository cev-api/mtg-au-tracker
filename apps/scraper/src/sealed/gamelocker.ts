import type { ScrapedCard } from "@mtg-au/shared";
import { BaseScraper } from "../stores/base-scraper.js";
import {
  catalogueIdFromPageUrl,
  GAMELOCKER_BASE,
  readCatalogueItems,
  readSellers,
  readSitemapCards,
} from "../stores/gamelocker.js";
import { buildSealedMatcher, type SealedMatcher } from "./matching.js";

type Product = { id: string; name: string };
export interface MarketplaceOffer {
  sourceKey: string; productId: string; sellerId: string; sellerName: string;
  title: string; variantTitle: string | null; url: string; imageUrl: string | null; priceAud: string;
  inStock: boolean; inventoryQuantity: number; sourceData: unknown;
}

const matchers = new WeakMap<readonly Product[], SealedMatcher>();
function matcherFor(products: readonly Product[]): SealedMatcher {
  let matcher = matchers.get(products);
  if (!matcher) {
    matcher = buildSealedMatcher(products);
    matchers.set(products, matcher);
  }
  return matcher;
}

/** Only a unique canonical title and an explicitly factory-sealed AUD offer qualify. */
export function marketplaceOffers(item: ReturnType<typeof readCatalogueItems>[number], url: string, products: readonly Product[], names: Map<string, string>): MarketplaceOffer[] {
  if (item.isSingle || item.productType !== "SEALED" || item.language?.toLowerCase() !== "english" || item.isFoil || !/^(normal|default|)$/i.test(item.variant ?? "")) return [];
  const productId = matcherFor(products).match(item.itemName, "Default Title");
  if (!productId) return [];
  return (item.listings ?? item.locations ?? []).flatMap((offer) => {
    const sellerName = names.get(offer.locationId);
    if (!sellerName || offer.condition !== "FS" || offer.isGraded || offer.currency !== "AUD" || !offer.cardId || !Number.isFinite(offer.sellPrice) || offer.sellPrice <= 0 || !Number.isInteger(offer.available) || offer.available < 0) return [];
    return [{ sourceKey: `${item.catalogueId}:${offer.locationId}:${offer.cardId}`, productId, sellerId: offer.locationId,
      sellerName, title: item.itemName, variantTitle: item.variant || null, url, imageUrl: item.image?.startsWith("https://") ? item.image : null, priceAud: offer.sellPrice.toFixed(2),
      inStock: offer.available > 0, inventoryQuantity: offer.available, sourceData: { item, offer } }];
  });
}

export class GameLockerSealedScraper extends BaseScraper {
  async *scrapeAll(): AsyncGenerator<ScrapedCard> { throw new Error("Use sealed products contract"); }
  async *offers(products: readonly Product[]): AsyncGenerator<MarketplaceOffer> {
    const sellers = readSellers(await this.fetchHtmlDirect(`${GAMELOCKER_BASE}/stores`));
    if (!sellers.length) throw new Error("Game Locker seller roster unavailable");
    const sellerNames = new Map(sellers.map((s) => [s.locationId, s.locationName]));
    const matcher = matcherFor(products);
    const index = await this.fetchTextPlain("https://media.gamelocker.co/sitemaps/sitemap-index.xml", "application/xml");
    const maps = [...new Set(index.match(/https:\/\/gamelocker\.co\/sitemaps\/magic-the-gathering-\d+\.xml/g) ?? [])];
    if (!maps.length) throw new Error("Game Locker MTG sitemaps unavailable");
    const targets = new Set<string>();
    for (const map of maps) {
      const pages = readSitemapCards(await this.fetchTextPlain(map, "application/xml"));
      if (!pages.length) throw new Error(`Empty Game Locker sitemap: ${map}`);
      for (const page of pages) {
        const slug = page.url.split("/").at(-2);
        if (slug && matcher.match(decodeURIComponent(slug).replaceAll("-", " "), "Default Title")) targets.add(page.url);
      }
    }
    if (!targets.size) throw new Error("No Game Locker sealed candidates discovered");
    for (const url of targets) {
      const catalogueId = catalogueIdFromPageUrl(url);
      const items = catalogueId ? readCatalogueItems(await this.fetchHtmlDirect(url), catalogueId) : [];
      if (!items.length) throw new Error(`Game Locker product page missing catalogue data: ${url}`);
      for (const item of items) yield* marketplaceOffers(item, url, products, sellerNames);
    }
  }
}
