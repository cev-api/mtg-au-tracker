/**
 * Persistent per-page refresh state and the adaptive schedule built on it.
 *
 * Game Locker is the source this exists for: ~100k card pages are the only
 * complete source of its offers, and re-fetching all of them nightly is a 4–10
 * hour crawl.
 *
 * Two invariants keep this from inventing facts:
 *
 *  - A page's observation is committed in the same short transaction that stages
 *    the offers it describes. Retrieval state therefore never runs ahead of data,
 *    and a failed publication cannot leave a page marked verified with nothing to
 *    publish.
 *  - A page that was not fetched keeps its previous observation untouched. It is
 *    never rewritten as "checked, nothing here", is never counted as stable, and
 *    its offers are never treated as disappeared by a run that did not look at it.
 *
 * The schedule is measured, not guessed:
 *
 *  - `verifications`, `priceChanges`, `stockChanges` and `restocks` are counters
 *    observed for this page. A page whose offers moved in at least a third of its
 *    verifications is `volatile` and gets the short interval; a page unchanged for
 *    many observations is `stable` and gets the long one.
 *  - Every offer-bearing page is bounded by `maxAgeHours` regardless of class, and
 *    pages are selected most-overdue first, so no page can be starved.
 *  - Demand can only shorten an interval, never lengthen one: correctness must not
 *    depend on user activity.
 */

import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";

