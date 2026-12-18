/**
 * Durable scrape staging and short publication.
 *
 * ## Why retrieval and publication are separate
 *
 * The crawler used to run inside the publication transaction. A four-hour Game
 * Locker crawl therefore held a transaction — its locks, its uncommitted rows and
 * its WAL — open for four hours, and any failure (a challenge, a dropped
 * connection, a restart) discarded every page it had already fetched.
 *
 * Now:
 *
 *  1. `beginStagedRun` records the run and clears its predecessor's diagnostics.
 *  2. The crawl matches listings and writes them to `scrape_stage_offers` in
 *     bounded, committed batches. Each page's observation is committed in the same
 *     short transaction that stages its offers, so retrieval state never runs ahead
 *     of data.
 *  3. `completeStagedRun` records the run's counters and completeness.
 *  4. `publishStagedRun` is one short transaction that reconciles the whole run's
 *     stage into `store_prices`, records offer history and returns the affected
 *     cards. It deletes the stage in the same transaction that publishes it.
 *
 * ## Crash behaviour
 *
 * | Crash point | What survives | What happens next |
 * | --- | --- | --- |
 * | mid-crawl | every staged batch; page state for those pages | `publishOutstandingRuns` publishes them, then a new run continues |
 * | after staging, before publication | the whole stage | recovered and published before any new work |
 * | during publication | nothing (rolled back); stage intact | recovered and retried |
 * | after publication | published rows; stage gone | nothing to recover |
 *
 * Publication is idempotent: the stage is removed in the publishing transaction,
 * `store_prices` is upserted on its offer key, and `offer_events` is unique on
 * (run_id, offer_key, event_type).
 *
 * ## What staging is *not*
 *
 * Staged rows are never read by the web app — only `store_prices` and
 * `card_listings` are. A partially fetched catalogue therefore cannot look like
 * published inventory, and a source that fails before publication keeps exactly
 * the prices it had before.
 */

import { randomUUID } from "node:crypto";
import { audCents } from "@mtg-au/shared";
import { sql, type SQL } from "drizzle-orm";
import { db } from "./db.js";
import { DELISTED_LISTING_RETENTION_DAYS, STAGE_MAX_AGE_HOURS } from "./config.js";
import { logger } from "./logger.js";
import { matchRate, todayISO } from "./utils.js";
import { observeOffers } from "../market/offer-observations.js";
import {
  persistPageObservations,
  type PageObservation,
  type PageScheduleConfig,
} from "./page-state.js";

const log = logger.child({ component: "scrape-stage" });

export interface StagedOffer {
  printingId: string;
  storeId: string;
  sellerId?: string | null;
  sellerName?: string | null;
  priceAud: string;
  shippingAud?: string | null;
  priceType: string;
  condition: string | null;
  inStock: boolean;
  url?: string | null;
  inventoryQuantity?: number | null;
  variantId?: number | null;
  stockQty?: number | null;
  originalPrice?: string | null;
  sourceMetadata: unknown;
  /** Publisher-side identity: variant id, else product id, else URL. */
  offerIdentity: string;
}

export interface StageCounters {
  total: number;
  matched: number;
  unmatched: number;
  durationMs: number;
  crawlComplete: boolean;
  budgetExhausted: boolean;
  /** The source positively verified an empty catalogue; the only state that may delist. */
  verifiedEmpty: boolean;
  reliable: boolean;
  /** Health/shrink sanity for verified pages, even when the crawl was partial. */
  pagesReliable: boolean;
  httpRequests: number;
  httpRequestsSkipped: number;
  targetsDiscovered: number | null;
  targetsVerified: number | null;
  targetsSkipped: number | null;
  targetsOverdue: number | null;
  matchCacheHits: number;
  matchCacheMisses: number;
  unmatchedReasons: Record<string, number>;
  cacheLoadMs: number | null;
  cachePersistMs: number | null;
}

export interface PublicationSummary {
  runId: string;
  storeId: string;
  mode: string;
  reliable: boolean;
  total: number;
  matched: number;
  unmatched: number;
  offersInserted: number;
  offersReverified: number;
  /** Re-verified offers whose price, availability or quantity did not move. */
  offersUnchanged: number;
  offersRemoved: number;
  /** Cards whose listings changed, including previous identities. */
  affectedCardIds: string[];
  /** False when there was nothing to publish (no offers and no verified pages). */
  published: boolean;
}

