/**
 * Run a single store scraper by ID.
 * Usage: tsx src/stores/run-store.ts <store_id>
 * Example: pnpm --filter @mtg-au/scraper scrape:store good_games
 */

import { refreshMarket } from "../market/refresh-market.js";
import { fileURLToPath } from "url";
import { CardMatcher } from "../matching/card-matcher.js";
import { SCRAPERS, runStore } from "./run-all.js";
import { STORE_REGISTRY } from "./stores.config.js";
import { seedStores } from "../seed.js";
import { refreshCardPrices } from "../market/refresh-card-aggregates.js";
import { publishCardListings } from "../market/card-listings.js";
import { refreshInventorySnapshot } from "../market/inventory-snapshot.js";
import { withSourceScrapeLock } from "../lib/db.js";
import { recordSourceRun, recordSourceStart, sourceInCooldown } from "../lib/scheduling.js";
import { requestWebRevalidation } from "../lib/web-revalidate.js";
import { logger } from "../lib/logger.js";

const log = logger.child({ component: "run-store" });

async function main() {
  const storeId = process.argv[2];
  if (!storeId) {
    log.error({ available: Object.keys(SCRAPERS) }, "Usage: tsx src/stores/run-store.ts <store_id>");
    process.exit(1);
  }

  const factory = SCRAPERS[storeId];
  if (!factory) {
    // A disabled store is registered but deliberately absent from SCRAPERS, so say
    // that rather than "no scraper" — the distinction is the whole point of the gate.
    if (STORE_REGISTRY.some((s) => s.id === storeId)) {
      log.error({ store: storeId }, "Singles scraper is intentionally disabled — refusing to scrape it");
    } else {
      log.error({ store: storeId, available: Object.keys(SCRAPERS) }, "No scraper registered for store");
    }
    process.exit(1);
  }

  // Same first step as runAllStores(). Without it, scraping a store that was
  // added to STORE_REGISTRY but never seeded fails on a store_prices FK
  // violation partway through the run.
  await seedStores();

  if (await sourceInCooldown(storeId)) {
    log.info({ store: storeId }, "Source in cooldown — skipped");
    return;
  }

  log.info("Building card matcher index");
  const matcher = new CardMatcher();
  await matcher.build();

  const scraper = factory();
  // A holder rather than a `let`: the assignment happens inside the lock callback,
  // which control-flow analysis cannot see, so a `let` narrows to `never` after it.
  const result: { health?: Awaited<ReturnType<typeof runStore>> } = {};
  try {
    // Same per-source lock the scheduler takes, so a manual run cannot race the cron
    // on the same source. A manual run ignores the schedule itself — the operator
    // asked for it explicitly.
    const ran = await withSourceScrapeLock(storeId, async () => {
      if (await sourceInCooldown(storeId)) throw new Error(`${storeId} is in cooldown`);
      await recordSourceStart(storeId);
      try {
        result.health = await runStore(storeId, scraper, matcher);
        await recordSourceRun(storeId, "manual");
      } catch (err) {
        await recordSourceRun(storeId, "error").catch(() => undefined);
        throw err;
      }
    });
    if (!ran) throw new Error(`${storeId} is already being scraped by another invocation`);
  } finally {
    await scraper.close();
  }

  // Scoped to the cards that actually changed: every store's price for those cards is
  // still compared, but unrelated card rows are not rewritten.
  const affected = result.health?.affectedCardIds ?? [];
  if (result.health?.issue === "rate_limited" && affected.length === 0) return;
  await refreshCardPrices(affected.length > 0 ? { cardIds: affected } : { storeIds: [storeId] });
  await publishCardListings(affected, `run-store:${storeId}`);
  if (affected.length > 0) await requestWebRevalidation(`run-store:${storeId}`);
  await refreshInventorySnapshot().catch((err) =>
    log.error({ err, store: storeId }, "Inventory snapshot refresh failed after run-store"));
  await refreshMarket().catch((err) => log.error({ err }, "Prospective market refresh failed"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
    // The postgres client keeps the event loop alive, so without an explicit
    // exit a finished run just hangs — indistinguishable from a stalled scrape.
    // Same reason seed.ts exits explicitly.
    .then(() => process.exit(0))
    .catch((err) => {
      log.error({ err }, "Run-store failed");
      process.exit(1);
    });
}
