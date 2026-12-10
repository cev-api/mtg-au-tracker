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
import { CRON_TIMEZONE, CRON_SCRYFALL, CRON_STORES, CRON_EBAY, CRON_MARKET } from "./lib/config.js";
import { runScryfallImport } from "./scryfall/bulk-import.js";
import { runAllStores } from "./stores/run-all.js";
import { runEbayImport } from "./ebay/ebay-import.js";
import { computeMarketStats, refreshSetCardDaily } from "./market/compute-market-stats.js";
import { refreshPrintingDaily } from "./market/refresh-printing-daily.js";
import { pruneDelistedListings } from "./market/prune-delisted-listings.js";
import { prunePriceHistory } from "./market/prune-price-history.js";
import { logger } from "./lib/logger.js";

const log = logger.child({ component: "scheduler" });

async function main(): Promise<void> {
  log.info("Scrymarket scraper service starting");

  // Bootstrap: run Scryfall import if DB is empty
  const [{ value: cardCount }] = await db
    .select({ value: count() })
    .from(schema.cards);

  if (Number(cardCount) === 0) {
    log.info("Database is empty — running initial Scryfall import");
    await runScryfallImport();
  } else {
    log.info({ card_count: Number(cardCount) }, "Database has cards — skipping bootstrap");
  }

  const cronOptions = { timezone: CRON_TIMEZONE };

  cron.schedule(CRON_SCRYFALL, async () => {
    log.info("Scryfall cron — running Scryfall import");
    try {
      await runScryfallImport();
    } catch (err) {
      log.error({ err }, "Scryfall import failed");
    }
  }, cronOptions);

  cron.schedule(CRON_STORES, async () => {
    log.info("Stores cron — running store scrapers");
    try {
      await runAllStores();
    } catch (err) {
      log.error({ err }, "Store scrape failed");
    }
  }, cronOptions);

  cron.schedule(CRON_EBAY, async () => {
    log.info("eBay cron — running eBay AU import");
    try {
      await runEbayImport();
    } catch (err) {
      log.error({ err }, "eBay import failed");
    }
  }, cronOptions);

  cron.schedule(CRON_MARKET, async () => {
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

    await refreshMarket().catch((err) => log.error({ err }, "Prospective market refresh failed"));
    log.info("Market cron — computing market stats");
    try {
      await computeMarketStats();
    } catch (err) {
      log.error({ err }, "Market stats computation failed");
    }
  }, cronOptions);

  log.info(
    { scryfall: CRON_SCRYFALL, stores: CRON_STORES, ebay: CRON_EBAY, market: CRON_MARKET, tz: CRON_TIMEZONE },
    "Cron jobs scheduled. Service running.",
  );
  // Existing installations must initialize derived data without waiting for any scrape.
  await initializeDiscovery().catch((err) => log.error({err}, "Discovery initialization can be retried with initialize:discovery"));
}

main().catch((err) => {
  log.fatal({ err }, "Fatal startup error");
  process.exit(1);
});
