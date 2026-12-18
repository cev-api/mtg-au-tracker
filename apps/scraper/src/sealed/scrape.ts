import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import type { ScrapedCard } from "@mtg-au/shared";
import { BaseScraper } from "../stores/base-scraper.js";
import { GRAPHQL_PAGE_SIZE, GRAPHQL_VARIANT_LIMIT, PAGINATION_LIMIT, SEALED_COLLECTION_QUERY, VAULT_SEALED_COLLECTION_QUERY, parseCollectionPage, storefrontUrl, type CollectionResponse } from "../stores/shopify-graphql.js";
import { sealedStores } from "../stores/stores.config.js";
import { db, schema, withSourceScrapeLock } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { refreshInventorySnapshot } from "../market/inventory-snapshot.js";
import { buildSealedMatcher } from "./matching.js";
import { MagentoSealedScraper } from "./magento.js";
import { GameLockerSealedScraper } from "./gamelocker.js";
import { WooSealedScraper } from "./woocommerce.js";
import { OdooSealedScraper } from "./odoo.js";
import { NetoSealedScraper } from "./neto.js";
import { AspNetSealedScraper } from "./aspnet.js";
import type { ShopifyProduct } from "../stores/shopify-types.js";
import { sealedOnlineAvailability, vaultPickupOnly } from "./availability.js";
import { classifySealedExclusion, hasConflictingShopifyPackaging, hasMtgSealedEvidence } from "./classification.js";

const log = logger.child({ component: "sealed-scrape" });

/** Uses the existing Shopify transport and pagination parser; never accepts a clipped variant page. */
class SealedShopify extends BaseScraper {
  async *scrapeAll(): AsyncGenerator<ScrapedCard> { throw new Error("Use sealed products contract"); }
  async *products(baseUrl: string, handle: string, includeVaultDescription = false): AsyncGenerator<ShopifyProduct> {
    let cursor: string | null = null;
    const cursors = new Set<string>();
    for (let page = 0; page < PAGINATION_LIMIT; page++) {
      const response = await this.postJson<CollectionResponse>(storefrontUrl(baseUrl), {
        query: includeVaultDescription ? VAULT_SEALED_COLLECTION_QUERY : SEALED_COLLECTION_QUERY, variables: { handle, cursor, pageSize: GRAPHQL_PAGE_SIZE, variantLimit: GRAPHQL_VARIANT_LIMIT },
      });
      const result = parseCollectionPage(response, handle);
      if (result.truncatedVariantProducts) throw new Error("Sealed collection has truncated variants");
      yield* result.products;
      if (!result.hasNextPage) return;
      if (!result.cursor || cursors.has(result.cursor)) throw new Error("Invalid or repeated sealed collection cursor");
      cursors.add(result.cursor);
      cursor = result.cursor;
    }
    throw new Error("Sealed collection exceeded pagination safety limit");
  }
}

