/**
 * card_listings — store_prices, physically ordered by card (schema.ts, migration 0020).
 *
 * The web app reads every listing by card: search, the card page, the optimiser, import and the
 * printing picker. store_prices is written store by store, so one card's listings are scattered
 * across ~36 pages, and on the ~40 IOPS disks, cold after every rewrite, a broad search paid one
 * seek per page ("dragon": 6.8k pages). In card order the same read is ~600 contiguous pages.
 *
 * The table is rebuilt wholesale and swapped in, never updated in place. An in-place DELETE +
 * INSERT would leave the new rows in whatever free space the old ones left, which is exactly the
 * scatter this exists to undo.
 *
 * `suppressed` is computed here rather than by each reader: a marketplace seller that is the same
 * retailer we already scrape directly would otherwise appear twice on every card page and in every
 * "N stores from $X". Computing it once in the rebuild means the precedence rule lives in one
 * place and every consumer only needs `WHERE NOT suppressed`.
 */

import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";
import { logger } from "../lib/logger.js";

const log = logger.child({ component: "card-listings" });

/** pg advisory lock key: one rebuild at a time across the cron, run-store.ts and the eBay import. */
const REBUILD_LOCK = 724_001;
const SWAP_ATTEMPTS = 5;

function isLockTimeout(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return (e?.code ?? e?.cause?.code) === "55P03"; // lock_not_available
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Rebuilds card_listings from store_prices and swaps it in.
 *
 * One transaction. It builds `card_listings_next` (an ordered INSERT, then the index and
 * statistics) while readers keep using the current table, then swaps the two by renaming. The
 * rename needs an exclusive lock, so it runs with a short lock_timeout in a savepoint and retries:
 * a long-running search must not leave every new reader queued behind the swap.
 *
 * Never throws. If the rebuild fails, the transaction rolls back (`_next` goes with it) and the
 * previous copy keeps serving, just stale. Same rule as refreshCardPrices(): the prices themselves
 * are already committed in store_prices.
 */
export async function rebuildCardListings(reason: string): Promise<void> {
  const started = Date.now();
  try {
    const rows = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${REBUILD_LOCK})`);
      // The sort is ~250MB; keep it in memory, off the slow disk.
      await tx.execute(sql`SET LOCAL work_mem = '256MB'`);
      await tx.execute(sql`DROP TABLE IF EXISTS card_listings_next`);
      // CREATE TABLE AS, not CREATE + INSERT: it writes pages strictly in sort order. An INSERT
      // backfills a later, smaller row into the tail of an earlier page (measured: ~1 stray per 20
      // pages), and runs about twice as slow (3.1s vs 6–7s on the dev DB).
      const inserted = await tx.execute(sql`
        CREATE TABLE card_listings_next AS
        SELECT p.card_id, sp.id, sp.printing_id, sp.store_id,
               sp.seller_id, sp.seller_name,
               -- A marketplace seller that is the same retailer we already scrape
               -- directly must not be counted twice. The direct row wins; the
               -- marketplace copy is suppressed only for printings the direct
               -- scrape actually has in stock, so it still supplements a gap.
               EXISTS (
                 SELECT 1
                 FROM store_prices direct
                 JOIN marketplace_sellers ms
                   ON ms.marketplace_store_id = sp.store_id
                  AND ms.seller_id = sp.seller_id
                 WHERE sp.seller_id IS NOT NULL
                   AND direct.store_id = ms.linked_store_id
                   AND direct.printing_id = sp.printing_id
                   AND direct.price_type = sp.price_type
                   AND direct.condition IS NOT DISTINCT FROM sp.condition
                   AND direct.in_stock
               ) AS suppressed,
               -- One identity per retailer, whichever route the offer came from,
               -- so "N stores from $X" counts a retailer once.
               CASE
                 WHEN sp.seller_id IS NULL THEN 'store:' || sp.store_id
                 WHEN ms.linked_store_id IS NOT NULL THEN 'store:' || ms.linked_store_id
                 ELSE 'seller:' || sp.store_id || ':' || sp.seller_id
               END AS retailer_key,
               sp.price_aud, sp.shipping_aud,
               sp.price_type, sp.condition, sp.in_stock, sp.url, sp.scraped_at
        FROM store_prices sp
        JOIN printings p ON p.id = sp.printing_id
        LEFT JOIN marketplace_sellers ms
          ON ms.marketplace_store_id = sp.store_id AND ms.seller_id = sp.seller_id
        ORDER BY p.card_id, sp.printing_id, sp.id
      `);
      // CREATE TABLE AS drops NOT NULL; restore it (one scan) so the table matches schema.ts.
      await tx.execute(sql`
        ALTER TABLE card_listings_next
          ALTER COLUMN card_id SET NOT NULL, ALTER COLUMN id SET NOT NULL,
          ALTER COLUMN printing_id SET NOT NULL, ALTER COLUMN store_id SET NOT NULL,
          ALTER COLUMN price_aud SET NOT NULL, ALTER COLUMN price_type SET NOT NULL,
          ALTER COLUMN in_stock SET NOT NULL, ALTER COLUMN suppressed SET NOT NULL,
          ALTER COLUMN retailer_key SET NOT NULL, ALTER COLUMN scraped_at SET NOT NULL
      `);
      // After the fill: one index build is far cheaper than maintaining it row by row.
      await tx.execute(sql`CREATE INDEX card_listings_next_card_printing_idx ON card_listings_next (card_id, printing_id)`);
      await tx.execute(sql`ANALYZE card_listings_next`);

      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      for (let attempt = 1; ; attempt++) {
        try {
          await tx.transaction(async (swap) => {
            await swap.execute(sql`ALTER TABLE card_listings RENAME TO card_listings_old`);
            await swap.execute(sql`ALTER INDEX card_listings_card_printing_idx RENAME TO card_listings_old_card_printing_idx`);
            await swap.execute(sql`ALTER TABLE card_listings_next RENAME TO card_listings`);
            await swap.execute(sql`ALTER INDEX card_listings_next_card_printing_idx RENAME TO card_listings_card_printing_idx`);
          });
          break;
        } catch (err) {
          if (!isLockTimeout(err) || attempt >= SWAP_ATTEMPTS) throw err;
          log.warn({ attempt, reason }, "card_listings swap waited on a running query — retrying");
          await sleep(attempt * 1000);
        }
      }
      await tx.execute(sql`DROP TABLE card_listings_old`);
      return inserted.count ?? 0;
    });
    log.info({ rows, duration_ms: Date.now() - started, reason }, "Rebuilt card_listings");
  } catch (err) {
    log.error(
      { err, duration_ms: Date.now() - started, reason },
      "card_listings rebuild failed — the site keeps reading the previous copy until the next rebuild",
    );
  }
}
