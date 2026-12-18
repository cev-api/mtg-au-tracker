/**
 * Store scraper orchestrator.
 *
 * ## Retrieval, then publication
 *
 * Network retrieval and database publication are separate phases:
 *
 *   1. `publishOutstandingRuns()` recovers anything a previous process left staged.
 *   2. The crawl runs with no long-lived transaction open. Listings are matched and
 *      written to `scrape_stage_offers` in bounded, committed batches, and each
 *      page's observation is committed together with its offers.
 *   3. `publishStagedRun()` reconciles the whole run into `store_prices` in one short
 *      transaction and returns the cards whose listings changed.
 *
 * This is what makes a four-hour crawl survivable: a crash loses at most one staging
 * batch, the next invocation publishes what was fetched, and no transaction is held
 * open for the duration of the crawl.
 *
 * ## Lanes
 *
 * Sources still run in fast / medium / heavy / Game Locker lanes, each publishing
 * when it finishes, so a slow source never holds back a finished one. Publication of
 * derived data is scoped to the cards that actually changed.
 *
 * Run manually:
 *   pnpm --filter @mtg-au/scraper scrape:stores
 */

import { refreshMarket } from "../market/refresh-market.js";
import { refreshInventorySnapshot } from "../market/inventory-snapshot.js";
import { fileURLToPath } from "url";
import { eq, sql } from "drizzle-orm";
import { db, schema, withSourceScrapeLock } from "../lib/db.js";
import {
  CHECKPOINT_PUBLISH_MINUTES,
  FAST_STORE_CONCURRENCY,
  STAGE_BATCH_SIZE,
  STORE_CONCURRENCY,
  STORE_PUBLISH_PER_STORE,
} from "../lib/config.js";
import { requestWebRevalidation } from "../lib/web-revalidate.js";
import { matchRate, mapWithConcurrency } from "../lib/utils.js";
import { CardMatcher, type MatchResult } from "../matching/card-matcher.js";
import { getSharedCardMatcher } from "../lib/card-matcher-cache.js";
import { PrioritySemaphore } from "../lib/semaphore.js";
import { matchSourceCard } from "../matching/match-source-card.js";
import { SourceMatchCache } from "../lib/match-cache.js";
import type { PageObservation } from "../lib/page-state.js";
import {
  beginStagedRun,
  completeStagedRun,
  discardStage,
  previousInStockCount,
  publishOutstandingRuns,
  publishStagedCheckpoint,
  publishStagedRun,
  stageOfferBatch,
  stagePageObservations,
  stageUnmatched,
  type PublicationSummary,
  type StagedOffer,
} from "../lib/scrape-stage.js";
import { dueSources, ensureSchedules, recordSourceRun, recordSourceStart, sourceInCooldown, recordRateLimit, clearSourceCooldown } from "../lib/scheduling.js";
import { MtgMateScraper } from "./mtgmate.js";
import { CardtasticScraper } from "./cardtastic.js";
import { SinglesCatalogueScraper } from "./singles-catalogues.js";
import { CardCritterScraper } from "./cardcritter.js";
import { GrandJGamesScraper } from "./grandjgames.js";
import { FetchTcgScraper } from "./fetch-tcg.js";
import { GameLockerScraper } from "./gamelocker.js";
import { WooCommerceScraper } from "./woocommerce.js";
import { BeskarForgeScraper } from "./beskarforge.js";
import { BzaarIncrementalScraper } from "./bzaar.js";
import { MagentoScraper } from "./magento.js";
import { ShopifyScraper } from "./shopify.js";
import { CrystalCommerceScraper } from "./crystalcommerce.js";
import { STORE_REGISTRY, shopifyStores, crystalCommerceStores, wooCommerceStores, magentoStores } from "./stores.config.js";
import { seedStores } from "../seed.js";
import { refreshCardPrices } from "../market/refresh-card-aggregates.js";
import { publishCardListings } from "../market/card-listings.js";
import type { BaseScraper } from "./base-scraper.js";
import { ChallengeDetectedError, isTransientFetchError, RetryableHttpError } from "./base-scraper.js";
import type { ScrapedCard } from "@mtg-au/shared";
import { logger } from "../lib/logger.js";
import { canonicalPageKey } from "../matching/identity.js";

const log = logger.child({ component: "run-all" });

// Fast API/Shopify stores have their own lightweight pool; all slower lanes share
// STORE_CONCURRENCY so a heavy or Game Locker crawl stays single-flight on the VPS.
const fastStoreSlots = new PrioritySemaphore(FAST_STORE_CONCURRENCY);
const otherStoreSlots = new PrioritySemaphore(STORE_CONCURRENCY);

