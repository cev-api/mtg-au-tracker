/**
 * Landing-page inventory totals, persisted from the last completed scan.
 *
 * The hero line used to aggregate live rows with a 72-hour freshness cutoff, so a
 * failed or missed scan quietly shrank the displayed stock, and a crawl publishing
 * checkpoints moved it mid-run. Here the completed-scan result is written once a
 * pass finishes and the web app reads only that row: it does not decay with time,
 * rises or falls only when a completed scan sees different stock or sources, and
 * is deferred while another source crawl is still in progress.
 */
import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { STORE_REGISTRY, sealedStores } from "../stores/stores.config.js";

const log = logger.child({ component: "inventory-snapshot" });

export type InventorySnapshot = {
  offerCount: number;
  retailerCount: number;
  sealedOfferCount: number;
  sealedRetailerCount: number;
  currentOfferCount: number;
  currentRetailerCount: number;
  uniqueCardCount: number;
};

/** Singles sources currently configured to scrape; paused or removed stores are not counted. */
function activeSinglesStoreIds(): string[] {
  return STORE_REGISTRY
    .filter((store) => store.scraperEnabled && !store.singlesScrapingDisabled)
    .map((store) => store.id);
}

function textArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`;
}

export async function refreshInventorySnapshot(
  { deferWhileActive = true }: { deferWhileActive?: boolean } = {},
): Promise<InventorySnapshot | null> {
  // A crawl still staging (in this process or another one) must not contribute a
  // half-collected inventory. The pass that finishes last writes the snapshot.
  // Startup seeding passes deferWhileActive: false so the first deploy has a
  // stored baseline immediately instead of showing the live fallback.
  const [active] = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count
    FROM scrape_runs
    WHERE status IN ('staging', 'staged')
      AND started_at > now() - INTERVAL '8 hours'
  `);
  if (deferWhileActive && (active?.count ?? 0) > 0) {
    log.info({ in_progress: active.count }, "Inventory snapshot deferred while a scrape is in progress");
    return null;
  }

  const singlesIds = textArray(activeSinglesStoreIds());
  const sealedIds = textArray(sealedStores().map((store) => store.id));
  const [[singles], [sealed], [stores], [cards]] = await Promise.all([
    db.execute<{ offer_count: number; retailer_count: number }>(sql`
      SELECT COUNT(*)::int AS offer_count, COUNT(DISTINCT l.retailer_key)::int AS retailer_count
      FROM card_listings l JOIN stores s ON s.id = l.store_id
      WHERE l.in_stock AND l.price_type = 'sell' AND NOT l.suppressed
        AND s.scraper_enabled
        AND l.store_id = ANY(${singlesIds})
    `),
    db.execute<{ offer_count: number; retailer_count: number }>(sql`
      SELECT COUNT(*)::int AS offer_count, COUNT(DISTINCT l.store_id)::int AS retailer_count
      FROM sealed_listings l
      WHERE l.in_stock AND l.product_id IS NOT NULL
        AND l.store_id = ANY(${sealedIds})
    `),
    db.execute<{ count: number }>(sql`
      SELECT COUNT(*)::int AS count FROM (
        SELECT l.store_id AS id FROM card_listings l JOIN stores s ON s.id = l.store_id
        WHERE l.in_stock AND l.price_type = 'sell' AND NOT l.suppressed
          AND s.scraper_enabled
          AND l.store_id = ANY(${singlesIds})
        UNION
        SELECT l.store_id AS id FROM sealed_listings l
        WHERE l.in_stock AND l.product_id IS NOT NULL
          AND l.store_id = ANY(${sealedIds})
      ) u WHERE u.id <> 'ebay_au'
    `),
    db.execute<{ count: number }>(sql`
      SELECT COUNT(DISTINCT p.card_id)::int AS count
      FROM card_listings l
      JOIN stores s ON s.id = l.store_id
      JOIN printings p ON p.id = l.printing_id
      WHERE l.in_stock AND l.price_type = 'sell' AND NOT l.suppressed
        AND s.scraper_enabled
        AND l.store_id = ANY(${singlesIds})
    `),
  ]);

  const snapshot: InventorySnapshot = {
    offerCount: singles?.offer_count ?? 0,
    retailerCount: singles?.retailer_count ?? 0,
    sealedOfferCount: sealed?.offer_count ?? 0,
    sealedRetailerCount: sealed?.retailer_count ?? 0,
    currentOfferCount: (singles?.offer_count ?? 0) + (sealed?.offer_count ?? 0),
    currentRetailerCount: stores?.count ?? 0,
    uniqueCardCount: cards?.count ?? 0,
  };

  await db.execute(sql`
    INSERT INTO inventory_snapshot (
      id, offer_count, retailer_count, sealed_offer_count, sealed_retailer_count,
      current_offer_count, current_retailer_count, unique_card_count, computed_at
    )
    VALUES (
      1, ${snapshot.offerCount}, ${snapshot.retailerCount}, ${snapshot.sealedOfferCount},
      ${snapshot.sealedRetailerCount}, ${snapshot.currentOfferCount}, ${snapshot.currentRetailerCount},
      ${snapshot.uniqueCardCount}, now()
    )
    ON CONFLICT (id) DO UPDATE SET
      offer_count = excluded.offer_count,
      retailer_count = excluded.retailer_count,
      sealed_offer_count = excluded.sealed_offer_count,
      sealed_retailer_count = excluded.sealed_retailer_count,
      current_offer_count = excluded.current_offer_count,
      current_retailer_count = excluded.current_retailer_count,
      unique_card_count = excluded.unique_card_count,
      computed_at = now()
    WHERE inventory_snapshot.offer_count IS DISTINCT FROM excluded.offer_count
       OR inventory_snapshot.retailer_count IS DISTINCT FROM excluded.retailer_count
       OR inventory_snapshot.sealed_offer_count IS DISTINCT FROM excluded.sealed_offer_count
       OR inventory_snapshot.sealed_retailer_count IS DISTINCT FROM excluded.sealed_retailer_count
       OR inventory_snapshot.current_offer_count IS DISTINCT FROM excluded.current_offer_count
       OR inventory_snapshot.current_retailer_count IS DISTINCT FROM excluded.current_retailer_count
       OR inventory_snapshot.unique_card_count IS DISTINCT FROM excluded.unique_card_count
  `);

  log.info(snapshot, "Inventory snapshot refreshed");
  return snapshot;
}