export interface CheckpointSummary {
  affectedCardIds: string[];
  offersUpserted: number;
}

/** Begin a run. Its diagnostics table is per-run, so the previous rows go now. */
export async function beginStagedRun(storeId: string, mode: "full" | "incremental"): Promise<string> {
  const runId = randomUUID();
  await db.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO scrape_runs(id, store_id, mode, status, stage_complete)
      VALUES (${runId}, ${storeId}, ${mode}, 'staging', false)`);
    if (["hoko_collectables", "urban_empire", "mayhem_collectables", "heretics_haven"].includes(storeId)) {
      await tx.execute(sql`INSERT INTO unmatched_card_archive(store_id, raw_name, raw_set_name, raw_price, source_url, reason, scraped_at)
        SELECT store_id, raw_name, raw_set_name, raw_price, source_url, reason, scraped_at
        FROM unmatched_cards WHERE store_id = ${storeId}`);
    }
    // Unmatched listings describe the run that produced them, not the published
    // catalogue. Clearing here (rather than during publication) means a crash
    // mid-crawl leaves the diagnostics it did collect.
    await tx.execute(sql`DELETE FROM unmatched_cards WHERE store_id = ${storeId}`);
  });
  return runId;
}

/**
 * Stage one batch of source offers. Bounded and committed on its own, so the most
 * a crash can lose is one batch of retrieval work.
 */
export async function stageOfferBatch(runId: string, storeId: string, offers: readonly StagedOffer[]): Promise<void> {
  if (offers.length === 0) return;
  for (let at = 0; at < offers.length; at += 1000) {
    const batch = dedupe(offers.slice(at, at + 1000));
    await db.execute(sql`
      INSERT INTO scrape_stage_offers(run_id, store_id, printing_id, seller_id, seller_name, price_aud,
        shipping_aud, price_type, condition, in_stock, url, inventory_quantity, variant_id, stock_qty,
        original_price, source_metadata, offer_identity)
      VALUES ${sql.join(batch.map((offer) => sql`(${runId}, ${storeId}, ${offer.printingId},
        ${offer.sellerId ?? null}, ${offer.sellerName ?? null}, ${offer.priceAud},
        ${offer.shippingAud ?? null}, ${offer.priceType}, ${offer.condition ?? null}, ${offer.inStock},
        ${offer.url ?? null}, ${offer.inventoryQuantity ?? null}, ${offer.variantId ?? null}, ${offer.stockQty ?? null},
        ${offer.originalPrice ?? null}, ${JSON.stringify(offer.sourceMetadata)}::jsonb, ${offer.offerIdentity})`), sql`, `)}
      ON CONFLICT(run_id, printing_id, price_type, (COALESCE(condition, '')), (COALESCE(seller_id, '')), offer_identity)
      DO UPDATE SET price_aud = excluded.price_aud, in_stock = excluded.in_stock,
        shipping_aud = excluded.shipping_aud, url = excluded.url,
        inventory_quantity = excluded.inventory_quantity, variant_id = excluded.variant_id,
        stock_qty = excluded.stock_qty, original_price = excluded.original_price,
        source_metadata = excluded.source_metadata
      WHERE (excluded.in_stock AND NOT scrape_stage_offers.in_stock)
        OR (excluded.in_stock = scrape_stage_offers.in_stock
            AND excluded.price_aud::numeric < scrape_stage_offers.price_aud::numeric)
    `);
  }
}

/** One offer per source identity: cheapest in-stock, matching the stage's own rule. */
function dedupe(offers: readonly StagedOffer[]): StagedOffer[] {
  const byKey = new Map<string, StagedOffer>();
  for (const offer of offers) {
    const key = JSON.stringify([
      offer.printingId, offer.priceType, offer.condition, offer.sellerId ?? "", offer.offerIdentity,
    ]);
    const prior = byKey.get(key);
    if (!prior || offer.inStock && !prior.inStock
      || offer.inStock === prior.inStock && audCents(offer.priceAud) < audCents(prior.priceAud)) {
      byKey.set(key, offer);
    }
  }
  return [...byKey.values()];
}

/**
 * Record a batch of page observations and advance retrieval state atomically.
 *
 * The same transaction stages the page keys used to scope delisting, so a page is
 * only ever "verified" when its offers are durable.
 */
export async function stagePageObservations(
  runId: string,
  storeId: string,
  observations: readonly PageObservation[],
  config: PageScheduleConfig,
): Promise<void> {
  if (observations.length === 0) return;
  await db.transaction(async (tx) => {
    for (let at = 0; at < observations.length; at += 1000) {
      const batch = observations.slice(at, at + 1000);
      await tx.execute(sql`
        INSERT INTO scrape_stage_pages(run_id, store_id, page_key, page_url, verified, retired)
        VALUES ${sql.join(batch.map((page) => sql`(${runId}, ${storeId}, ${page.pageKey},
          ${page.pageUrl}, ${page.verified}, ${page.retired === true})`), sql`, `)}
        ON CONFLICT(run_id, page_key) DO UPDATE SET
          verified = excluded.verified OR scrape_stage_pages.verified,
          retired = excluded.retired
      `);
    }
    await persistPageObservations(tx, storeId, observations, new Date(), config);
  });
}

/** Current-run unmatched listings, for review. Diagnostics only — never published. */
export async function stageUnmatched(
  storeId: string,
  rows: readonly {
    rawName: string; rawSetName: string | null; rawPrice: string | null;
    sourceUrl: string; reason: string;
  }[],
): Promise<void> {
  if (rows.length === 0) return;
  for (let at = 0; at < rows.length; at += 500) {
    const batch = rows.slice(at, at + 500);
    await db.execute(sql`
      INSERT INTO unmatched_cards(store_id, raw_name, raw_set_name, raw_price, source_url, reason)
      VALUES ${sql.join(batch.map((row) => sql`(${storeId}, ${row.rawName}, ${row.rawSetName},
        ${row.rawPrice}, ${row.sourceUrl}, ${row.reason})`), sql`, `)}
    `);
  }
}

/** Record that retrieval finished and its offers are durable. */
export async function completeStagedRun(runId: string, counters: StageCounters): Promise<void> {
  const staged = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM scrape_stage_offers WHERE run_id = ${runId}
  `);
  await db.execute(sql`
    UPDATE scrape_runs SET
      status = 'staged',
      stage_complete = true, stage_completed_at = clock_timestamp(), staged_offers = ${staged[0]?.count ?? 0},
      completed_at = clock_timestamp(), crawl_complete = ${counters.crawlComplete},
      budget_exhausted = ${counters.budgetExhausted}, reliable = ${counters.reliable},
      pages_reliable = ${counters.pagesReliable === true}, verified_empty = ${counters.verifiedEmpty === true},
      total = ${counters.total}, matched = ${counters.matched}, unmatched = ${counters.unmatched},
      matching_rate = ${matchRate(counters.matched, counters.total)},
      duration_ms = ${counters.durationMs},
      http_requests = ${counters.httpRequests}, http_requests_skipped = ${counters.httpRequestsSkipped},
      targets_discovered = ${counters.targetsDiscovered}, targets_verified = ${counters.targetsVerified},
      targets_skipped = ${counters.targetsSkipped}, targets_overdue = ${counters.targetsOverdue},
      match_cache_hits = ${counters.matchCacheHits}, match_cache_misses = ${counters.matchCacheMisses},
      unmatched_reasons = ${JSON.stringify(counters.unmatchedReasons)}::jsonb,
      cache_load_ms = ${counters.cacheLoadMs}, cache_persist_ms = ${counters.cachePersistMs}
    WHERE id = ${runId}
  `);
}

