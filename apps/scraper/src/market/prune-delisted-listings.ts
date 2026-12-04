import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";
import { DELISTED_LISTING_RETENTION_DAYS } from "../lib/config.js";
import { rebuildCardListings } from "./card-listings.js";
import { logger } from "../lib/logger.js";

/** Also expires old offers at disabled stores or stores whose scrapes keep failing. */
export async function pruneDelistedListings(): Promise<void> {
  const result = await db.execute(sql`
    DELETE FROM store_prices WHERE NOT in_stock
      AND scraped_at < CURRENT_TIMESTAMP - ${DELISTED_LISTING_RETENTION_DAYS}::int * INTERVAL '1 day'
  `);
  if ((result.count ?? 0) > 0) await rebuildCardListings("delisted-expiry");
  logger.info({ pruned: result.count ?? 0 }, "Expired delisted offers removed");
}