export async function scrapeSealedStore(storeId: string): Promise<void> {
  const store = sealedStores().find((s) => s.id === storeId);
  if (!store || (!store.sealedShopify && !store.sealedWooCommerce && !store.sealedOdoo && !store.sealedNeto && !store.sealedAspNet && !store.sealedMagento && !store.sealedMarketplace)) throw new Error(`No verified sealed integration for ${storeId}`);
  const sealedBaseUrl = store.sealedShopify?.baseUrl ?? store.sealedWooCommerce?.baseUrl ?? store.baseUrl;
  const ran = await withSourceScrapeLock(`sealed:${storeId}`, async () => {
    const catalogue = await db.select({ id: schema.sealedProducts.id, name: schema.sealedProducts.name, category: schema.sealedProducts.category }).from(schema.sealedProducts);
    if (!catalogue.length) throw new Error("Import the sealed catalogue before scraping");
    const matcher = buildSealedMatcher(catalogue, { storeId });
    const observations: (typeof schema.sealedListings.$inferInsert)[] = [];
    if (store.sealedShopify) {
    const scraper = new SealedShopify();
    // A store may split sealed product across collections; overlapping products are read once.
    const handles = store.sealedShopify.collectionHandles ?? [store.sealedShopify.collectionHandle];
    const seen = new Set<number>();
    try {
      for (const handle of handles) {
        for await (const product of scraper.products(sealedBaseUrl, handle, storeId === "vault_games")) {
          if (seen.has(product.id)) continue;
          seen.add(product.id);
          if (store.sealedShopify.requireMtgEvidence && !hasMtgSealedEvidence(product.title)) continue;
          if (classifySealedExclusion(product.title, product.product_type)) continue;
          for (const variant of product.variants) {
            if (classifySealedExclusion(`${product.title} ${variant.title}`, product.product_type)) continue;
            if (variant.currencyCode !== "AUD") continue;
            const price = Number(variant.price);
            if (!Number.isFinite(price) || price <= 0 || !variant.id) continue;
            observations.push({
              storeId, sourceKey: String(variant.id), productId: hasConflictingShopifyPackaging(product.title, variant.title, product.product_type, product.handle)
                ? null : matcher.match(product.title, variant.title),
              title: product.title, variantTitle: variant.title, url: `${sealedBaseUrl}/products/${product.handle}`, imageUrl: product.imageUrl ?? null,
              priceAud: variant.price, originalPriceAud: variant.compareAtPrice && Number(variant.compareAtPrice) > price ? variant.compareAtPrice : null,
              inStock: sealedOnlineAvailability(storeId, variant.available, product.description), inventoryQuantity: null,
              preorder: /\b(pre[ -]?order|pre-?sale)\b/i.test(`${product.title} ${variant.title} ${product.tags.join(" ")}`) ? true : null,
              // Descriptions are only needed during this scrape to assess fulfilment.
              sourceData: { product: { ...product, description: undefined }, variant,
                ...(vaultPickupOnly(storeId, product.description) ? { fulfillment: "pickup_only" } : {}) },
            });
          }
        }
      }
    } finally { await scraper.close(); }
    } else if (store.sealedWooCommerce) {
      const scraper = new WooSealedScraper();
      try {
        for await (const offer of scraper.offers(sealedBaseUrl, store.sealedWooCommerce.categoryIds)) {
          if (classifySealedExclusion(`${offer.title} ${offer.variantTitle ?? ""}`, "")) continue;
          const { sku, ...listing } = offer;
          observations.push({ storeId, ...listing, inventoryQuantity: null,
            productId: matcher.match(offer.title, offer.variantTitle), sourceData: { sku } });
        }
      } finally { await scraper.close(); }
    } else if (store.sealedOdoo) {
      const scraper = new OdooSealedScraper();
      try {
        for await (const offer of scraper.offers(store.baseUrl, store.sealedOdoo.categoryPath)) {
          const { sku, ...listing } = offer;
          observations.push({ storeId, ...listing, inventoryQuantity: null,
            productId: matcher.match(offer.title, offer.variantTitle), sourceData: { sku } });
        }
      } finally { await scraper.close(); }
    } else if (store.sealedNeto) {
      const scraper = new NetoSealedScraper();
      try {
        for await (const offer of scraper.offers(store.baseUrl, store.sealedNeto.categoryPath)) {
          const { sku, ...listing } = offer;
          observations.push({ storeId, ...listing, productId: matcher.match(offer.title, offer.variantTitle), sourceData: { sku } });
        }
      } finally { await scraper.close(); }
    } else if (store.sealedAspNet) {
      const scraper = new AspNetSealedScraper();
      try {
        for await (const offer of scraper.offers(store.sealedAspNet.categoryUrl)) {
          const { sku, ...listing } = offer;
          observations.push({ storeId, ...listing, productId: matcher.match(offer.title, offer.variantTitle), sourceData: { sku } });
        }
      } finally { await scraper.close(); }
    } else if (store.sealedMagento) {
      const scraper = new MagentoSealedScraper();
      try {
        for await (const offer of scraper.offers(sealedBaseUrl, store.sealedMagento.categoryPath)) {
          if (classifySealedExclusion(offer.title, "")) continue;
          observations.push({ storeId, ...offer, variantTitle: null, inventoryQuantity: null,
            productId: matcher.match(offer.title, "Default Title"), sourceData: offer });
        }
      } finally { await scraper.close(); }
    } else if (store.sealedMarketplace === "game_locker") {
      const scraper = new GameLockerSealedScraper();
      try {
        for await (const offer of scraper.offers(catalogue)) observations.push({ storeId, ...offer, preorder: null });
      } finally { await scraper.close(); }
    }
    if (!observations.length) throw new Error("No sealed observations; existing data retained");
    // Insert a new sealed-only retailer without changing any existing singles gate.
    await db.insert(schema.stores).values({ id: store.id, name: store.name, baseUrl: store.baseUrl,
      scraperEnabled: store.scraperEnabled, logoUrl: store.logoUrl,
      flatShippingAud: store.flatShippingAud === null ? null : store.flatShippingAud.toFixed(2),
      sealedShippingAud: store.sealedShippingAud == null ? null : store.sealedShippingAud.toFixed(2),
      sealedFreeShippingThresholdAud: store.sealedFreeShippingThresholdAud == null ? null : store.sealedFreeShippingThresholdAud.toFixed(2),
      isMarketplace: store.marketplace === true }).onConflictDoNothing();
    await db.transaction(async (tx) => {
      // A complete non-empty crawl replaces this source's availability snapshot. Rows
      // absent from it remain for review, but cannot advertise a stale in-stock offer.
      // The transaction rolls this back if any batch fails; failed crawls never get here.
      await tx.update(schema.sealedListings).set({ inStock: null, inventoryQuantity: null })
        .where(sql`${schema.sealedListings.storeId} = ${storeId}`);
      for (let i = 0; i < observations.length; i += 200) {
        await tx.insert(schema.sealedListings).values(observations.slice(i, i + 200)).onConflictDoUpdate({
          target: [schema.sealedListings.storeId, schema.sealedListings.sourceKey],
          set: { productId: sql`excluded.product_id`, sellerId: sql`excluded.seller_id`, sellerName: sql`excluded.seller_name`, title: sql`excluded.title`, variantTitle: sql`excluded.variant_title`,
            url: sql`excluded.url`, imageUrl: sql`excluded.image_url`, priceAud: sql`excluded.price_aud`, originalPriceAud: sql`excluded.original_price_aud`,
            inStock: sql`excluded.in_stock`, inventoryQuantity: sql`excluded.inventory_quantity`, preorder: sql`excluded.preorder`,
            sourceData: sql`excluded.source_data`, observedAt: sql`now()` },
        });
      }
    });
    log.info({ storeId, listings: observations.length, matched: observations.filter((x) => x.productId).length }, "Sealed scrape complete");
  });
  if (!ran) log.warn({ storeId }, "Sealed scrape already running");
}

