import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { db, schema } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { VERIFIED_STORE_ALIASES, buildSealedMatcher, type SealedMatcher } from "./matching.js";

const log = logger.child({ component: "sealed-rematch" });

const BATCH = 500;

/**
 * Re-run sealed matching over every stored observation.
 *
 * A scrape re-matches each title it observes, so this exists to apply an improved matcher
 * immediately instead of waiting for each retailer's next crawl. It writes the matcher's
 * current answer for every row, including clearing a match the matcher no longer supports:
 * leaving a stale id behind would keep publishing a price under the wrong product. Only
 * rows whose answer actually changes are written.
 */
export async function rematchSealedListings(): Promise<{ scanned: number; matched: number; changed: number }> {
  const catalogue = await db.select({
    id: schema.sealedProducts.id,
    name: schema.sealedProducts.name,
    category: schema.sealedProducts.category,
  }).from(schema.sealedProducts);
  const rows = await db.select({
    storeId: schema.sealedListings.storeId,
    sourceKey: schema.sealedListings.sourceKey,
    title: schema.sealedListings.title,
    variantTitle: schema.sealedListings.variantTitle,
    productId: schema.sealedListings.productId,
  }).from(schema.sealedListings);
  // One index serves every store without verified store-specific wording; building one
  // per store would hold dozens of copies of the same 4,380-product index at once.
  const shared = buildSealedMatcher(catalogue);
  const storeMatchers = new Map<string, SealedMatcher>();
  const changes: Array<{ storeId: string; sourceKey: string; productId: string | null }> = [];
  let matched = 0;
  for (const row of rows) {
    let matcher = storeMatchers.get(row.storeId);
    if (!matcher) {
      matcher = VERIFIED_STORE_ALIASES[row.storeId]?.length ? buildSealedMatcher(catalogue, { storeId: row.storeId }) : shared;
      storeMatchers.set(row.storeId, matcher);
    }
    const productId = matcher.match(row.title, row.variantTitle);
    if (productId) matched += 1;
    if (productId !== row.productId) changes.push({ storeId: row.storeId, sourceKey: row.sourceKey, productId });
  }
  for (let i = 0; i < changes.length; i += BATCH) {
    const values = changes.slice(i, i + BATCH).map((row) => sql`(${row.storeId}::text, ${row.sourceKey}::text, ${row.productId}::text)`);
    await db.execute(sql`
      UPDATE sealed_listings AS listing
      SET product_id = value.product_id
      FROM (VALUES ${sql.join(values, sql`, `)}) AS value(store_id, source_key, product_id)
      WHERE listing.store_id = value.store_id AND listing.source_key = value.source_key
        AND listing.product_id IS DISTINCT FROM value.product_id
    `);
  }
  const result = { scanned: rows.length, matched, changed: changes.length };
  log.info(result, "Sealed observations re-matched");
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  rematchSealedListings().then(() => process.exit(0)).catch((err) => {
    log.error({ err }, "Sealed re-match failed");
    process.exit(1);
  });
}
