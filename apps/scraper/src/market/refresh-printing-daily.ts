import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";
import { PRINTING_DAILY_RETENTION_DAYS } from "../lib/config.js";
import { logger } from "../lib/logger.js";

/**
 * Roll up one date at a time, so recorded_at partition pruning bounds the raw
 * reads. The first scheduled refresh begins with yesterday/today, not the full table.
 * Subsequent runs resume from the newest summary and revisit the last day to
 * include late stores. An explicit days option is for a deliberate bounded backfill.
 */
export async function refreshPrintingDaily({ days }: { days?: number } = {}): Promise<void> {
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > PRINTING_DAILY_RETENTION_DAYS)) {
    throw new Error(`Backfill days must be between 1 and ${PRINTING_DAILY_RETENTION_DAYS}`);
  }
  const dates = await db.execute<{ date: string }>(sql`
    SELECT day::date::text AS date
    FROM generate_series(
      GREATEST(CURRENT_DATE - ${PRINTING_DAILY_RETENTION_DAYS - 1}::int,
        CASE WHEN ${days ?? null}::int IS NOT NULL THEN CURRENT_DATE - (${days ?? 1}::int - 1)
        ELSE COALESCE((SELECT MAX(recorded_at) FROM printing_price_daily), CURRENT_DATE) - 1 END),
      CURRENT_DATE, INTERVAL '1 day') AS day
  `);
  for (const { date } of dates) {
    await db.transaction(async (tx) => {
      // A second scheduled/manual worker skips a date already being refreshed.
      const [lock] = await tx.execute<{ acquired: boolean }>(sql`
        SELECT pg_try_advisory_xact_lock(hashtext('printing_price_daily'), hashtext(${date})) AS acquired
      `);
      if (!lock.acquired) return;
      await tx.execute(sql`
        INSERT INTO printing_price_daily (printing_id, recorded_at, min_price)
        SELECT printing_id, recorded_at, MIN(price_aud::numeric)
        FROM price_history
        WHERE recorded_at = ${date}::date AND price_type = 'sell'
        GROUP BY printing_id, recorded_at
        ON CONFLICT (printing_id, recorded_at) DO UPDATE SET min_price = EXCLUDED.min_price
      `);
    });
    logger.info({ date }, "Printing daily prices refreshed");
  }
  await db.execute(sql`
    DELETE FROM printing_price_daily
    WHERE recorded_at < CURRENT_DATE - ${PRINTING_DAILY_RETENTION_DAYS - 1}::int
  `);
}