/**
 * Number of in-stock offers this run is allowed to compare against.
 *
 * A full crawl is measured against the whole store; an incremental crawl only
 * against the pages it is about to verify, because comparing 40k observed offers
 * to yesterday's 400k would fail the shrink guard every run and suppress every
 * change event. The scope comes from this run's staged pages, not a timestamp
 * window — a long crawl would otherwise fall outside a "recent" window.
 */
export async function previousInStockCount(
  storeId: string,
  runId: string,
  incremental: boolean,
): Promise<number> {
  const rows = await db.execute<{ count: number }>(incremental
    ? sql`SELECT count(*)::int AS count FROM store_prices old
          WHERE old.store_id = ${storeId} AND old.in_stock
            AND EXISTS (SELECT 1 FROM scrape_stage_pages p
              WHERE p.run_id = ${runId} AND p.page_url = old.url AND (p.verified OR p.retired))`
    : sql`SELECT count(*)::int AS count FROM store_prices WHERE store_id = ${storeId} AND in_stock`);
  return rows[0]?.count ?? 0;
}

/**
 * Publish one staged run in a short transaction.
 *
 * Everything that decides correctness happens here and only here: the public
 * offer reduction, the in-place reconcile, offer history, delisting within the
 * verified scope, retention and the affected-card set. The transaction's duration
 * is bounded by the stage size, not by how long the crawl took.
 */
