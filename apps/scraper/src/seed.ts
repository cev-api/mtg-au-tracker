/**
 * Seed the stores table from STORE_REGISTRY (stores.config.ts), and the verified
 * marketplace→retailer links from marketplace-sellers.config.ts.
 *
 * Safe to re-run — upserts by id, updating name/baseUrl/scraperEnabled/flatShippingAud
 * if the row already exists. This means re-running seed will pick up any changes there.
 *
 * Run with: docker compose run --rm dev pnpm --filter @mtg-au/scraper seed
 */

import { fileURLToPath } from "url";
import { sql } from "drizzle-orm";
import { db, schema } from "./lib/db.js";
import { logger } from "./lib/logger.js";
import { STORE_REGISTRY } from "./stores/stores.config.js";
import { VERIFIED_SELLER_LINKS } from "./stores/marketplace-sellers.config.js";

const log = logger.child({ component: "seed" });

export async function seedStores(): Promise<void> {
  log.info("Seeding stores");

  const rows = STORE_REGISTRY.map((s) => ({
    id: s.id,
    name: s.name,
    baseUrl: s.baseUrl,
    scraperEnabled: s.scraperEnabled,
    logoUrl: s.logoUrl,
    flatShippingAud: s.flatShippingAud === null ? null : s.flatShippingAud.toFixed(2),
    sealedShippingAud: s.sealedShippingAud == null ? null : s.sealedShippingAud.toFixed(2),
    sealedFreeShippingThresholdAud: s.sealedFreeShippingThresholdAud == null ? null : s.sealedFreeShippingThresholdAud.toFixed(2),
    isMarketplace: s.marketplace === true,
  }));

  await db
    .insert(schema.stores)
    .values(rows)
    .onConflictDoUpdate({
      target: schema.stores.id,
      set: {
        name: sql`excluded.name`,
        baseUrl: sql`excluded.base_url`,
        scraperEnabled: sql`excluded.scraper_enabled`,
        logoUrl: sql`excluded.logo_url`,
        flatShippingAud: sql`excluded.flat_shipping_aud`,
        sealedShippingAud: sql`excluded.sealed_shipping_aud`,
        sealedFreeShippingThresholdAud: sql`excluded.sealed_free_shipping_threshold_aud`,
        isMarketplace: sql`excluded.is_marketplace`,
      },
    });

  log.info({ count: rows.length }, "Stores upserted");

  // The verified links are reference data, not scrape output: seeded here so a
  // fresh database has the precedence rules before the first marketplace run,
  // and the sellers' first_seen_at stays put across re-seeds.
  if (VERIFIED_SELLER_LINKS.length > 0) {
    await db
      .insert(schema.marketplaceSellers)
      .values(
        VERIFIED_SELLER_LINKS.map((link) => ({
          marketplaceStoreId: link.marketplaceStoreId,
          sellerId: link.sellerId,
          sellerName: link.sellerName,
          linkedStoreId: link.linkedStoreId,
          linkEvidence: link.evidence,
        })),
      )
      .onConflictDoUpdate({
        target: [schema.marketplaceSellers.marketplaceStoreId, schema.marketplaceSellers.sellerId],
        set: {
          sellerName: sql`excluded.seller_name`,
          linkedStoreId: sql`excluded.linked_store_id`,
          linkEvidence: sql`excluded.link_evidence`,
        },
      });
    log.info({ count: VERIFIED_SELLER_LINKS.length }, "Verified marketplace seller links upserted");
  }
}

async function main() {
  await seedStores();
  process.exit(0);
}

// Only run when invoked directly (pnpm --filter @mtg-au/scraper seed),
// not when seedStores() is imported by run-all.ts or index.ts.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    log.fatal({ err }, "Seed failed");
    process.exit(1);
  });
}