// ── Scraper registry ──────────────────────────────────────────────────────────
// To add a Shopify or CrystalCommerce store, add an entry to stores.config.ts.
// Scrapers for bespoke platforms are registered here manually.
export const SCRAPERS: Record<string, () => BaseScraper> = {
  mtg_mate: () => new MtgMateScraper(),
  cardtastic: () => new CardtasticScraper(),
  magic_hothub: () => new SinglesCatalogueScraper("magic_hothub"),
  decked_out_gaming: () => new SinglesCatalogueScraper("decked_out_gaming"),
  warhold: () => new SinglesCatalogueScraper("warhold"),
  card_critter: () => new CardCritterScraper(),
  grand_j_games: () => new GrandJGamesScraper(),
  beskar_forge: () => new BeskarForgeScraper(),
  fetch_tcg: () => new FetchTcgScraper(),
  game_locker: () => new GameLockerScraper(),
  ...Object.fromEntries(STORE_REGISTRY.filter((s) => s.id === "bzaar" && s.scraperEnabled && !s.singlesScrapingDisabled)
    .map((s) => [s.id, () => new BzaarIncrementalScraper(s.id)])),
  ...Object.fromEntries(
    wooCommerceStores().map((config) => [config.id, () => new WooCommerceScraper(config)])
  ),
  ...Object.fromEntries(
    magentoStores().map((config) => [config.id, () => new MagentoScraper(config)])
  ),
  ...Object.fromEntries(
    shopifyStores().map((config) => [config.id, () => new ShopifyScraper(config)])
  ),
  ...Object.fromEntries(
    crystalCommerceStores().map((config) => [config.id, () => new CrystalCommerceScraper(config)])
  ),
};

// ── Per-store run ─────────────────────────────────────────────────────────────

export type StoreHealth = {
  storeId: string;
  total: number;
  matched: number;
  issue: "ok" | "zero_products" | "zero_matched" | "low_match_rate" | "partial" | "error" | "rate_limited";
  /** Offers inserted, re-verified or removed. 0 means publication would change nothing. */
  changes?: number;
  /** Cards whose listings changed, including previous identities. */
  affectedCardIds?: string[];
  /** True when the crawl stopped at its time budget with targets still due. */
  budgetExhausted?: boolean;
  /** True when the staged run committed to store_prices, even if later cleanup errored. */
  published?: boolean;
};

/** A store matching fewer than this percentage of its listings is flagged. */
const LOW_MATCH_RATE_PERCENT = 50;

function classifyStoreHealth(total: number, matched: number): StoreHealth["issue"] {
  if (total === 0) return "zero_products";
  if (matched === 0) return "zero_matched";
  if (matchRate(matched, total) < LOW_MATCH_RATE_PERCENT) return "low_match_rate";
  return "ok";
}

/**
 * Whether this run's verified pages may retire missing offers on those pages.
 *
 * Incremental crawls trust per-page verification: Game Locker only marks a page
 * verified after a complete inventory or an explicit sold-out response, so a
 * short run that verifies mostly sold-out pages must still delist them instead of
 * failing a store-wide shrink comparison against the stale offers it is removing.
 * Full crawls keep the conservative shrink guard because they can delist every
 * unseen offer in the store.
 */
export function pageDelistReliable(input: {
  incremental: boolean; verifiedEmpty: boolean; total: number; matched: number; previous: number;
}): boolean {
  if (input.verifiedEmpty) return true;
  const healthOk = classifyStoreHealth(input.total, input.matched) === "ok"
    || (input.incremental && input.total === 0);
  if (input.incremental) return healthOk;
  return healthOk && input.matched >= input.previous / 2;
}

export function offerIdentityOf(card: ScrapedCard): string {
  if (card.sourceVariantId) return `variant:${card.sourceVariantId}`;
  if (card.sourceProductId) return `product:${card.sourceProductId}`;
  return `url:${card.sourceUrl}`;
}

export type RunStoreOptions = {
  /** Called with the cards changed by an intermediate publication checkpoint. */
  onCheckpoint?: (cardIds: readonly string[], reason: string) => Promise<void>;
};