export async function publishStagedRun(runId: string): Promise<PublicationSummary | null> {
  const started = Date.now();
  let summary: PublicationSummary | null = null;
  let affected: string[] = [];
  try {
    summary = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL work_mem = '128MB'`);

      const [run] = await tx.execute<{
        store_id: string; status: string; mode: string; reliable: boolean; crawl_complete: boolean;
        pages_reliable: boolean;
        total: number; matched: number; unmatched: number; published: boolean; verified_empty: boolean;
      }>(sql`SELECT store_id, status, mode, reliable, crawl_complete, pages_reliable,
                   total, matched, unmatched, published, verified_empty
             FROM scrape_runs WHERE id = ${runId} FOR UPDATE`);
      if (!run) return null;
      const storeId = run.store_id;
      // Serialise publication per source. The second key is the store so two
      // sources can publish concurrently; the crawl itself is already single-flight
      // through the per-source advisory lock.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('publish-source'), hashtext(${storeId}))`);

      const incremental = run.mode === "incremental";
      // A run recovered mid-crawl has no trustworthy completeness or match rate, so
      // it never infers disappearance. Offers it did stage are still published.
      const stagedComplete = run.status === "staged";
      const reliable = stagedComplete && run.reliable && run.crawl_complete;
      const pageDelistReliable = stagedComplete && run.pages_reliable;

      await tx.execute(sql`
        CREATE TEMP TABLE scraped_offer_input ON COMMIT DROP AS
        SELECT printing_id, store_id, seller_id, seller_name, price_aud, shipping_aud, price_type,
               condition, in_stock, url, inventory_quantity, variant_id, stock_qty, original_price, source_metadata
        FROM scrape_stage_offers WHERE run_id = ${runId}
      `);
      await tx.execute(sql`
        CREATE TEMP TABLE verified_pages(url text PRIMARY KEY) ON COMMIT DROP;
      `);
      await tx.execute(sql`
        INSERT INTO verified_pages(url)
        SELECT DISTINCT page_url FROM scrape_stage_pages
        WHERE run_id = ${runId} AND (verified OR retired)
        ON CONFLICT DO NOTHING
      `);
      // Which pages may retire their own missing offers. A retained retirement is
      // always authoritative; a fetched page is only authoritative when the page
      // completed AND the run's health/shrink sanity passed. A partially fetched
      // crawl still publishes and delists the pages it did verify.
      await tx.execute(sql`
        CREATE TEMP TABLE delistable_pages(url text PRIMARY KEY) ON COMMIT DROP
      `);
      if (stagedComplete) {
        await tx.execute(sql`
          INSERT INTO delistable_pages(url)
          SELECT DISTINCT page_url FROM scrape_stage_pages
          WHERE run_id = ${runId}
            AND (retired OR (verified AND ${pageDelistReliable}))
          ON CONFLICT DO NOTHING
        `);
      }
      await tx.execute(sql`
        CREATE TEMP TABLE affected_cards(card_id text PRIMARY KEY) ON COMMIT DROP
      `);

      const staged = await tx.execute<{ offers: number; pages: number }>(sql`
        SELECT (SELECT count(*)::int FROM scraped_offer_input) AS offers,
               (SELECT count(*)::int FROM verified_pages) AS pages
      `);
      const offers = staged[0]?.offers ?? 0;
      const pages = staged[0]?.pages ?? 0;
      if (offers === 0 && pages === 0 && !run.verified_empty) {
        // A duplicate publication call is a no-op, not a failure: the first call
        // already applied and cleared this run, so it must not be downgraded.
        if (run.published) return null;
        // Nothing was retrieved: keep the previous inventory untouched and do not
        // pretend the source was verified. A *verified empty* catalogue is different
        // and falls through: it is the one state allowed to delist everything.
        await tx.execute(sql`DELETE FROM scrape_stage_offers WHERE run_id = ${runId}`);
        await tx.execute(sql`DELETE FROM scrape_stage_pages WHERE run_id = ${runId}`);
        await tx.execute(sql`UPDATE scrape_runs SET status = 'failed', published = true,
          stage_complete = true, completed_at = COALESCE(completed_at, clock_timestamp())
          WHERE id = ${runId}`);
        return {
          runId, storeId, mode: run.mode, reliable: false,
          total: run.total, matched: run.matched, unmatched: run.unmatched,
          offersInserted: 0, offersReverified: 0, offersUnchanged: 0, offersRemoved: 0,
          affectedCardIds: [], published: false,
        } satisfies PublicationSummary;
      }

      await tx.execute(sql`
        CREATE TEMP TABLE scraped_public_offers ON COMMIT DROP AS
        SELECT DISTINCT ON (printing_id, price_type, condition, seller_id)
          printing_id, store_id, seller_id, seller_name, price_aud, shipping_aud, price_type, condition,
          in_stock, url, inventory_quantity, variant_id, stock_qty, original_price, source_metadata
        FROM scraped_offer_input
        ORDER BY printing_id, price_type, condition, seller_id, in_stock DESC, price_aud::numeric, url
      `);
      await tx.execute(sql`CREATE UNIQUE INDEX ON scraped_public_offers
        (printing_id, price_type, (COALESCE(condition,'')), (COALESCE(seller_id,'')))`);
      await tx.execute(sql`
        INSERT INTO affected_cards SELECT DISTINCT p.card_id
        FROM scraped_public_offers s JOIN printings p ON p.id = s.printing_id
        ON CONFLICT DO NOTHING
      `);

      const merged = await tx.execute<{ inserted: number; reverified: number }>(sql`
        WITH merged AS (
          INSERT INTO store_prices (printing_id, store_id, seller_id, seller_name, price_aud, shipping_aud,
            price_type, condition, in_stock, url, scraped_at, inventory_quantity, variant_id, stock_qty,
            original_price, source_metadata)
          SELECT s.printing_id, s.store_id, s.seller_id, s.seller_name, s.price_aud, s.shipping_aud,
            s.price_type, s.condition, s.in_stock, s.url, now(), s.inventory_quantity, s.variant_id, s.stock_qty,
            s.original_price,
            -- The finish belongs to the printing, not to what the source said. Recording
            -- it here makes the resolved finish auditable even when the adapter withheld
            -- one and the matcher inferred it, and on cache hits where no inference ran.
            COALESCE(s.source_metadata, '{}'::jsonb) || jsonb_build_object('finish', p.finish)
          FROM scraped_public_offers s
          JOIN printings p ON p.id = s.printing_id
          ON CONFLICT(printing_id, store_id, price_type, (COALESCE(condition, '')), (COALESCE(seller_id, '')))
          DO UPDATE SET price_aud = excluded.price_aud, in_stock = excluded.in_stock,
            seller_name = excluded.seller_name, shipping_aud = excluded.shipping_aud, url = excluded.url,
            scraped_at = excluded.scraped_at, inventory_quantity = excluded.inventory_quantity,
            variant_id = excluded.variant_id, stock_qty = excluded.stock_qty,
            original_price = excluded.original_price, source_metadata = excluded.source_metadata
          RETURNING (xmax = 0) AS inserted
        )
        SELECT count(*) FILTER (WHERE inserted)::int AS inserted,
               count(*) FILTER (WHERE NOT inserted)::int AS reverified
        FROM merged
      `);

      // Register the marketplace sellers this run saw. Set-based over the stage, and
      // inside the publishing transaction so a rolled-back publication registers
      // nothing. It never touches `linked_store_id` or its evidence: only the curated
      // seed may assert that two retail identities are the same shop.
      await tx.execute(sql`
        INSERT INTO marketplace_sellers(marketplace_store_id, seller_id, seller_name)
        SELECT DISTINCT store_id, seller_id, seller_name FROM scraped_public_offers
        WHERE seller_id IS NOT NULL AND seller_name IS NOT NULL
        ON CONFLICT(marketplace_store_id, seller_id) DO UPDATE SET
          seller_name = excluded.seller_name,
          last_seen_at = now()
      `);

      // Change history. An incremental run scopes disappearance to the pages that
      // were actually verified (or retired); a full crawl verified the catalogue, so
      // its scope is the whole store and still requires whole-run reliability.
      const disappearanceAllowed = incremental ? stagedComplete : reliable;
      await observeOffers(tx, storeId, runId, disappearanceAllowed, disappearanceAllowed, incremental);

      await tx.execute(sql`
        INSERT INTO price_history(printing_id, store_id, price_type, recorded_at, price_aud)
        SELECT printing_id, store_id, price_type, ${todayISO()}::date, MIN(price_aud::numeric)::text
        FROM store_prices WHERE store_id = ${storeId} AND in_stock
        GROUP BY printing_id, store_id, price_type ON CONFLICT DO NOTHING
      `);

      // Removals. Each statement records the removed printing's card in
      // `affected_cards` in the same statement, so a card is refreshed even when its
      // offer moved to a different printing (or the printing belongs to another
      // card). Doing it in SQL avoids returning tens of thousands of ids to Node and
      // passing them back as parameters.
      const removal = (
        statement: SQL,
      ): Promise<{ count: number }[]> => tx.execute<{ count: number }>(sql`
        WITH removed AS (${statement} RETURNING sp.printing_id AS printing_id),
        marked AS (
          INSERT INTO affected_cards(card_id)
          SELECT DISTINCT p.card_id FROM printings p JOIN removed r ON r.printing_id = p.id
          ON CONFLICT DO NOTHING
          RETURNING 1
        )
        SELECT count(*)::int AS count FROM removed
      `);

      const corrected = await removal(sql`
        DELETE FROM store_prices sp
        USING scraped_public_offers s
        WHERE sp.store_id = ${storeId}
          AND s.price_type = sp.price_type
          AND s.condition IS NOT DISTINCT FROM sp.condition
          AND s.seller_id IS NOT DISTINCT FROM sp.seller_id
          -- The SAME source offer, now carrying a different printing: a corrected
          -- match. Identity is the source's own variant/product id, exactly as the
          -- stage keys it. Comparing the URL base instead would delete both halves of
          -- a product whose two variants are separate printings (?variant= pages),
          -- because each row then matches the other.
          AND COALESCE(
                'variant:' || (s.source_metadata->>'variantId'),
                'product:' || (s.source_metadata->>'productId'),
                'url:' || s.url)
            = COALESCE(
                'variant:' || (sp.source_metadata->>'variantId'),
                'product:' || (sp.source_metadata->>'productId'),
                'url:' || sp.url)
          AND sp.printing_id <> s.printing_id
      `);
      const rejected = await removal(sql`
        DELETE FROM store_prices sp
        USING unmatched_cards u
        WHERE sp.store_id = ${storeId} AND u.store_id = ${storeId} AND u.source_url = sp.url
          ${incremental ? sql`AND EXISTS (SELECT 1 FROM verified_pages v WHERE v.url = sp.url)` : sql``}
          AND NOT EXISTS (
            SELECT 1 FROM scraped_public_offers s
            WHERE s.printing_id = sp.printing_id AND s.price_type = sp.price_type
              AND s.condition IS NOT DISTINCT FROM sp.condition
              AND s.seller_id IS NOT DISTINCT FROM sp.seller_id)
      `);
      const delisted = disappearanceAllowed
        ? await removal(sql`
            UPDATE store_prices sp SET in_stock = false
            WHERE sp.store_id = ${storeId} AND sp.in_stock
              ${incremental ? sql`AND EXISTS (SELECT 1 FROM delistable_pages v WHERE v.url = sp.url)` : sql``}
              AND NOT EXISTS (
                SELECT 1 FROM scraped_public_offers s
                WHERE s.printing_id = sp.printing_id AND s.price_type = sp.price_type
                  AND s.condition IS NOT DISTINCT FROM sp.condition
                  AND s.seller_id IS NOT DISTINCT FROM sp.seller_id)
          `)
        : [{ count: 0 }];
      const pruned = await removal(sql`
        DELETE FROM store_prices sp
        WHERE sp.store_id = ${storeId} AND NOT sp.in_stock
          AND sp.scraped_at < CURRENT_TIMESTAMP - ${DELISTED_LISTING_RETENTION_DAYS}::int * INTERVAL '1 day'
      `);

      const inserted = merged[0]?.inserted ?? 0;
      const reverified = merged[0]?.reverified ?? 0;
      const removedCount = (corrected[0]?.count ?? 0) + (rejected[0]?.count ?? 0)
        + (delisted[0]?.count ?? 0) + (pruned[0]?.count ?? 0);
      // Re-verification is not the same as a change: a run that looks at 59,000 offers
      // and finds nothing different still re-verifies all of them. Counting the offers
      // that produced an event (price, stock, quantity — `initial` means new) is the
      // only honest way to separate "checked" from "moved", and it costs one index
      // scan of this run's own events.
      const [moved] = await tx.execute<{ changed: number }>(sql`
        SELECT count(DISTINCT offer_key)::int AS changed FROM offer_events
        WHERE run_id = ${runId} AND event_type <> 'initial'
      `);
      const changed = moved?.changed ?? 0;
      const unchanged = Math.max(0, reverified - changed);
      const verifiedUntil = pages > 0 ? new Date().toISOString() : null;
      await tx.execute(sql`
        UPDATE scrape_runs SET status = ${reliable ? "success" : "partial"}, published = true,
          offers_inserted = ${inserted}, offers_updated = ${reverified}, offers_removed = ${removedCount},
          offers_unchanged = ${unchanged},
          verified_until = ${verifiedUntil},
          completed_at = COALESCE(completed_at, clock_timestamp())
        WHERE id = ${runId}
      `);
      // The stage is removed in the publishing transaction. A retry can therefore
      // never re-apply an already-published batch.
      await tx.execute(sql`DELETE FROM scrape_stage_offers WHERE run_id = ${runId}`);
      await tx.execute(sql`DELETE FROM scrape_stage_pages WHERE run_id = ${runId}`);

      const cards = await tx.execute<{ card_id: string }>(sql`SELECT card_id FROM affected_cards`);
      affected = cards.map((row) => row.card_id);

      return {
        runId, storeId, mode: run.mode, reliable,
        total: run.total, matched: run.matched, unmatched: run.unmatched,
        offersInserted: inserted, offersReverified: reverified, offersUnchanged: unchanged, offersRemoved: removedCount,
        affectedCardIds: affected, published: true,
      } satisfies PublicationSummary;
    });
  } catch (err) {
    // The stage survives and the run keeps its 'staged' status, so the next
    // invocation retries the publication. Marking it failed here would orphan the
    // stage: recovery only looks at 'staging'/'staged'. A run that cannot be
    // published after recovery is discarded there, with the reason logged.
    log.error({ err, run: runId }, "Publication failed — stage retained for retry");
    throw err;
  }

  log.info(
    {
      run: runId, store: summary?.storeId, published: summary?.published,
      offers: summary?.offersInserted, reverified: summary?.offersReverified,
      unchanged: summary?.offersUnchanged, removed: summary?.offersRemoved,
      affected_cards: affected.length,
      duration_ms: Date.now() - started,
    },
    "Published staged scrape",
  );
  return summary;
}

