/**
 * Scraper service entry point — runs as a long-lived process.
 *
 * Schedules:
 *   3 AM daily → Scryfall bulk import (refreshes card/printing data + USD prices)
 *   5 AM daily → Store scrapers → writes to store_prices + price_history
 *   6 AM daily → eBay AU import → writes to store_prices + price_history
 *   7 AM daily → Market stats computation (scrymarket prices, movers, set values)
 *
 * On startup: if the cards table is empty, runs the Scryfall import immediately
 * so the service is usable without a manual bootstrap step.
 */

import { initializeDiscovery } from "./market/initialize-discovery.js";
import { refreshMarket } from "./market/refresh-market.js";
import cron from "node-cron";
import { count } from "drizzle-orm";
import { db, schema } from "./lib/db.js";
import { CRON_TIMEZONE, CRON_SCRYFALL, CRON_STORES_TICK, CRON_EBAY, CRON_MARKET, CRON_GAME_LOCKER, EBAY_STORE_ID } from "./lib/config.js";
import {
  dueSources,
  ensureSchedules,
  listStaleSources,
  recordSourceRun,
  recordSourceStart,
} from "./lib/scheduling.js";
import { refreshCardPrices } from "./market/refresh-card-aggregates.js";
import { refreshInventorySnapshot } from "./market/inventory-snapshot.js";
import { runScryfallImport } from "./scryfall/bulk-import.js";
import { invalidateCardMatcher } from "./lib/card-matcher-cache.js";
import { SerialJobQueue } from "./lib/job-queue.js";
import { runAllStores, runSource } from "./stores/run-all.js";
import { pruneMatchCache } from "./lib/match-cache.js";
import { prunePageState } from "./lib/page-state.js";
import { MATCH_CACHE_RETENTION_DAYS } from "./lib/config.js";
import { runEbayImport } from "./ebay/ebay-import.js";
import { computeMarketStats, refreshSetCardDaily } from "./market/compute-market-stats.js";
import { refreshPrintingDaily } from "./market/refresh-printing-daily.js";
import { pruneDelistedListings } from "./market/prune-delisted-listings.js";
import { prunePriceHistory } from "./market/prune-price-history.js";
import { logger } from "./lib/logger.js";
import { importSealedCatalogue } from "./sealed/import.js";
import { scrapeAllSealed } from "./sealed/scrape.js";

const log = logger.child({ component: "scheduler" });
// One in-process heavy job at a time: overlapping Scryfall/store/Game Locker/eBay
// passes each built their own matcher/caches and exhausted the heap.
const jobs = new SerialJobQueue((job) =>
  log.info({ job }, "Scheduled job already active or queued — skipping duplicate tick"));

/**
 * Check the persisted source schedule instead of blindly running at one fixed
 * minute: a restart or queue delay during 6 AM should catch up immediately, and
 * a run that started late still gets a full cadence from its start time.
 */
const SEALED_SOURCE_ID = "sealed_scrape";

const runSealedIfDue = async (trigger: string): Promise<void> => {
  try {
    await ensureSchedules([SEALED_SOURCE_ID]);
    const due = await dueSources([SEALED_SOURCE_ID]);
    if (!due.has(SEALED_SOURCE_ID)) return;
  } catch (err) {
    log.warn({ err }, "Could not check sealed scrape schedule");
    return;
  }
  void jobs.run("sealed-scrape", async () => {
    log.info({ trigger }, "Sealed scrape — refreshing sealed retailer listings");
    try {
      await recordSourceStart(SEALED_SOURCE_ID);
      const result = await scrapeAllSealed();
      await recordSourceRun(SEALED_SOURCE_ID, "ok");
      log.info(result, "Sealed scrape run complete");
    } catch (err) {
      await recordSourceRun(SEALED_SOURCE_ID, "error").catch(() => undefined);
      log.error({ err }, "Sealed scrape failed");
    }
  }, { priority: 2 });
};