function sealedPriority(store: ReturnType<typeof sealedStores>[number]): number {
  if (store.sealedMarketplace) return 3;
  if (store.sealedShopify) return 0;
  if (store.sealedWooCommerce) return 1;
  return 2;
}

export async function scrapeAllSealed(): Promise<{ attempted: number; succeeded: number }> {
  let attempted = 0;
  let succeeded = 0;
  // Fast Shopify/WooCommerce sources go first so the public page repopulates
  // quickly; the large Game Locker marketplace scrape runs last.
  const stores = [...sealedStores()].sort((a, b) => sealedPriority(a) - sealedPriority(b));
  for (const store of stores) {
    attempted++;
    try {
      await scrapeSealedStore(store.id);
      succeeded++;
    } catch (err) {
      log.error({ err, store: store.id }, "Sealed scrape failed; previous observations retained");
    }
  }
  await refreshInventorySnapshot().catch((err) => log.error({ err }, "Inventory snapshot refresh failed after sealed scan"));
  if (attempted > 0 && succeeded === 0) {
    throw new Error("Sealed scrape failed for every store; previous observations retained");
  }
  return { attempted, succeeded };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const scan = process.argv[2]
    ? scrapeSealedStore(process.argv[2]).then(() =>
      refreshInventorySnapshot().catch((err) => log.error({ err }, "Inventory snapshot refresh failed after sealed scan")))
    : scrapeAllSealed();
  scan.then(() => process.exit(0)).catch((err) => { log.error({ err }, "Sealed scrape failed"); process.exit(1); });
}