/**
 * Publish runs a previous process left behind, oldest first, before new work
 * starts. This is the resume path: fetched pages are never thrown away because a
 * crash happened after staging.
 *
 * A run too old for its offers to be current is discarded rather than published —
 * re-crawling it is both cheaper and more accurate than publishing stale prices.
 * A run that cannot be published after retries is marked failed and discarded so a
 * single poison batch cannot block the source forever; the failure is logged.
 */
export async function publishOutstandingRuns(storeId: string): Promise<PublicationSummary[]> {
  const rows = await db.execute<{ id: string; status: string; age_hours: number }>(sql`
    SELECT id, status, extract(epoch FROM (now() - started_at)) / 3600 AS age_hours
    FROM scrape_runs
    WHERE store_id = ${storeId} AND status IN ('staging', 'staged')
    ORDER BY started_at
  `);
  const published: PublicationSummary[] = [];
  for (const row of rows) {
    if (row.age_hours > STAGE_MAX_AGE_HOURS) {
      log.warn({ run: row.id, store: storeId, age_hours: Math.round(row.age_hours) },
        "Discarding a staged run older than the retention window — it will be re-crawled");
      await discardStage(row.id, "expired");
      continue;
    }
    try {
      log.warn({ run: row.id, store: storeId, status: row.status },
        "Recovering an unpublished staged run from a previous process");
      const summary = await publishStagedRun(row.id);
      if (summary) published.push(summary);
    } catch (err) {
      log.error({ err, run: row.id, store: storeId },
        "Could not publish a recovered run — discarding its stage so the source is not blocked");
      await discardStage(row.id, "publish-failed");
    }
  }
  return published;
}