/** Anything with `execute` — a Drizzle transaction or the base client. */
export interface SqlExecutor {
  execute: typeof db.execute;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type PageClassification = "new" | "active" | "volatile" | "stable" | "empty" | "failed";

export interface PageScheduleConfig {
  /** Pages whose offers changed on the last verification, and pages never verified. */
  changedHours: number;
  /** Pages verified unchanged that still carry offers. */
  stableHours: number;
  /** Verified pages with no in-stock offers: nothing can go stale. */
  emptyHours: number;
  /** Hard ceiling for an offer-bearing page, whatever its class. */
  maxAgeHours: number;
  /** First retry delay after a failure; doubles per consecutive failure. */
  failureRetryMinutes: number;
  /** Empty page that has restocked before: plausible restock, so short interval. */
  restockHours: number;
  /** Ceiling for a page with recorded demand. Shortens only. */
  demandHours: number;
}

export interface PageObservation {
  pageKey: string;
  pageUrl: string;
  verified: boolean;
  /** In-stock, eligible offers the page published (0 on a failed fetch). */
  offers: number;
  /** Digest of the whole offer set (seller, condition, price, quantity, stock). */
  fingerprint: string | null;
  /** Digests of the commercial parts, so price and stock movement are separable. */
  priceFingerprint?: string | null;
  stockFingerprint?: string | null;
  /** 1+ when recent demand names this page's card. */
  priority?: number;
  error?: string;
  /** The page is no longer in the catalogue's sitemap; retire it rather than refetch forever. */
  retired?: boolean;
}

/** The stored history a decision is computed from. */
export interface PageHistory {
  contentFingerprint: string | null;
  priceFingerprint: string | null;
  stockFingerprint: string | null;
  offerCount: number;
  verifications: number;
  priceChanges: number;
  stockChanges: number;
  restocks: number;
  consecutiveUnchanged: number;
  consecutiveFailures: number;
  lastVerifiedAt: Date | null;
  lastChangedAt: Date | null;
  lastStockChangeAt: Date | null;
  priority: number;
}

export interface RefreshDecision {
  classification: PageClassification;
  nextDueAt: Date;
  lastVerifiedAt: Date | null;
  lastChangedAt: Date | null;
  consecutiveUnchanged: number;
  consecutiveFailures: number;
  contentFingerprint: string | null;
  priceFingerprint: string | null;
  stockFingerprint: string | null;
  verifications: number;
  priceChanges: number;
  stockChanges: number;
  restocks: number;
  lastStockChangeAt: Date | null;
  priority: number;
}

const HOUR = 60 * 60 * 1000;
/** A page whose offers moved in at least this share of verifications is volatile. */
export const VOLATILE_CHANGE_RATE = 1 / 3;
/** Volatility needs evidence: never classify on a single observation. */
export const VOLATILE_MIN_VERIFICATIONS = 3;

/** A failed page backs off to at most a day, so a broken page costs one request a day. */
const MAX_FAILURE_BACKOFF_MINUTES = 24 * 60;

/**
 * Decide when a page is next due. Pure so the schedule can be tested without a
 * database or a crawl.
 */
export function decideRefresh(
  previous: PageHistory | null,
  observation: PageObservation,
  now: Date,
  config: PageScheduleConfig,
): RefreshDecision {
  const priority = observation.priority ?? previous?.priority ?? 0;

  if (!observation.verified) {
    const failures = (previous?.consecutiveFailures ?? 0) + 1;
    const backoff = Math.min(config.failureRetryMinutes * 2 ** (failures - 1), MAX_FAILURE_BACKOFF_MINUTES);
    return {
      classification: "failed",
      nextDueAt: new Date(now.getTime() + backoff * 60_000),
      lastVerifiedAt: previous?.lastVerifiedAt ?? null,
      lastChangedAt: previous?.lastChangedAt ?? null,
      consecutiveUnchanged: previous?.consecutiveUnchanged ?? 0,
      consecutiveFailures: failures,
      contentFingerprint: previous?.contentFingerprint ?? null,
      priceFingerprint: previous?.priceFingerprint ?? null,
      stockFingerprint: previous?.stockFingerprint ?? null,
      verifications: previous?.verifications ?? 0,
      priceChanges: previous?.priceChanges ?? 0,
      stockChanges: previous?.stockChanges ?? 0,
      restocks: previous?.restocks ?? 0,
      lastStockChangeAt: previous?.lastStockChangeAt ?? null,
      priority,
    };
  }

  const priceChanged = previous !== null
    && (observation.priceFingerprint ?? null) !== previous.priceFingerprint;
  const stockChanged = previous !== null
    && (observation.stockFingerprint ?? null) !== previous.stockFingerprint;
  // Any part moving is a change, even if the whole-set digest happened to be
  // absent or identical — the commercial digests are the finer evidence.
  const changed = previous !== null
    && (priceChanged || stockChanged || previous.contentFingerprint !== observation.fingerprint);
  const empty = observation.offers === 0;
  const restocked = previous !== null && previous.offerCount === 0 && observation.offers > 0;

  const verifications = (previous?.verifications ?? 0) + 1;
  const priceChanges = (previous?.priceChanges ?? 0) + (priceChanged ? 1 : 0);
  const stockChanges = (previous?.stockChanges ?? 0) + (stockChanged ? 1 : 0);
  const restocks = (previous?.restocks ?? 0) + (restocked ? 1 : 0);

  const classification = classify({
    previous, empty, changed, verifications, priceChanges, stockChanges,
  });

  const hours = intervalHours(classification, config, { empty, restocks, priority });
  return {
    classification,
    nextDueAt: new Date(now.getTime() + hours * HOUR),
    lastVerifiedAt: now,
    lastChangedAt: changed ? now : previous?.lastChangedAt ?? null,
    consecutiveUnchanged: previous === null ? 0 : changed ? 0 : previous.consecutiveUnchanged + 1,
    consecutiveFailures: 0,
    contentFingerprint: observation.fingerprint,
    priceFingerprint: observation.priceFingerprint ?? previous?.priceFingerprint ?? null,
    stockFingerprint: observation.stockFingerprint ?? previous?.stockFingerprint ?? null,
    verifications,
    priceChanges,
    stockChanges,
    restocks,
    lastStockChangeAt: stockChanged ? now : previous?.lastStockChangeAt ?? null,
    priority,
  };
}

function classify(input: {
  previous: PageHistory | null;
  empty: boolean;
  changed: boolean;
  verifications: number;
  priceChanges: number;
  stockChanges: number;
}): PageClassification {
  if (input.empty) return "empty";
  if (input.previous === null) return "new";
  const moves = input.priceChanges + input.stockChanges;
  if (input.verifications >= VOLATILE_MIN_VERIFICATIONS
    && moves / input.verifications >= VOLATILE_CHANGE_RATE) {
    return "volatile";
  }
  return input.changed ? "active" : "stable";
}

function intervalHours(
  classification: PageClassification,
  config: PageScheduleConfig,
  context: { empty: boolean; restocks: number; priority: number },
): number {
  const base = classification === "empty"
    // An empty page has no offer that can go stale, so the freshness ceiling does
    // not apply; a page that has restocked before is the plausible one.
    ? (context.restocks > 0 ? Math.min(config.emptyHours, config.restockHours) : config.emptyHours)
    : classification === "stable"
      ? Math.min(config.stableHours, config.maxAgeHours)
      : Math.min(config.changedHours, config.maxAgeHours);
  // Demand may only bring a page forward.
  const demanded = context.priority > 0
    ? Math.min(base, context.empty ? config.demandHours : Math.min(config.demandHours, config.maxAgeHours))
    : base;
  // Defensive: an unusable interval must not become an invalid timestamp, which
  // would silently stop the page's schedule from ever advancing.
  return Number.isFinite(demanded) && demanded > 0 ? demanded : config.maxAgeHours;
}

/** Page keys due now. Demanded pages go first, then most overdue. New pages are due immediately. */
export async function selectDuePages(
  storeId: string,
  limit: number,
): Promise<{ pages: { pageKey: string; pageUrl: string; lastVerifiedAt: Date | null; offerCount: number }[]; due: number }> {
  const rows = await db.execute<{ page_key: string; page_url: string; last_verified_at: Date | null; offer_count: number; due: number }>(sql`
    SELECT page_key, page_url, last_verified_at, offer_count, count(*) OVER ()::int AS due
    FROM source_page_state
    WHERE store_id = ${storeId} AND next_due_at <= now()
    ORDER BY priority DESC, next_due_at, offer_count DESC, page_key
    LIMIT ${limit}
  `);
  return {
    pages: rows.map((row) => ({
      pageKey: row.page_key,
      pageUrl: row.page_url,
      lastVerifiedAt: row.last_verified_at ? new Date(row.last_verified_at) : null,
      offerCount: row.offer_count,
    })),
    due: rows[0]?.due ?? 0,
  };
}

/**
 * Record catalogue targets found in a sitemap. Existing rows are untouched, so a
 * page's schedule survives discovery. New rows are due immediately.
 */
export async function registerDiscoveredPages(
  storeId: string,
  pages: readonly { pageKey: string; pageUrl: string; sitemapLastmod?: string | null }[],
): Promise<void> {
  for (let at = 0; at < pages.length; at += 1000) {
    const batch = pages.slice(at, at + 1000);
    await db.execute(sql`
      INSERT INTO source_page_state(store_id, page_key, page_url, classification, next_due_at, sitemap_lastmod)
      VALUES ${sql.join(batch.map((page) => sql`(${storeId}, ${page.pageKey}, ${page.pageUrl}, 'new', now(),
        ${page.sitemapLastmod ?? null})`), sql`, `)}
      ON CONFLICT(store_id, page_key) DO NOTHING
    `);
  }
}

/**
 * Insert pages that are absent from the sitemap but still have published offers
 * (for example a row whose state was lost). They start due immediately and
 * flagged absent, so the next page fetch confirms what happened to them; sitemap
 * absence alone never retires their offers.
 */
export async function registerPendingSitemapPages(
  storeId: string,
  pages: readonly { pageKey: string; pageUrl: string; sitemapLastmod?: string | null }[],
): Promise<void> {
  for (let at = 0; at < pages.length; at += 1000) {
    const batch = pages.slice(at, at + 1000);
    await db.execute(sql`
      INSERT INTO source_page_state(store_id, page_key, page_url, classification, next_due_at,
        sitemap_lastmod, sitemap_absent)
      VALUES ${sql.join(batch.map((page) => sql`(${storeId}, ${page.pageKey}, ${page.pageUrl}, 'new', now(),
        ${page.sitemapLastmod ?? null}, TRUE)`), sql`, `)}
      ON CONFLICT(store_id, page_key) DO NOTHING
    `);
  }
}

/**
 * Keep sitemap membership separate from inventory truth.
 *
 * A newly absent page is flagged `sitemap_absent` and made due so its own card
 * page independently confirms whether it is still stocked. It is never retired
 * from the sitemap alone, so a missing shard cannot bulk-delist a third of the
 * catalogue. Pages that reappear clear the flag and are made due immediately —
 * a returning URL is usually a restock and should not wait out an empty-page
 * refresh interval.
 */
export async function reconcileSitemapMembership(
  storeId: string,
  presentKeys: ReadonlySet<string>,
  absentKeys: readonly string[],
): Promise<{ pending: number; returned: number }> {
  const previouslyAbsent = await db.execute<{ page_key: string }>(sql`
    SELECT page_key FROM source_page_state
    WHERE store_id = ${storeId} AND sitemap_absent
  `);
  const returned = previouslyAbsent.map((row) => row.page_key).filter((key) => presentKeys.has(key));
  for (let at = 0; at < returned.length; at += 1000) {
    const batch = returned.slice(at, at + 1000);
    await db.execute(sql`
      UPDATE source_page_state SET sitemap_absent = FALSE,
        next_due_at = least(next_due_at, now())
      WHERE store_id = ${storeId}
        AND page_key = ANY(ARRAY[${sql.join(batch.map((key) => sql`${key}`), sql`, `)}]::text[])
    `);
  }
  let pending = 0;
  for (let at = 0; at < absentKeys.length; at += 1000) {
    const batch = absentKeys.slice(at, at + 1000);
    const updated = await db.execute<{ page_key: string }>(sql`
      UPDATE source_page_state
      SET sitemap_absent = TRUE,
          next_due_at = least(next_due_at, now())
      WHERE store_id = ${storeId}
        AND sitemap_absent = FALSE
        AND page_key = ANY(ARRAY[${sql.join(batch.map((key) => sql`${key}`), sql`, `)}]::text[])
      RETURNING page_key
    `);
    pending += updated.length;
  }
  return { pending, returned: returned.length };
}

/**
 * Target keys and URLs currently tracked for a source. The URLs are what a
 * retirement needs in order to make the page's offers disappear deliberately,
 * rather than leaving them published forever.
 */
export async function loadTrackedPages(storeId: string): Promise<Map<string, string>> {
  const rows = await db.execute<{ page_key: string; page_url: string }>(sql`
    SELECT page_key, page_url FROM source_page_state WHERE store_id = ${storeId}
  `);
  return new Map(rows.map((row) => [row.page_key, row.page_url]));
}

/**
 * Apply a crawl's observations.
 *
 * Called from the staging transaction — the same one that writes the offers those
 * observations describe — so a page is never marked verified before its offers are
 * durable. The conflict clause re-derives every counter and the due time from the
 * stored row, keeping this one statement per batch rather than a read-then-write
 * round trip per page.
 */
export async function persistPageObservations(
  executor: SqlExecutor | Transaction,
  storeId: string,
  observations: readonly PageObservation[],
  now: Date,
  config: PageScheduleConfig,
): Promise<void> {
  if (observations.length === 0) return;
  const retired = observations.filter((observation) => observation.retired === true);
  if (retired.length > 0) {
    await executor.execute(sql`
      DELETE FROM source_page_state
      WHERE store_id = ${storeId} AND page_key IN (${sql.join(retired.map((page) => sql`${page.pageKey}`), sql`, `)})
    `);
  }
  const active = observations.filter((observation) => observation.retired !== true);
  for (let at = 0; at < active.length; at += 500) {
    const batch = active.slice(at, at + 500);
    const values = batch.map((observation) => {
      const decision = decideRefresh(null, observation, now, config);
      return sql`(${storeId}, ${observation.pageKey}, ${observation.pageUrl}, ${decision.classification},
        ${now.toISOString()}, ${observation.verified ? now.toISOString() : null}, ${observation.fingerprint},
        ${observation.priceFingerprint ?? null}, ${observation.stockFingerprint ?? null},
        ${observation.verified ? observation.offers : 0}, ${observation.verified ? 0 : 1},
        ${decision.priority}, ${decision.nextDueAt.toISOString()}, ${observation.error ?? null})`;
    });
    await executor.execute(sql`
      INSERT INTO source_page_state(store_id, page_key, page_url, classification,
        last_attempted_at, last_verified_at, content_fingerprint, price_fingerprint, stock_fingerprint,
        offer_count, consecutive_failures, priority, next_due_at, last_error)
      VALUES ${sql.join(values, sql`, `)}
      ON CONFLICT(store_id, page_key) DO UPDATE SET
        page_url = excluded.page_url,
        classification = CASE
          WHEN excluded.last_verified_at IS NULL THEN 'failed'
          WHEN excluded.offer_count = 0 THEN 'empty'
          WHEN source_page_state.last_verified_at IS NULL THEN 'new'
          WHEN source_page_state.verifications >= ${VOLATILE_MIN_VERIFICATIONS}
            AND (source_page_state.price_changes + source_page_state.stock_changes
                 + (CASE WHEN excluded.content_fingerprint IS DISTINCT FROM source_page_state.content_fingerprint
                    OR excluded.price_fingerprint IS DISTINCT FROM source_page_state.price_fingerprint
                    OR excluded.stock_fingerprint IS DISTINCT FROM source_page_state.stock_fingerprint
                    THEN 1 ELSE 0 END))::float8
                / (source_page_state.verifications + 1) >= ${VOLATILE_CHANGE_RATE}
            THEN 'volatile'
          WHEN excluded.content_fingerprint IS DISTINCT FROM source_page_state.content_fingerprint
            OR excluded.price_fingerprint IS DISTINCT FROM source_page_state.price_fingerprint
            OR excluded.stock_fingerprint IS DISTINCT FROM source_page_state.stock_fingerprint
            THEN 'active'
          ELSE 'stable' END,
        last_attempted_at = ${now.toISOString()},
        last_verified_at = COALESCE(excluded.last_verified_at, source_page_state.last_verified_at),
        last_changed_at = CASE
          WHEN excluded.last_verified_at IS NOT NULL
            AND (excluded.content_fingerprint IS DISTINCT FROM source_page_state.content_fingerprint
              OR excluded.price_fingerprint IS DISTINCT FROM source_page_state.price_fingerprint
              OR excluded.stock_fingerprint IS DISTINCT FROM source_page_state.stock_fingerprint)
          THEN excluded.last_verified_at ELSE source_page_state.last_changed_at END,
        last_stock_change_at = CASE
          WHEN excluded.last_verified_at IS NOT NULL
            AND excluded.stock_fingerprint IS DISTINCT FROM source_page_state.stock_fingerprint
          THEN excluded.last_verified_at ELSE source_page_state.last_stock_change_at END,
        offer_count = CASE WHEN excluded.last_verified_at IS NULL
          THEN source_page_state.offer_count ELSE excluded.offer_count END,
        verifications = source_page_state.verifications
          + CASE WHEN excluded.last_verified_at IS NULL THEN 0 ELSE 1 END,
        price_changes = source_page_state.price_changes
          + CASE WHEN excluded.last_verified_at IS NOT NULL
              AND excluded.price_fingerprint IS DISTINCT FROM source_page_state.price_fingerprint
            THEN 1 ELSE 0 END,
        stock_changes = source_page_state.stock_changes
          + CASE WHEN excluded.last_verified_at IS NOT NULL
              AND excluded.stock_fingerprint IS DISTINCT FROM source_page_state.stock_fingerprint
            THEN 1 ELSE 0 END,
        restocks = source_page_state.restocks
          + CASE WHEN excluded.last_verified_at IS NOT NULL
              AND source_page_state.offer_count = 0 AND excluded.offer_count > 0
            THEN 1 ELSE 0 END,
        consecutive_unchanged = CASE
          WHEN excluded.last_verified_at IS NULL THEN source_page_state.consecutive_unchanged
          WHEN excluded.content_fingerprint IS DISTINCT FROM source_page_state.content_fingerprint
            OR excluded.price_fingerprint IS DISTINCT FROM source_page_state.price_fingerprint
            OR excluded.stock_fingerprint IS DISTINCT FROM source_page_state.stock_fingerprint
          THEN 0
          ELSE source_page_state.consecutive_unchanged + 1 END,
        -- Priority is reset only when a page stops being demanded; the demand pass
        -- re-marks it every run from current searches, so a stale boost cannot
        -- outlive the searches that caused it.
        consecutive_failures = CASE WHEN excluded.last_verified_at IS NULL
          THEN source_page_state.consecutive_failures + 1 ELSE 0 END,
        content_fingerprint = COALESCE(excluded.content_fingerprint, source_page_state.content_fingerprint),
        price_fingerprint = COALESCE(excluded.price_fingerprint, source_page_state.price_fingerprint),
        stock_fingerprint = COALESCE(excluded.stock_fingerprint, source_page_state.stock_fingerprint),
        priority = greatest(excluded.priority, source_page_state.priority),
        next_due_at = CASE
          WHEN excluded.last_verified_at IS NULL THEN least(
            now() + (${config.failureRetryMinutes} * power(2, source_page_state.consecutive_failures))::int * INTERVAL '1 minute',
            now() + INTERVAL '24 hours')
          WHEN excluded.offer_count = 0 THEN now() + (least(
              ${config.emptyHours}::int,
              CASE WHEN source_page_state.restocks > 0 THEN ${config.restockHours}::int ELSE ${config.emptyHours}::int END,
              CASE WHEN excluded.priority > 0 THEN ${config.demandHours}::int ELSE ${config.emptyHours}::int END
            ))::int * INTERVAL '1 hour'
          WHEN source_page_state.verifications >= ${VOLATILE_MIN_VERIFICATIONS}
            AND (source_page_state.price_changes + source_page_state.stock_changes
                 + (CASE WHEN excluded.content_fingerprint IS DISTINCT FROM source_page_state.content_fingerprint
                    OR excluded.price_fingerprint IS DISTINCT FROM source_page_state.price_fingerprint
                    OR excluded.stock_fingerprint IS DISTINCT FROM source_page_state.stock_fingerprint
                    THEN 1 ELSE 0 END))::float8
                / (source_page_state.verifications + 1) >= ${VOLATILE_CHANGE_RATE}
          THEN now() + (least(${config.changedHours}::int, ${config.maxAgeHours}::int,
              CASE WHEN excluded.priority > 0 THEN ${config.demandHours}::int ELSE ${config.changedHours}::int END
            ))::int * INTERVAL '1 hour'
          WHEN excluded.content_fingerprint IS DISTINCT FROM source_page_state.content_fingerprint
            OR excluded.price_fingerprint IS DISTINCT FROM source_page_state.price_fingerprint
            OR excluded.stock_fingerprint IS DISTINCT FROM source_page_state.stock_fingerprint
          THEN now() + (least(${config.changedHours}::int, ${config.maxAgeHours}::int,
              CASE WHEN excluded.priority > 0 THEN ${config.demandHours}::int ELSE ${config.changedHours}::int END
            ))::int * INTERVAL '1 hour'
          ELSE now() + (least(${config.stableHours}::int, ${config.maxAgeHours}::int,
              CASE WHEN excluded.priority > 0 THEN ${config.demandHours}::int ELSE ${config.stableHours}::int END
            ))::int * INTERVAL '1 hour' END,
        last_error = excluded.last_error
    `);
  }
}

/**
 * Mark pages with recorded demand, so their next refresh is brought forward.
 *
 * Takes URL slugs (a normalised card name with spaces as dashes) and matches the
 * card-slug segment of the page URL — the segment before the product UUID on
 * Game Locker, or the final segment on a URL without one. A page that becomes
 * demanded is made due immediately, because the stored due time may be a day or
 * more away. Updating priority is not correctness — a page with no match is
 * scheduled exactly as it was — and the pass is skipped entirely when no
 * searches exist.
 */
export async function applyDemandPriority(
  storeId: string,
  slugs: readonly string[],
  demandHours = 24,
): Promise<number> {
  // Authoritative: a page that is no longer demanded loses its boost, so a one-off
  // spike cannot keep a page on the short interval indefinitely. The predicate is
  // also the write guard, so only pages whose flag actually changes are written.
  // `ARRAY[…]` is spelled out rather than relying on driver array serialisation:
  // the parameter type then never depends on how the client encodes an array.
  const slugList = slugs.length > 0
    ? sql`ARRAY[${sql.join(slugs.map((slug) => sql`${slug}`), sql`, `)}]::text[]`
    : sql`ARRAY[]::text[]`;
  const updated = await db.execute<{ page_key: string }>(sql`
    WITH eval AS MATERIALIZED (
      SELECT page_key,
        ARRAY[
          lower(COALESCE((regexp_match(regexp_replace(page_url, '/+$', ''), '/([^/]+)/[^/]+$'))[1], '')),
          lower(COALESCE((regexp_match(regexp_replace(page_url, '/+$', ''), '/([^/]+)$'))[1], ''))
        ] && ${slugList} AS demanded,
        next_due_at > now() + (${demandHours})::int * INTERVAL '1 hour' AS beyond_horizon
      FROM source_page_state
      WHERE store_id = ${storeId}
    )
    UPDATE source_page_state s
    SET priority = CASE WHEN e.demanded THEN 1 ELSE 0 END,
        next_due_at = CASE WHEN e.demanded AND e.beyond_horizon THEN now() ELSE s.next_due_at END
    FROM eval e
    WHERE s.store_id = ${storeId}
      AND s.page_key = e.page_key
      AND (
        s.priority IS DISTINCT FROM CASE WHEN e.demanded THEN 1 ELSE 0 END
        OR (e.demanded AND e.beyond_horizon)
      )
    RETURNING s.page_key
  `);
  return updated.length;
}

/** Drop state for pages no longer seen at all, so a removed catalogue cannot leak rows forever. */
export async function prunePageState(storeId: string, retentionDays: number): Promise<void> {
  await db.execute(sql`
    DELETE FROM source_page_state
    WHERE store_id = ${storeId}
      AND last_attempted_at < now() - (${retentionDays})::int * INTERVAL '1 day'
  `);
}

/** Remove a source's page state entirely. Used by tests and by a full re-discovery. */
export async function clearPageState(storeId: string): Promise<void> {
  await db.execute(sql`DELETE FROM source_page_state WHERE store_id = ${storeId}`);
}

/**
 * Pages that exist but are overdue, expressed as the maximum time since the last
 * verification. Reported rather than silently treated as fresh.
 */
export async function verificationAges(storeId: string): Promise<{ overdue: number; oldestHours: number | null }> {
  const rows = await db.execute<{ overdue: number; oldest_hours: number | null }>(sql`
    SELECT
      count(*) FILTER (WHERE next_due_at < now())::int AS overdue,
      max(extract(epoch FROM (now() - last_verified_at)) / 3600)::float8 AS oldest_hours
    FROM source_page_state WHERE store_id = ${storeId}
  `);
  return { overdue: rows[0]?.overdue ?? 0, oldestHours: rows[0]?.oldest_hours ?? null };
}

/**
 * Actual distribution of pages across refresh classes, for the run report.
 * `overdue` is counted separately: a class describes measured behaviour, not
 * whether the page was reached recently.
 */
export async function classificationDistribution(
  storeId: string,
): Promise<{ counts: Record<string, number>; overdue: number; known: number }> {
  const rows = await db.execute<{ classification: string; count: number; overdue: number }>(sql`
    SELECT classification, count(*)::int AS count,
      count(*) FILTER (WHERE next_due_at < now())::int AS overdue
    FROM source_page_state WHERE store_id = ${storeId}
    GROUP BY classification
  `);
  const counts: Record<string, number> = {};
  let overdue = 0;
  let known = 0;
  for (const row of rows) {
    counts[row.classification] = row.count;
    overdue += row.overdue;
    known += row.count;
  }
  return { counts, overdue, known };
}

export interface RefreshBudgetInput {
  /** Pages tracked for the source. */
  knownPages: number;
  /** Pages that carry at least one offer. */
  offerBearingPages: number;
  /** Pages currently due (the backlog this run starts with). */
  duePages: number;
  maxPagesPerRun: number;
  pagesPerSecond: number;
  maxRunMinutes: number;
  runsPerDay: number;
  maxAgeHours: number;
  emptyHours: number;
  restockHours: number;
  demandHours: number;
}

export interface RefreshBudgetAssessment {
  /** Pages one run can realistically fetch: count cap, time cap, whichever is smaller. */
  capacityPerRun: number;
  capacityPerDay: number;
  /** Steady-state pages/day required to keep every class inside its interval. */
  requiredPerDay: number;
  achievable: boolean;
  warnings: string[];
}

/**
 * Validate that the configured intervals are actually achievable with the request
 * budget. Without this a schedule can look correct — every page has a bounded max
 * age — while the run can never reach all of them, and the real verification age
 * silently drifts past the bound.
 */
export function assessRefreshBudget(input: RefreshBudgetInput): RefreshBudgetAssessment {
  const timeCapacity = Math.floor(input.pagesPerSecond * 60 * input.maxRunMinutes);
  const capacityPerRun = Math.max(0, Math.min(input.maxPagesPerRun, timeCapacity));
  const capacityPerDay = capacityPerRun * Math.max(1, input.runsPerDay);
  const emptyPages = Math.max(0, input.knownPages - input.offerBearingPages);
  // Offer-bearing pages must be reached inside the freshness ceiling; empty ones on
  // their own (shortest applicable) interval. Demand is not assumed for every page —
  // it shortens individual pages, so using demandHours here would overstate the
  // requirement and produce a false "insufficient budget" warning.
  const requiredPerDay =
    (input.offerBearingPages * 24) / Math.max(1, input.maxAgeHours)
    + (emptyPages * 24) / Math.max(1, Math.min(input.emptyHours, input.restockHours));

  const warnings: string[] = [];
  if (input.duePages > capacityPerRun) {
    warnings.push(
      `backlog of ${input.duePages} due pages exceeds one run's ${capacityPerRun}-page capacity; `
      + "the oldest pages are taken first and the rest stay due",
    );
  }
  if (requiredPerDay > capacityPerDay) {
    warnings.push(
      `steady-state demand ${Math.round(requiredPerDay)} pages/day exceeds capacity `
      + `${capacityPerDay} pages/day; verification age will exceed the configured maximum — `
      + "raise GL_MAX_RUN_MINUTES/GL_MAX_PAGES_PER_RUN, run more often, or widen the intervals",
    );
  }
  if (!Number.isFinite(capacityPerRun) || capacityPerRun <= 0) {
    warnings.push("run capacity is zero; no page can ever be verified");
  }
  return { capacityPerRun, capacityPerDay, requiredPerDay, achievable: warnings.length === 0, warnings };
}