const runEbayIfDue = async (trigger: string): Promise<void> => {
  try {
    await ensureSchedules([EBAY_STORE_ID]);
    const due = await dueSources([EBAY_STORE_ID]);
    if (!due.has(EBAY_STORE_ID)) return;
  } catch (err) {
    log.warn({ err }, "Could not check eBay source schedule");
    return;
  }
  void jobs.run("ebay", async () => {
    log.info({ trigger }, "eBay cron — running eBay AU import");
    try {
      await recordSourceStart(EBAY_STORE_ID);
      await runEbayImport();
      await recordSourceRun(EBAY_STORE_ID, "ok");
    } catch (err) {
      await recordSourceRun(EBAY_STORE_ID, "error").catch(() => undefined);
      log.error({ err }, "eBay import failed");
    }
  }, { priority: 2 });
};

async function main(): Promise<void> {
  log.info("MTGMarket scraper service starting");

  // Bootstrap: run Scryfall import if DB is empty
  const [{ value: cardCount }] = await db
    .select({ value: count() })
    .from(schema.cards);

  if (Number(cardCount) === 0) {
    log.info("Database is empty — running initial Scryfall import");
    invalidateCardMatcher();
    try {
      await runScryfallImport();
    } finally {
      invalidateCardMatcher();
    }
  } else {
    log.info({ card_count: Number(cardCount) }, "Database has cards — skipping bootstrap");
  }

  const cronOptions = { timezone: CRON_TIMEZONE };

  cron.schedule(CRON_SCRYFALL, () => {
    void jobs.run("scryfall", async () => {
      log.info("Scryfall cron — running Scryfall import");
      // Drop the cached index so its heap is available to the import, then rebuild
      // lazily on the next scrape.
      invalidateCardMatcher();
      try {
        await runScryfallImport();
      } catch (err) {
        log.error({ err }, "Scryfall import failed");
      } finally {
        invalidateCardMatcher();
      }
    }, { priority: 1 });
  }, cronOptions);

  // Separate from singles; a failure never blocks the singles jobs.
  cron.schedule("30 3 * * *", () => {
    void jobs.run("sealed-catalogue", async () => {
      try { await importSealedCatalogue(); }
      catch (err) { log.error({ err }, "MTGJSON sealed catalogue refresh failed"); }
    }, { priority: 2 });
  }, cronOptions);
  cron.schedule("0 4 * * *", () => { void runSealedIfDue("cron"); }, cronOptions);

  const runScheduledStores = (trigger: string) => {
    // Shopify/API stores are lightweight; give them their own queued job so a
    // queued slow lane cannot sit in front of them. The slow lanes stay queued
    // behind Game Locker/eBay/market jobs and never overlap the fast pool.
    const fastDone = jobs.run("stores-fast", async () => {
      log.info({ trigger }, "Store scheduler tick - checking due sources");
      try {
        const stale = await listStaleSources();
        if (stale.length > 0) {
          log.warn({ stale, count: stale.length }, "Failed or stale scrape sources need attention");
        }
      } catch (err) {
        log.warn({ err }, "Could not check source schedule health");
      }
      try {
        await runAllStores({ lanes: ["fast"] });
      } catch (err) {
        log.error({ err, trigger }, "Fast store scrape failed");
      }
      await runEbayIfDue(trigger);
      await runSealedIfDue(trigger);
    }, { priority: 0 }).catch((err) => log.error({ err, trigger }, "Fast store scheduler job failed"));

    // Game Locker's 24h page ceiling needs priority over eBay/market maintenance;
    // the dedicated Game Locker cron uses the same source lock and force path.
    const gameLockerDone = jobs.run("stores-game-locker", async () => {
      try {
        await runAllStores({ lanes: ["game-locker"] });
      } catch (err) {
        log.error({ err, trigger }, "Game Locker lane scrape failed");
      }
    }, { priority: 1 }).catch((err) => log.error({ err, trigger }, "Game Locker lane job failed"));

    const slowDone = jobs.run("stores-slow", async () => {
      try {
        await runAllStores({ lanes: ["medium", "heavy", "marketplace"] });
      } catch (err) {
        log.error({ err, trigger }, "Slow store scrape failed");
      }
    }, { priority: 4 }).catch((err) => log.error({ err, trigger }, "Slow store scheduler job failed"));

    return Promise.all([fastDone, gameLockerDone, slowDone]);
  };

  // A frequent tick, not one fixed morning minute: persisted source schedules
  // still refresh daily sources once per day, but failures and missed runs are
  // retried within their backoff instead of waiting for the next 5 AM.
  cron.schedule(CRON_STORES_TICK, () => { void runScheduledStores("cron"); }, cronOptions);

  // Game Locker on its own cadence. Its ~100k pages are scheduled individually, so
  // this run usually fetches only the pages whose refresh is due; four runs a day
  // enforce a 72h verification ceiling that one nightly run cannot (it would be
  // 72h plus up to 24h of cron slack). It is also what stops a long crawl from
  // making tomorrow's whole store run a no-op.
  if (CRON_GAME_LOCKER.trim() !== "") {
    cron.schedule(CRON_GAME_LOCKER, () => {
      void jobs.run("game-locker", async () => {
        log.info("Game Locker cron — refreshing due pages");
        try {
          await runSource("game_locker");
        } catch (err) {
          log.error({ err }, "Game Locker incremental run failed");
        }
      }, { priority: 1 });
    }, cronOptions);
  }

  cron.schedule(CRON_EBAY, () => { void runEbayIfDue("cron"); }, cronOptions);

  cron.schedule(CRON_MARKET, () => {
    void jobs.run("market", async () => {
      // Retention cleanup and both daily summaries stay outside MARKET_STATS_ENABLED.
      // The card charts read summaries rather than triggering raw-history queries.
      // computeMarketStats() below still self-gates, so the expensive whole-table
      // pass stays paused.
      try {
        await pruneDelistedListings();
      } catch (err) {
        log.error({ err }, "Delisted offer cleanup failed");
      }
      try {
        await refreshPrintingDaily();
      } catch (err) {
        log.error({ err }, "printing_price_daily refresh failed");
      }

      log.info("Market cron — refreshing set_card_daily");
      try {
        await refreshSetCardDaily();
      } catch (err) {
        log.error({ err }, "set_card_daily refresh failed");
      }

      // After both summaries have taken what they need from today's rows. Runs every
      // night because price_history is the one table that grows without bound.
      try {
        await prunePriceHistory();
      } catch (err) {
        log.error({ err }, "Price history retention failed");
      }

      try {
        const pruned = await pruneMatchCache(MATCH_CACHE_RETENTION_DAYS);
        if (pruned > 0) log.info({ pruned }, "Pruned stale source match mappings");
      } catch (err) {
        log.error({ err }, "Match cache retention failed");
      }
      // Page state for a card URL that has not been seen for 90 days is no longer a
      // target: the product is gone, and its offers have already expired.
      try {
        await prunePageState("game_locker", 90);
      } catch (err) {
        log.error({ err }, "Game Locker page state retention failed");
      }

      // Recompute card aggregates even on a night with no scrape: a source that
      // stopped publishing would otherwise keep stale listings in the aggregates
      // forever, because the 72h freshness cutoff is applied by refreshCardPrices().
      log.info("Market cron - refreshing card price aggregates");
      try {
        await refreshCardPrices();
      } catch (err) {
        log.error({ err }, "Card price aggregate refresh failed");
      }

      await refreshMarket().catch((err) => log.error({ err }, "Prospective market refresh failed"));
      log.info("Market cron — computing market stats");
      try {
        await computeMarketStats();
      } catch (err) {
        log.error({ err }, "Market stats computation failed");
      }
    }, { priority: 2 });
  }, cronOptions);

  log.info(
    { scryfall: CRON_SCRYFALL, storesTick: CRON_STORES_TICK, ebay: CRON_EBAY, market: CRON_MARKET, tz: CRON_TIMEZONE },
    "Cron jobs scheduled. Service running.",
  );
  // Existing installations must initialize derived data without waiting for any scrape.
  await initializeDiscovery().catch((err) => log.error({err}, "Discovery initialization can be retried with initialize:discovery"));
  // Seed the stored landing totals immediately, even if a prior process left a
  // staged run behind; the next completed pass will replace it.
  await refreshInventorySnapshot({ deferWhileActive: false }).catch((err) =>
    log.error({ err }, "Initial inventory snapshot failed"));
  // Catch up overdue/retried sources immediately after a restart or deploy.
  void runScheduledStores("startup");
}

main().catch((err) => {
  log.fatal({ err }, "Fatal startup error");
  process.exit(1);
});
