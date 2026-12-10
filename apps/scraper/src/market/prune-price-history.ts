import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";
import { PRICE_HISTORY_RETENTION_DAYS } from "../lib/config.js";
import { logger } from "../lib/logger.js";

/**
 * Delete raw price_history past the retention window.
 *
 * price_history is the only unbounded table: one row per in-stock offer per day is
 * ~1.0–1.5M rows (~200MB including indexes) daily, which fills a 20GB disk in weeks.
 * The site reads derived tables (`set_card_daily`, `printing_price_daily`,
 * `market_daily`) that are refreshed from here and retained longer, so the raw rows
 * are only needed long enough to build those summaries and repair them.
 *
 * Deleted in bounded batches. One statement covering ~30M rows would hold locks and
 * write a WAL segment per page while the rest of the box waits behind it on disks
 * that do ~40 IOPS; a batch commits, releases, and lets autovacuum reclaim as it
 * goes. The partition is pruned to the months involved, and each batch is driven by
 * `price_history_recorded_at_idx`.
 */
export async function prunePriceHistory({
  retentionDays = PRICE_HISTORY_RETENTION_DAYS,
  batchSize = 100_000,
}: { retentionDays?: number; batchSize?: number } = {}): Promise<number> {
  const cutoff = sql`CURRENT_DATE - ${retentionDays}::int`;
  let total = 0;

  for (;;) {
    const result = await db.execute(sql`
      DELETE FROM price_history
      WHERE (printing_id, store_id, price_type, recorded_at) IN (
        SELECT printing_id, store_id, price_type, recorded_at
        FROM price_history
        WHERE recorded_at < ${cutoff}
        LIMIT ${batchSize}
      )
    `);
    const deleted = result.count ?? 0;
    total += deleted;
    if (deleted < batchSize) break;
  }

  if (total > 0) {
    logger.info({ pruned: total, retention_days: retentionDays }, "Expired price history removed");
  }
  return total;
}