export async function runStore(
  storeId: string,
  scraper: BaseScraper,
  matcher: CardMatcher,
  options: RunStoreOptions = {},
): Promise<StoreHealth> {
  const startedAt = Date.now();
  let lastCheckpointAt = startedAt;
  const incremental = scraper.pageSchedule !== null && scraper.pageSchedule !== undefined;
  // Test doubles and hand-built scrapers predate these; a missing counter is zero,
  // not a reason to fail a scrape that otherwise worked.
  const crawlStats = scraper.crawlStats ?? {
    httpRequests: 0, downloadedBytes: 0, requestsSkipped: 0, targetsDiscovered: 0,
    targetsVerified: 0, targetsSkipped: 0, targetsOverdue: 0,
  };

  // Recover anything a previous process staged but never published, before new
  // work starts. This is the resume path: a crash after retrieval does not throw
  // the fetched pages away, and recovery happens oldest-first so offers cannot be
  // applied out of order.
  const recovered = await publishOutstandingRuns(storeId).catch((err) => {
    log.error({ err, store: storeId }, "Could not recover staged runs — continuing with a fresh run");
    return [] as PublicationSummary[];
  });

  const runId = await beginStagedRun(storeId, incremental ? "incremental" : "full");
  log.info({ store: storeId, run: runId, mode: incremental ? "incremental" : "full" }, "Starting store scrape");

  let matched = 0;
  let unmatched = 0;
  let total = 0;
  let lastProgressAt = startedAt;
  let totalConfidence = 0;
  const byMatchType: Record<string, number> = {};
  const unmatchedReasons: Record<string, number> = {};

  const exactPrinting = scraper instanceof SinglesCatalogueScraper || scraper instanceof MtgMateScraper
    || scraper instanceof CardCritterScraper || scraper instanceof GameLockerScraper
    || scraper instanceof WooCommerceScraper || scraper instanceof MagentoScraper
    || scraper instanceof ShopifyScraper && scraper.requiresExactPrinting;

  const cacheStarted = Date.now();
  const matchCache = await SourceMatchCache.load(storeId);
  const cacheLoadMs = matchCache ? Date.now() - cacheStarted : null;
  let matchCacheHits = 0;
  let matchCacheMisses = 0;

  let offerBatch: StagedOffer[] = [];
  let pendingObservations: PageObservation[] = [];
  const unmatchedPages = new Set<string>();
  let unmatchedBatch: {
    rawName: string; rawSetName: string | null; rawPrice: string | null;
    sourceUrl: string; reason: string;
  }[] = [];

  /**
   * Persist one batch of matched offers, then the page observations they belong to.
   *
   * Offers are written first and in a separate committed statement, so a page is
   * never marked verified before its offers are durable. The observations then land
   * in the same short transaction as the stage page keys that scope delisting.
   */
  const flush = async (force = false): Promise<void> => {
    // Drain the adapter's buffer on every call, even when nothing is flushed yet.
    // A page can be fetched and yield no offers, so observations must not depend on
    // the offer batch filling up.
    if (typeof scraper.takePageObservations === "function") {
      pendingObservations.push(...scraper.takePageObservations());
    }
    if (!force
      && offerBatch.length < STAGE_BATCH_SIZE
      && pendingObservations.length < 1000
      && unmatchedBatch.length < STAGE_BATCH_SIZE) return;
    if (offerBatch.length > 0) {
      const batch = offerBatch;
      offerBatch = [];
      await stageOfferBatch(runId, storeId, batch);
    }
    // A failed fetch is still an observation: it must record the failure so the
    // page backs off, and must never be recorded as verified.
    if (pendingObservations.length > 0) {
      const observations = pendingObservations;
      pendingObservations = [];
      if (incremental && scraper.pageSchedule) {
        const safeObservations = scraper.preservePagesWithUnmatched
          ? observations.map((o) => unmatchedPages.has(o.pageKey) ? { ...o, verified: false, error: "unmatched_offers" } : o)
          : observations;
        await stagePageObservations(runId, storeId, safeObservations, scraper.pageSchedule);
      }
    }
    if (unmatchedBatch.length > 0) {
      const rows = unmatchedBatch;
      unmatchedBatch = [];
      await stageUnmatched(storeId, rows);
    }
  };

  let crawlError: unknown = null;
  try {
    for await (const card of scraper.scrapeAll()) {
      total++;
      // Reuse a verified mapping when the source product and every matching input
      // are unchanged. Test doubles and hand-built matchers have no diagnose(); a
      // listing is still ingested, it simply gets the generic cause.
      const cached = matchCache?.lookup(card, exactPrinting) ?? null;
      let result: MatchResult;
      let reason: string | null = null;
      if (cached) {
        matchCacheHits++;
        result = { printingId: cached.printingId, matchType: cached.matchType, confidence: cached.confidence };
        reason = cached.reason;
      } else {
        result = matchSourceCard(matcher, card, exactPrinting);
        matchCacheMisses++;
        if (!result.printingId) {
          reason = typeof matcher.diagnose === "function" ? matcher.diagnose(card) : "no_exact_printing";
        }
        matchCache?.record(card, exactPrinting, result, reason);
      }

      byMatchType[result.matchType] = (byMatchType[result.matchType] ?? 0) + 1;

      if (result.printingId) {
        offerBatch.push(buildStagedOffer(storeId, card, result.printingId));
        totalConfidence += result.confidence;
        matched++;
      } else {
        if (incremental && scraper.preservePagesWithUnmatched) unmatchedPages.add(card.sourcePageKey ?? canonicalPageKey(card.sourceUrl));
        const cause = reason ?? "no_exact_printing";
        unmatchedReasons[cause] = (unmatchedReasons[cause] ?? 0) + 1;
        unmatchedBatch.push(buildUnmatchedRow(storeId, card, cause));
        unmatched++;
      }

      if (Date.now() - lastProgressAt >= 30_000) {
        log.info({ store: storeId, total, matched, unmatched, duration_ms: Date.now() - startedAt },
          "Store scrape progress");
        lastProgressAt = Date.now();
      }

      await flush();
      if (options.onCheckpoint && CHECKPOINT_PUBLISH_MINUTES > 0
        && Date.now() - lastCheckpointAt >= CHECKPOINT_PUBLISH_MINUTES * 60_000) {
        lastCheckpointAt = Date.now();
        try {
          await flush(true);
          const checkpoint = await publishStagedCheckpoint(runId);
          if (checkpoint.affectedCardIds.length > 0) {
            await options.onCheckpoint(checkpoint.affectedCardIds, `checkpoint:${storeId}`);
          }
        } catch (err) {
          log.warn({ err, store: storeId, run: runId },
            "Intermediate publication checkpoint failed - crawl continues and final publication can still succeed");
        }
      }
    }
  } catch (err) {
    crawlError = err;
    if (storeId === "heretics_haven" && err instanceof RetryableHttpError && err.status === 429) {
      await recordRateLimit(storeId, err.retryAfterMs);
    }
    log.error({ err, store: storeId, total, matched },
      "Store crawl failed");
  }

  // Always drain the final batch, including after a failed crawl: the staging write
  // is what makes the retrieved offers durable either way.
  try {
    await flush(true);
  } catch (err) {
    crawlError ??= err;
    log.error({ err, store: storeId }, "Could not flush the final staging batch");
  }

  /**
   * Decide whether a failed crawl may still publish.
   *
   * Only a *retrieval* failure may publish what it retrieved: a timeout, a dropped
   * connection, an exhausted 429/502/503/504, or a bot challenge that never cleared.
   * Those are infrastructure, the pages that did arrive are trustworthy, and
   * discarding them throws away real work.
   *
   * Anything else — a parser exception, a malformed or unrecognisable payload, a
   * scraper contract violation, an unexpected error — means we do not know what the
   * body was. Publishing it could replace a good catalogue with a mis-parsed one, so
   * the staged run is discarded and the previous inventory stands untouched. This is
   * exactly the distinction a "publish partial" design has to get right.
   */
  const recoverable = crawlError === null
    || isTransientFetchError(crawlError)
    || crawlError instanceof ChallengeDetectedError;
  if (crawlError !== null && !recoverable) {
    await discardStage(runId, "systemic-crawl-failure");
    await matchCache?.persist();
    log.error(
      { store: storeId, total, matched, err: String(crawlError) },
      "Systemic crawl failure — staged work discarded and previous inventory retained",
    );
    throw crawlError;
  }

  // A source that returns no verifiable printing must not replace its inventory.
  if (exactPrinting && matched === 0 && total > 0
    && !(storeId === "heretics_haven" && crawlError instanceof RetryableHttpError && crawlError.status === 429)
    && !(scraper instanceof CardCritterScraper && scraper.confirmedEmpty)) {
    await discardStage(runId, "no-verified-printings");
    await matchCache?.persist();
    throw new Error(`No verified printings for ${storeId}; inventory retained`);
  }

  const verifiedEmpty = scraper instanceof CardCritterScraper && scraper.confirmedEmpty;
  const previous = await previousInStockCount(storeId, runId, incremental).catch(() => 0);
  // An incremental run that verified only empty pages is healthy, not "zero
  // products": there was nothing to find (or the verified pages genuinely sold
  // out), and saying otherwise would suppress both restocks and delistings.
  const healthOk = classifyStoreHealth(total, matched) === "ok"
    || (incremental && total === 0);
  const crawlComplete = scraper.crawlComplete !== false && crawlError === null;
  // Page-level delisting trusts each verified page, while whole-store delisting
  // keeps the conservative catastrophic-shrink guard.
  const pagesReliable = pageDelistReliable({ incremental, verifiedEmpty, total, matched, previous });
  const reliable = crawlComplete && (verifiedEmpty || (healthOk && matched >= previous / 2));

  await completeStagedRun(runId, {
    total, matched, unmatched,
    durationMs: Date.now() - startedAt,
    crawlComplete,
    budgetExhausted: scraper.budgetExhausted === true,
    // A positively verified empty catalogue may delist; "retrieved nothing" may not.
    verifiedEmpty,
    reliable,
    pagesReliable,
    httpRequests: crawlStats.httpRequests,
    httpRequestsSkipped: crawlStats.requestsSkipped,
    targetsDiscovered: incremental ? crawlStats.targetsDiscovered : null,
    targetsVerified: incremental ? crawlStats.targetsVerified : null,
    targetsSkipped: incremental ? crawlStats.targetsSkipped : null,
    targetsOverdue: incremental ? crawlStats.targetsOverdue : null,
    matchCacheHits, matchCacheMisses, unmatchedReasons,
    cacheLoadMs, cachePersistMs: null,
  });

  if (scraper instanceof ShopifyScraper && ["hoko_collectables", "urban_empire", "heretics_haven"].includes(storeId)) {
    await db.execute(sql`UPDATE scrape_runs SET source_diagnostics = ${JSON.stringify(scraper.sourceDiagnostics)}::jsonb WHERE id = ${runId}`);
  }
  if (scraper instanceof BzaarIncrementalScraper) {
    await db.execute(sql`UPDATE scrape_runs SET source_diagnostics = ${JSON.stringify({ unsupportedFinishes: scraper.unsupportedFinishes })}::jsonb WHERE id = ${runId}`);
  }

  let summary: PublicationSummary | null = null;
  try {
    summary = await publishStagedRun(runId);
  } catch (err) {
    // The stage is intact and will be recovered on the next invocation.
    await matchCache?.persist();
    throw err;
  }

  // Publication already committed. Cache persistence and cooldown cleanup are
  // derived housekeeping and must not throw away the publication result.
  const cachePersistStarted = Date.now();
  let cachePersistMs: number | null = null;
  try {
    await matchCache?.persist();
    cachePersistMs = matchCache ? Date.now() - cachePersistStarted : null;
  } catch (err) {
    log.error({ err, store: storeId, run: runId }, "Match cache persistence failed after publication");
  }
  if (cachePersistMs !== null) {
    await db.execute(sql`UPDATE scrape_runs SET cache_persist_ms = ${cachePersistMs} WHERE id = ${runId}`)
      .catch(() => undefined);
  }

  const rate = matchRate(matched, total);
  // Nothing being due is a healthy incremental run, not an empty catalogue.
  const nothingDue = incremental && total === 0 && crawlStats.requestsSkipped > 0;
  const issue = storeId === "heretics_haven" && crawlError instanceof RetryableHttpError && crawlError.status === 429 ? "rate_limited"
    : nothingDue ? "ok"
    : crawlError !== null || scraper.crawlComplete === false || scraper.budgetExhausted === true
      ? "partial"
      : (!reliable && matched > 0 && classifyStoreHealth(total, matched) === "ok")
        ? "partial" : classifyStoreHealth(total, matched);

  if (storeId === "heretics_haven" && crawlError === null && scraper.crawlComplete !== false) {
    await clearSourceCooldown(storeId).catch((err) => {
      log.warn({ err, store: storeId }, "Could not clear source cooldown after publication");
    });
  }

  if (issue !== "ok") {
    log.error({ store: storeId, total, matched, match_rate: rate, issue,
      budget_exhausted: scraper.budgetExhausted === true }, "Store health check failed");
  }

  const affectedCardIds = [
    ...(summary?.affectedCardIds ?? []),
    ...recovered.flatMap((run) => run.affectedCardIds),
  ];
  // De-duplicate so a large nightly run does not hand publication a list with
  // thirty thousand repeats.
  const affected = [...new Set(affectedCardIds)];

  log.info(
    {
      store: storeId, total, matched, unmatched, match_rate: rate,
      avg_confidence: matched > 0 ? +(totalConfidence / matched).toFixed(3) : 0,
      by_match_type: byMatchType,
      duration_ms: Date.now() - startedAt,
      complete: scraper.crawlComplete,
      reliable,
      mode: incremental ? "incremental" : "full",
      http_requests: crawlStats.httpRequests,
      downloaded_bytes: crawlStats.downloadedBytes,
      requests_skipped: crawlStats.requestsSkipped,
      targets: incremental ? {
        discovered: crawlStats.targetsDiscovered,
        verified: crawlStats.targetsVerified,
        skipped: crawlStats.targetsSkipped,
        overdue: crawlStats.targetsOverdue,
      } : undefined,
      budget_exhausted: scraper.budgetExhausted === true,
      match_cache: matchCache
        ? { ...matchCache.stats, load_ms: cacheLoadMs, persist_ms: cachePersistMs }
        : { disabled: true },
      offers: summary
        ? { inserted: summary.offersInserted, reverified: summary.offersReverified,
            unchanged: summary.offersUnchanged, removed: summary.offersRemoved }
        : undefined,
      recovered_runs: recovered.length,
      affected_cards: affected.length,
      unmatched_reasons: unmatchedReasons,
      crawl_error: crawlError === null ? undefined : String(crawlError),
    },
    "Store scrape complete",
  );

  // `matched` is the floor: every matched listing becomes (or collapses into) a
  // re-verified offer, so a non-empty run can never be mistaken for a no-op.
  return {
    storeId, total, matched, issue,
    changes: Math.max((summary?.offersInserted ?? 0) + (summary?.offersReverified ?? 0)
      + (summary?.offersRemoved ?? 0), matched),
    affectedCardIds: affected,
    budgetExhausted: scraper.budgetExhausted === true,
    published: summary?.published === true,
  };
}

