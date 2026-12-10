/**
 * card_listings — store_prices, physically ordered by card (schema.ts, migration 0020).
 *
 * The web app reads every listing by card: search, the card page, the optimiser, import and the
 * printing picker. store_prices is written store by store, so one card's listings are scattered
 * across ~36 pages, and on the ~40 IOPS disks, cold after every rewrite, a broad search paid one
 * seek per page ("dragon": 6.8k pages). In card order the same read is ~600 contiguous pages.
 *
 * Two maintenance paths:
 *
 *  - `rebuildCardListings()` replaces the whole table and swaps it in. This is the recovery
 *    mechanism and the right answer for a very large change set.
 *  - `refreshCardListingsForCards()` deletes and re-inserts only the affected cards, in card
 *    order. An incremental Game Locker run touches a few thousand cards, and rebuilding a
 *    400MB table for that is the work this change exists to avoid.
 *
 * The incremental path re-inserts a card's rows in the same order as a full rebuild, and a
 * card's rows are contiguous, so Postgres reuses the space the delete just freed rather than
 * scattering them. A full rebuild remains the way to undo scatter from any other cause.
 *
 * `suppressed` is computed here rather than by each reader: a marketplace seller that is the same
 * retailer we already scrape directly would otherwise appear twice on every card page and in every
 * "N stores from $X". Computing it once means the precedence rule lives in one place and every
 * consumer only needs `WHERE NOT suppressed`.
 */

import { sql, type SQL } from "drizzle-orm";
import { db } from "../lib/db.js";
import { CARD_LISTINGS_INCREMENTAL_MAX_CARDS } from "../lib/config.js";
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
 * The listing projection, shared by the full rebuild and the incremental refresh so the
 * two can never disagree about `suppressed` or `retailer_key`.
 */
const listingSelect = (predicate: SQL) => sql`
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
  WHERE ${predicate}
`;

const LISTING_COLUMN_ORDER = `card_id, id, printing_id, store_id, seller_id, seller_name,
  suppressed, retailer_key, price_aud, shipping_aud, price_type, condition, in_stock, url, scraped_at`;

/**
 * Rebuilds card_listings from store_prices and swaps it in.
 *
 * One transaction. It builds `card_listings_next` (an ordered INSERT, then the index and
 * statistics) while readers keep using the current table, then swaps the two by renaming. The
 * rename needs an exclusive lock, so it runs with a short lock_timeout in a savepoint and retries:
 * a long-running search must not leave every new reader queued behind the swap.
 *
 * Never throws. If the rebuild fails, the transaction rolls back (`_next` goes with it) and the
 * previous copy keeps serving, just stale.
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
        ${listingSelect(sql`true`)}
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

/**
 * Refresh the listings for a bounded set of cards, in card order.
 *
 * Deletion and re-insertion happen in one transaction, so a reader never sees a
 * card with half its listings. Never throws: on failure the previous rows remain,
 * which is stale rather than wrong.
 *
 * The caller is responsible for including every affected card — the new printing
 * *and* any printing/card the offer moved away from, plus cards whose offer was
 * removed. Publishing only the new identity would leave a stale row behind and
 * keep a removed cheapest offer visible.
 */
export async function refreshCardListingsForCards(
  cardIds: readonly string[],
  reason: string,
): Promise<void> {
  if (cardIds.length === 0) return;
  if (cardIds.length > CARD_LISTINGS_INCREMENTAL_MAX_CARDS) {
    await rebuildCardListings(reason);
    return;
  }
  const started = Date.now();
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${REBUILD_LOCK})`);
      await tx.execute(sql`SET LOCAL work_mem = '128MB'`);
      const ids = sql`ARRAY[${sql.join(cardIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
      const removed = await tx.execute(sql`
        DELETE FROM card_listings WHERE card_id = ANY(${ids})
      `);
      const inserted = await tx.execute(sql`
        INSERT INTO card_listings (${sql.raw(LISTING_COLUMN_ORDER)})
        ${listingSelect(sql`p.card_id = ANY(${ids})`)}
        ORDER BY p.card_id, sp.printing_id, sp.id
      `);
      log.info(
        {
          cards: cardIds.length, removed: removed.count ?? 0, inserted: inserted.count ?? 0,
          duration_ms: Date.now() - started, reason,
        },
        "Refreshed card_listings for affected cards",
      );
    });
  } catch (err) {
    log.error(
      { err, cards: cardIds.length, duration_ms: Date.now() - started, reason },
      "Incremental card_listings refresh failed — the site keeps reading the previous rows",
    );
  }
}

/**
 * Publish derived listings for a change set: incremental when bounded, full rebuild
 * when not.
 *
 * The threshold is about cost and clustering, not correctness: deleting and
 * re-inserting a large share of the table scatters it and costs more than one
 * ordered rebuild, which is the whole reason the ordered table exists.
 */
export async function publishCardListings(cardIds: readonly string[], reason: string): Promise<void> {
  if (cardIds.length === 0) {
    log.debug({ reason }, "No cards changed — card_listings left untouched");
    return;
  }
  if (cardIds.length > CARD_LISTINGS_INCREMENTAL_MAX_CARDS) {
    log.info({ cards: cardIds.length, reason }, "Change set too large for incremental listings — rebuilding");
    await rebuildCardListings(reason);
    return;
  }
  await refreshCardListingsForCards(cardIds, reason);
}