/**
 * Publish the offers staged so far for a long-running crawl, without ending the
 * run or deleting the stage. Intermediate checkpoints only upsert observed offers:
 * disappearance/delisting and offer events stay with the final publication, so
 * there is no premature "sold out" inference from a partial crawl. The final
 * publication is idempotent over the same rows.
 */
export async function publishStagedCheckpoint(runId: string): Promise<CheckpointSummary> {
  const summary = await db.transaction(async (tx) => {
    const [run] = await tx.execute<{ store_id: string; status: string }>(sql`
      SELECT store_id, status FROM scrape_runs WHERE id = ${runId} FOR UPDATE
    `);
    if (!run || (run.status !== "staging" && run.status !== "staged")) {
      return { affectedCardIds: [], offersUpserted: 0 };
    }
    await tx.execute(sql`
      CREATE TEMP TABLE checkpoint_offers ON COMMIT DROP AS
      SELECT DISTINCT ON (printing_id, price_type, condition, seller_id)
        printing_id, store_id, seller_id, seller_name, price_aud, shipping_aud, price_type, condition,
        in_stock, url, inventory_quantity, variant_id, stock_qty, original_price, source_metadata
      FROM scrape_stage_offers
      WHERE run_id = ${runId}
      ORDER BY printing_id, price_type, condition, seller_id, in_stock DESC, price_aud::numeric, url
    `);
    const merged = await tx.execute<{ upserted: number }>(sql`
      WITH merged AS (
        INSERT INTO store_prices (printing_id, store_id, seller_id, seller_name, price_aud, shipping_aud,
          price_type, condition, in_stock, url, scraped_at, inventory_quantity, variant_id, stock_qty,
          original_price, source_metadata)
        SELECT s.printing_id, s.store_id, s.seller_id, s.seller_name, s.price_aud, s.shipping_aud,
          s.price_type, s.condition, s.in_stock, s.url, now(), s.inventory_quantity, s.variant_id, s.stock_qty,
          s.original_price,
          COALESCE(s.source_metadata, '{}'::jsonb) || jsonb_build_object('finish', p.finish)
        FROM checkpoint_offers s
        JOIN printings p ON p.id = s.printing_id
        ON CONFLICT(printing_id, store_id, price_type, (COALESCE(condition, '')), (COALESCE(seller_id, '')))
        DO UPDATE SET price_aud = excluded.price_aud, in_stock = excluded.in_stock,
          seller_name = excluded.seller_name, shipping_aud = excluded.shipping_aud, url = excluded.url,
          scraped_at = excluded.scraped_at, inventory_quantity = excluded.inventory_quantity,
          variant_id = excluded.variant_id, stock_qty = excluded.stock_qty,
          original_price = excluded.original_price, source_metadata = excluded.source_metadata
        RETURNING 1
      )
      SELECT count(*)::int AS upserted FROM merged
    `);
    await tx.execute(sql`
      INSERT INTO marketplace_sellers(marketplace_store_id, seller_id, seller_name)
      SELECT DISTINCT store_id, seller_id, seller_name FROM checkpoint_offers
      WHERE seller_id IS NOT NULL AND seller_name IS NOT NULL
      ON CONFLICT(marketplace_store_id, seller_id) DO UPDATE SET
        seller_name = excluded.seller_name, last_seen_at = now()
    `);
    const affected = await tx.execute<{ card_id: string }>(sql`
      SELECT DISTINCT p.card_id
      FROM checkpoint_offers s JOIN printings p ON p.id = s.printing_id
    `);
    return { affectedCardIds: affected.map((row) => row.card_id), offersUpserted: merged[0]?.upserted ?? 0 };
  });
  log.info(
    { run: runId, affected_cards: summary.affectedCardIds.length, offers: summary.offersUpserted },
    "Published intermediate scrape checkpoint",
  );
  return summary;
}

/** Mark a run failed and remove its stage. Used for expired or un-publishable runs. */
export async function discardStage(runId: string, reason: string): Promise<void> {
  await db.execute(sql`
    UPDATE scrape_runs SET status = 'failed', stage_complete = true,
      completed_at = COALESCE(completed_at, clock_timestamp())
    WHERE id = ${runId} AND status IN ('staging', 'staged')
  `);
  await db.execute(sql`DELETE FROM scrape_stage_offers WHERE run_id = ${runId}`);
  await db.execute(sql`DELETE FROM scrape_stage_pages WHERE run_id = ${runId}`);
  log.info({ run: runId, reason }, "Discarded staged run");
}