// ── Row builders ──────────────────────────────────────────────────────────────

/** The source-offer row staged for publication. */
export function buildStagedOffer(
  storeId: string,
  card: ScrapedCard,
  printingId: string,
): StagedOffer {
  return {
    printingId,
    storeId,
    // Null for a directly scraped retailer, which keeps every existing row — and
    // every query that filters on store_id — meaning what it meant before.
    sellerId: card.sellerId ?? null,
    sellerName: card.sellerName ?? null,
    priceAud: card.price,
    shippingAud: card.shippingCost ?? null,
    inventoryQuantity: card.inventoryQuantity ?? null,
    variantId: card.variantId ?? null,
    stockQty: card.stockQty ?? card.inventoryQuantity ?? null,
    originalPrice: card.originalPrice ?? null,
    sourceMetadata: {
      productId: card.sourceProductId ?? null,
      variantId: card.sourceVariantId ?? null,
      ...(card.sourceTitle ? { title: card.sourceTitle } : {}),
      sku: card.sourceSku ?? null,
      createdAt: card.sourceCreatedAt ?? null,
      modifiedAt: card.sourceModifiedAt ?? null,
    },
    priceType: card.priceType,
    condition: card.condition,
    inStock: card.inStock,
    url: card.sourceUrl,
    offerIdentity: offerIdentityOf(card),
  };
}

/** Kept for callers that build the published row directly. */
export function buildPriceRow(
  storeId: string,
  card: ScrapedCard,
  printingId: string,
): typeof schema.storePrices.$inferInsert {
  const offer = buildStagedOffer(storeId, card, printingId);
  return {
    printingId: offer.printingId,
    storeId: offer.storeId,
    sellerId: offer.sellerId ?? null,
    sellerName: offer.sellerName ?? null,
    priceAud: offer.priceAud,
    shippingAud: offer.shippingAud ?? null,
    inventoryQuantity: offer.inventoryQuantity ?? null,
    variantId: offer.variantId ?? null,
    stockQty: offer.stockQty ?? null,
    originalPrice: offer.originalPrice ?? null,
    sourceMetadata: offer.sourceMetadata as never,
    priceType: offer.priceType,
    condition: offer.condition,
    inStock: offer.inStock,
    url: offer.url ?? null,
  };
}

function buildUnmatchedRow(
  _storeId: string,
  card: ScrapedCard,
  reason: string,
): { rawName: string; rawSetName: string | null; rawPrice: string | null; sourceUrl: string; reason: string } {
  return {
    rawName: card.sourceTitle ?? card.rawName,
    rawSetName: card.setName,
    rawPrice: card.price,
    sourceUrl: card.sourceUrl,
    reason,
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────

export type StoreLane = "fast" | "medium" | "heavy" | "game-locker" | "marketplace";

export interface StoreRunOptions {
  /** Restrict the run to these ids. Used by the Game Locker cron and manual runs. */
  only?: readonly string[];
  /** Restrict the run to particular lanes, so a fast-store tick can be a short job. */
  lanes?: readonly StoreLane[];
  /** Ignore the persisted schedule. Used by explicit/manual invocations. */
  force?: boolean;
  /** Override the configured publication cadence for this run. */
  publishPerStore?: boolean;
}

export async function runAllStores(options: StoreRunOptions = {}): Promise<void> {
  const fastOnly = options.lanes?.length === 1 && options.lanes[0] === "fast";
  await scrapeAllStores(options);
  // Keep the fast-lane scheduler job short so queued Game Locker/eBay/market
  // work is not held up by derived-data rebuilds; the slow-lane job refreshes them.
  if (!fastOnly) {
    await refreshInventorySnapshot().catch((err) =>
      log.error({ err }, "Inventory snapshot refresh failed after store pass"));
  }
}

/**
 * Run one source on its own schedule (the Game Locker cron and manual invocations).
 * `force` ignores the source-level cadence: the page-level scheduler inside the
 * crawl already decides whether any of its targets are due, and a separate cron
 * exists precisely so that decision is made more often than once a day.
 */
export async function runSource(storeId: string): Promise<void> {
  await scrapeAllStores({ only: [storeId], force: true });
  await refreshInventorySnapshot().catch((err) =>
    log.error({ err, store: storeId }, "Inventory snapshot refresh failed after source run"));
}

async function scrapeAllStores(options: StoreRunOptions): Promise<void> {
  await seedStores();

  const allEnabled = await db
    .select()
    .from(schema.stores)
    .where(eq(schema.stores.scraperEnabled, true));

  if (allEnabled.length === 0) {
    log.info("No stores with scraperEnabled = true — done");
    return;
  }

  const candidates = (options.only?.length
    ? allEnabled.filter((store) => options.only!.includes(store.id))
    : allEnabled).filter((store) => Boolean(SCRAPERS[store.id]));
  await ensureSchedules(candidates.map((store) => store.id));
  const due = options.force
    ? new Set(candidates.map((store) => store.id))
    : await dueSources(candidates.map((store) => store.id));
  const cooldown = candidates.some((store) => store.id === "heretics_haven") && await sourceInCooldown("heretics_haven");
  if (cooldown) log.info({ store: "heretics_haven" }, "Source in cooldown — skipped");
  const enabledStores = candidates.filter((store) => due.has(store.id) && !(store.id === "heretics_haven" && cooldown));
  if (enabledStores.length < candidates.length) {
    log.info(
      { skipped_not_due: candidates.filter((store) => !due.has(store.id)).map((store) => store.id) },
      "Sources not yet due — skipped by the persisted schedule",
    );
  }
  if (enabledStores.length === 0) {
    log.info("No sources are due — done");
    return;
  }

  // Group stores by how many requests their adapter needs. Website publication is
  // per store by default, or per lane when STORE_PUBLISH_PER_STORE is false.
  //
  // Grouping is by adapter, not by listing count: request count is what decides
  // duration, and the two disagree wildly. Game Locker holds ~430k offers but needs
  // 100,073 requests (one per card); a Shopify store holding 50k products needs a few
  // hundred cursored queries.
  //
  // Game Locker is its own lane. It holds the same share of the catalogue as every
  // other store combined but needs an order of magnitude more requests, so while it
  // runs it owns the box's slow disks.
  const gameLockerIds = new Set(["game_locker"]);
  const marketplaceIds = new Set(["bzaar", "fetch_tcg"]);
  const heavyIds = new Set(crystalCommerceStores().map((c) => c.id));
  // One page per set (Playwright), one page per product (WooCommerce), or one page per
  // 36 listings (Magento): slow, but not hours.
  const mediumIds = new Set([...wooCommerceStores().map((c) => c.id), ...magentoStores().map((c) => c.id), "mtg_mate"]);
  const laneFor = (storeId: string): StoreLane => {
    if (gameLockerIds.has(storeId)) return "game-locker";
    if (marketplaceIds.has(storeId)) return "marketplace";
    if (heavyIds.has(storeId)) return "heavy";
    if (mediumIds.has(storeId)) return "medium";
    return "fast";
  };
  const selectedLanes = options.lanes ? new Set(options.lanes) : null;
  const scopedStores = selectedLanes
    ? enabledStores.filter((store) => selectedLanes.has(laneFor(store.id)))
    : enabledStores;
  if (scopedStores.length === 0) {
    log.info({ lanes: options.lanes }, "No sources due in requested lanes — done");
    return;
  }
  const gameLockerStores = scopedStores.filter((s) => laneFor(s.id) === "game-locker");
  const marketplaceStores = scopedStores.filter((s) => laneFor(s.id) === "marketplace");
  const heavyStores = scopedStores.filter((s) => laneFor(s.id) === "heavy");
  const mediumStores = scopedStores.filter((s) => laneFor(s.id) === "medium");
  const fastStores = scopedStores.filter((s) => laneFor(s.id) === "fast");

  const matcher = await getSharedCardMatcher();

  log.info(
    {
      fast: fastStores.map((s) => s.id),
      medium: mediumStores.map((s) => s.id),
      heavy: heavyStores.map((s) => s.id),
      gameLocker: gameLockerStores.map((s) => s.id),
      marketplace: marketplaceStores.map((s) => s.id),
      concurrency: STORE_CONCURRENCY,
      fast_concurrency: FAST_STORE_CONCURRENCY,
    },
    "Starting store scrapes",
  );

  // Serialize listing refreshes so lanes never run competing publication passes.
  // A failed refresh must not prevent subsequent stores from publishing.
  let refreshChain = Promise.resolve();
  const queueRefresh = (reason: string, storeIds: readonly string[], cardIds: readonly string[]) => {
    const next = refreshChain.then(() => refreshPrices(reason, storeIds, cardIds));
    refreshChain = next.catch((err) => log.error({ err, reason }, "Store publication failed"));
    return refreshChain;
  };
  const publishStores = async (reason: string, health: StoreHealth[]) => {
    const publishable = health.filter((store) =>
      store.published === true || (store.issue !== "error" && (store.changes ?? store.total) > 0));
    if (publishable.length === 0) return;
    const published = publishable.map((store) => store.storeId);
    const cards = [...new Set(publishable.flatMap((store) => store.affectedCardIds ?? []))];
    await queueRefresh(reason, published, cards);
  };
  const publishPerStore = options.publishPerStore ?? STORE_PUBLISH_PER_STORE;

  // Keep Game Locker and marketplace work behind the completed fast lane, as before.
  let openGameLocker!: () => void;
  const fastGroupPublished = new Promise<void>((resolve) => {
    openGameLocker = resolve;
  });
  const runLane = (group: string, stores: typeof fastStores, concurrency: number, priority: number) => {
    const slots = group === "fast" ? fastStoreSlots : otherStoreSlots;
    return mapWithConcurrency(stores, concurrency, async (store) => {
      const onCheckpoint = (cardIds: readonly string[], reason: string) =>
        queueRefresh(reason, [store.id], cardIds);
      const release = await slots.acquire(priority);
      let health: StoreHealth;
      try {
        health = await scrapeStore(store.id, matcher, onCheckpoint);
      } finally {
        release();
      }
      if (publishPerStore) await publishStores(`store:${store.id}`, [health]);
      return health;
    }).then(async (health) => {
      if (health.length > 0) logLaneDone(group, health);
      if (!publishPerStore) await publishStores(`group:${group}`, health);
      return health;
    });
  };

  // Fast stores use their own lightweight pool and finish/publish first; everything
  // else then shares STORE_CONCURRENCY slots. Game Locker and marketplaces take
  // priority over slow medium/heavy stores once the fast group is complete.
  const fastLane = runLane("fast", fastStores, FAST_STORE_CONCURRENCY, 0).finally(openGameLocker);
  const mediumLane = fastGroupPublished.then(() => runLane("medium", mediumStores, 1, 2));
  const heavyLane = fastGroupPublished.then(() => runLane("heavy", heavyStores, 1, 2));
  const gameLockerLane = fastGroupPublished.then(() => runLane("game-locker", gameLockerStores, 1, 1));
  const marketplaceLane = fastGroupPublished.then(() => runLane("marketplace", marketplaceStores, 1, 1));

  const [fastHealth, mediumHealth, heavyHealth, gameLockerHealth, marketplaceHealth] = await Promise.all([
    fastLane, mediumLane, heavyLane, gameLockerLane, marketplaceLane,
  ]);

  logLaneDone("all", [...fastHealth, ...mediumHealth, ...heavyHealth, ...gameLockerHealth, ...marketplaceHealth]);
  if (!options.lanes || options.lanes.some((lane) => lane !== "fast")) {
    await refreshMarket().catch((err) => log.error({ err }, "Prospective market refresh failed"));
  }
}

/**
 * Runs one store end to end. Safe to run many at once: `matcher` is read-only once
 * built, each store writes only its own store_id rows, and BaseScraper's rate limiter
 * is per-instance so every store keeps its own pacing against its own host.
 *
 * Errors are caught, never rethrown, so one failure can't abort the others via
 * mapWithConcurrency's fail-fast.
 */
async function scrapeStore(
  storeId: string,
  matcher: CardMatcher,
  onCheckpoint?: (cardIds: readonly string[], reason: string) => Promise<void>,
): Promise<StoreHealth> {
  const factory = SCRAPERS[storeId];
  if (!factory) {
    log.warn({ store: storeId }, "No scraper registered for store — skipping");
    return { storeId, total: 0, matched: 0, issue: "error" };
  }

  const scraper = factory();
  let health: StoreHealth = { storeId, total: 0, matched: 0, issue: "error" };
  try {
    // One source at a time, not one run at a time. This is what lets the daily pool
    // and the Game Locker cron coexist without a long crawl blocking the fast lane.
    const ran = await withSourceScrapeLock(storeId, async () => {
      if (await sourceInCooldown(storeId)) {
        log.info({ store: storeId }, "Source in cooldown — skipped");
        return;
      }
      await recordSourceStart(storeId).catch((err: unknown) =>
        log.warn({ err, store: storeId }, "Could not record source start"));
      try {
        health = await runStore(storeId, scraper, matcher, onCheckpoint ? { onCheckpoint } : {});
        await recordSourceRun(storeId, health.issue).catch((err: unknown) =>
          log.warn({ err, store: storeId }, "Could not record source completion"));
      } catch (err) {
        await recordSourceRun(storeId, "error").catch(() => undefined);
        throw err;
      }
    });
    if (!ran) {
      log.warn({ store: storeId }, "This source is already running — skipping it this invocation");
      return { storeId, total: 0, matched: 0, issue: "error" };
    }
    return health;
  } catch (err) {
    log.error({ err, store: storeId }, "Fatal error scraping store");
    // Keep whatever the store managed to publish: a partial run that failed after
    // publication must not hide its affected cards from derived-data refresh.
    return {
      storeId,
      total: health.total,
      matched: health.matched,
      issue: "error",
      changes: health.changes,
      affectedCardIds: health.affectedCardIds,
      published: health.published,
    };
  } finally {
    await scraper.close();
  }
}

function logLaneDone(lane: string, health: StoreHealth[]): void {
  const unhealthy = health.filter((h) => h.issue !== "ok");
  log.info(
    {
      lane, total_stores: health.length, unhealthy_count: unhealthy.length,
      unhealthy: unhealthy.map((h) => ({ store: h.storeId, issue: h.issue })),
      budget_exhausted: health.filter((h) => h.budgetExhausted).map((h) => h.storeId),
    },
    lane === "all" ? "All stores done" : "Store lane done",
  );
}

/**
 * store_prices has just been rewritten, so the card-row price aggregates and the
 * public listing table are stale. Publication is scoped to the cards that actually
 * changed; only a very large change set falls back to a full rebuild.
 *
 * Deliberately not inside computeMarketStats() and not behind MARKET_STATS_ENABLED —
 * it reads store_prices, never price_history, which is what that flag holds back.
 *
 * Failure here must not fail the scrape: the prices themselves are committed and
 * correct, and a stale aggregate is a far smaller problem than a run marked failed.
 */
async function refreshPrices(reason: string, storeIds: readonly string[], cardIds: readonly string[]): Promise<void> {
  try {
    await refreshCardPrices(cardIds.length > 0 ? { cardIds } : { storeIds });
  } catch (err) {
    log.error({ err, reason }, "Card price aggregate refresh failed — search prices are stale until the next run");
  }
  // What the site reads listings from. Never throws; on failure the previous copy keeps serving.
  await publishCardListings(cardIds, reason);
  if (cardIds.length > 0) await requestWebRevalidation(reason);
}

// Only run when invoked directly (pnpm scrape:stores), not when imported by index.ts
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runAllStores().then(() => process.exit(0)).catch((err) => {
    log.error({ err }, "Store scrape run failed");
    process.exit(1);
  });
}
