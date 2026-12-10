/**
 * Store scraper orchestrator.
 *
 * For each store with scraperEnabled = true:
 *   1. Build the in-memory card matching index (once, shared across all stores)
 *   2. Open a transaction, and inside it:
 *      a. Delete existing store_prices and unmatched_cards for this store
 *      b. Run the store's scraper (async generator)
 *      c. Match each ScrapedCard to a Scryfall printing
 *      d. Bulk-insert matched prices into store_prices
 *      e. Upsert today's snapshot into price_history (insert, on conflict do nothing)
 *      f. Log unmatched cards to unmatched_cards for review
 *
 * Step 2 is one transaction so a store either replaces its data completely or
 * keeps yesterday's — see runStore() for what went wrong when it wasn't.
 *
 * Run manually:
 *   docker compose run --rm dev pnpm --filter @mtg-au/scraper scrape:stores
 */

import { audCents } from "@mtg-au/shared";
import { refreshMarket } from "../market/refresh-market.js";
import { randomUUID } from "node:crypto";
import { observeOffers } from "../market/offer-observations.js";
import { fileURLToPath } from "url";
import { eq, sql } from "drizzle-orm";
import { db, schema, withStoreScrapeLock } from "../lib/db.js";
import { BATCH_SIZE, STORE_CONCURRENCY, DELISTED_LISTING_RETENTION_DAYS } from "../lib/config.js";
import { todayISO, matchRate, mapWithConcurrency } from "../lib/utils.js";
import { CardMatcher } from "../matching/card-matcher.js";
import { matchSourceCard } from "../matching/match-source-card.js";
import { MtgMateScraper } from "./mtgmate.js";
import { CardtasticScraper } from "./cardtastic.js";
import { SinglesCatalogueScraper } from "./singles-catalogues.js";
import { CardCritterScraper } from "./cardcritter.js";
import { GrandJGamesScraper } from "./grandjgames.js";
import { GameLockerScraper } from "./gamelocker.js";
import { WooCommerceScraper } from "./woocommerce.js";
import { MagentoScraper } from "./magento.js";
import { ShopifyScraper } from "./shopify.js";
import { CrystalCommerceScraper } from "./crystalcommerce.js";
import { shopifyStores, crystalCommerceStores, wooCommerceStores, magentoStores } from "./stores.config.js";
import { seedStores } from "../seed.js";
import { refreshCardPrices } from "../market/refresh-card-aggregates.js";
import { rebuildCardListings } from "../market/card-listings.js";
import type { BaseScraper } from "./base-scraper.js";
import type { ScrapedCard } from "@mtg-au/shared";
import { logger } from "../lib/logger.js";

const log = logger.child({ component: "run-all" });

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
  game_locker: () => new GameLockerScraper(),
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

type StoreHealth = {
  storeId: string;
  total: number;
  matched: number;
  issue: "ok" | "zero_products" | "zero_matched" | "low_match_rate" | "partial" | "error";
};

/** A store matching fewer than this percentage of its listings is flagged. */
const LOW_MATCH_RATE_PERCENT = 50;

function classifyStoreHealth(total: number, matched: number): StoreHealth["issue"] {
  if (total === 0) return "zero_products";
  if (matched === 0) return "zero_matched";
  if (matchRate(matched, total) < LOW_MATCH_RATE_PERCENT) return "low_match_rate";
  return "ok";
}

export async function runStore(
  storeId: string,
  scraper: BaseScraper,
  matcher: CardMatcher,
): Promise<StoreHealth> {
  const today = todayISO();
  const startedAt = Date.now();
  const runId = randomUUID();
  await db.execute(sql`INSERT INTO scrape_runs(id, store_id) VALUES (${runId}, ${storeId})`);

  log.info({ store: storeId }, "Starting store scrape");

  type PriceRow = typeof schema.storePrices.$inferInsert;
  type UnmatchedRow = typeof schema.unmatchedCards.$inferInsert;

  let matched = 0;
  let unmatched = 0;
  let total = 0;
  let publishedReliable = false;
  let lastProgressAt = startedAt;
  let totalConfidence = 0;
  const byMatchType: Record<string, number> = {};

  /**
   * The delete and every insert run in one transaction, so a store either
   * replaces its prices completely or leaves yesterday's in place.
   *
   * Previously the delete was committed up front and rows were flushed
   * incrementally, which meant any mid-run failure published a partial
   * catalogue as if it were complete — a scraper that aborted at page 101 of
   * 446 still left 34,000 rows behind, and the web app served them.
   *
   * Rows are still flushed in BATCH_SIZE chunks rather than accumulated and
   * written at the end: buffering a whole store would hold ~100k rows per
   * scraper in Node's heap, and with STORE_CONCURRENCY stores in flight that is
   * enough to OOM the container. Postgres holds the uncommitted rows instead.
   */
  const exactPrinting = scraper instanceof SinglesCatalogueScraper || scraper instanceof MtgMateScraper || scraper instanceof CardCritterScraper || scraper instanceof GameLockerScraper || scraper instanceof WooCommerceScraper || scraper instanceof MagentoScraper || scraper instanceof ShopifyScraper && scraper.requiresExactPrinting;
  try {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('offer-source'), hashtext(${storeId}))`);
    // Retain disappeared listings as unavailable, with their last observed price/date.
    // Sources seen again are covered by this scrape's match or unmatched record.
    await tx.execute(sql`CREATE TEMP TABLE previous_store_listings ON COMMIT DROP AS SELECT * FROM store_prices WHERE store_id = ${storeId}`);
    // Preserve individual source variants for change history while the public table keeps
    // its existing cheapest comparable-offer grain. Both stages are bounded by this store.
    await tx.execute(sql`CREATE TEMP TABLE scraped_offer_input ON COMMIT DROP AS SELECT * FROM store_prices WITH NO DATA`);
    await tx.execute(sql`CREATE UNIQUE INDEX ON scraped_offer_input(printing_id, store_id, price_type,
      (COALESCE(condition,'')), (COALESCE(seller_id,'')),
      (COALESCE('variant:' || (source_metadata->>'variantId'), 'product:' || (source_metadata->>'productId'), 'url:' || url, 'offer')))`);
    // Clear stale data from previous runs. Rolled back with everything else if
    // the scrape fails.
    await tx.delete(schema.storePrices).where(eq(schema.storePrices.storeId, storeId));
    await tx.delete(schema.unmatchedCards).where(eq(schema.unmatchedCards.storeId, storeId));
    log.debug({ store: storeId }, "Cleared existing prices and unmatched cards");

    const priceBatch: PriceRow[] = [];

    const unmatchedBatch: UnmatchedRow[] = [];
    // Sellers seen this run, so a marketplace's roster stays current without a
    // reseed. Upserted at the end only, so a rolled-back scrape registers nothing.
    const seenSellers = new Map<string, string>();

    async function flushPrices(): Promise<void> {
      if (priceBatch.length === 0) return;
      // store_prices_offer_key makes one offer one row. A marketplace can list the
      // same printing twice for one seller (two catalogue entries, one card), so
      // collapse those here — cheapest wins, because that is the offer a shopper
      // would pick. Distinct sellers stay distinct, which is the point.
      const byKey = new Map<string, PriceRow>();
      for (const row of priceBatch) {
        const key = `${row.printingId}|${row.priceType}|${row.condition ?? ""}|${row.sellerId ?? ""}`;
        const prior = byKey.get(key);
        if (!prior || row.inStock && !prior.inStock || row.inStock === prior.inStock && audCents(row.priceAud) < audCents(prior.priceAud)) byKey.set(key, row);
      }
      const bySource = new Map<string, PriceRow>();
      for (const row of priceBatch) {
        const metadata = row.sourceMetadata as {variantId: string | null; productId: string | null};
        const identity = metadata.variantId ? `variant:${metadata.variantId}` : metadata.productId ? `product:${metadata.productId}` : `url:${row.url}`;
        const key = JSON.stringify([row.printingId,row.priceType,row.condition,row.sellerId,identity]);
        const prior = bySource.get(key);
        if (!prior || row.inStock && !prior.inStock || row.inStock === prior.inStock && audCents(row.priceAud) < audCents(prior.priceAud)) bySource.set(key,row);
      }
      for (const [table, rows] of [["scraped_offer_input", [...bySource.values()]], ["store_prices", [...byKey.values()]]] as const) {
        const target = sql.identifier(table);
        await tx.execute(sql`
          INSERT INTO ${target}(printing_id, store_id, seller_id, seller_name, price_aud, shipping_aud,
            price_type, condition, in_stock, url, inventory_quantity, original_price, source_metadata)
          VALUES ${sql.join(rows.map((r) => sql`(${r.printingId}, ${r.storeId}, ${r.sellerId ?? null},
            ${r.sellerName ?? null}, ${r.priceAud}, ${r.shippingAud ?? null}, ${r.priceType}, ${r.condition ?? null},
            ${r.inStock}, ${r.url ?? null}, ${r.inventoryQuantity ?? null}, ${r.originalPrice ?? null},
            ${JSON.stringify(r.sourceMetadata)}::jsonb)`), sql`, `)}
          ON CONFLICT(printing_id, store_id, price_type, (COALESCE(condition, '')), (COALESCE(seller_id, ''))
            ${table === "scraped_offer_input" ? sql`, (COALESCE('variant:' || (source_metadata->>'variantId'), 'product:' || (source_metadata->>'productId'), 'url:' || url, 'offer'))` : sql``})
          DO UPDATE SET price_aud = excluded.price_aud, in_stock = excluded.in_stock, shipping_aud = excluded.shipping_aud,
            url = excluded.url, inventory_quantity = excluded.inventory_quantity, original_price = excluded.original_price,
            source_metadata = excluded.source_metadata
          WHERE (excluded.in_stock AND NOT ${target}.in_stock)
            OR (excluded.in_stock = ${target}.in_stock AND excluded.price_aud::numeric < ${target}.price_aud::numeric)
        `);
      }
      priceBatch.length = 0;
    }

    async function flushUnmatched(): Promise<void> {
      if (unmatchedBatch.length === 0) return;
      await tx.insert(schema.unmatchedCards).values(unmatchedBatch);
      unmatchedBatch.length = 0;
    }

    for await (const card of scraper.scrapeAll()) {
      total++;
      const result = matchSourceCard(matcher, card, exactPrinting);

      byMatchType[result.matchType] = (byMatchType[result.matchType] ?? 0) + 1;

      if (result.printingId) {
        priceBatch.push(buildPriceRow(storeId, card, result.printingId));
        totalConfidence += result.confidence;
        matched++;
        if (card.sellerId && card.sellerName && !seenSellers.has(card.sellerId)) {
          seenSellers.set(card.sellerId, card.sellerName);
        }
      } else {
        unmatchedBatch.push(buildUnmatchedRow(storeId, card));
        unmatched++;
      }

      if (Date.now() - lastProgressAt >= 30_000) {
        log.info({ store: storeId, total, matched, unmatched, duration_ms: Date.now() - startedAt },
          "Store scrape progress");
        lastProgressAt = Date.now();
      }

      // Flush public prices and individual source observations together
      if (priceBatch.length >= BATCH_SIZE) {
        await flushPrices();
      }
      // Unmatched rows were previously held until the end of the run. A store
      // that matches nothing would then buffer its entire catalogue.
      if (unmatchedBatch.length >= BATCH_SIZE) {
        await flushUnmatched();
      }
    }

    // A new strict store returning no verifiable printing must not replace its inventory.
    if (exactPrinting && matched === 0 && !(scraper instanceof CardCritterScraper && scraper.confirmedEmpty)) throw new Error(`No verified printings for ${storeId}; inventory retained`);

    // Final flush
    await flushPrices();
    await flushUnmatched();

    // Register the sellers this run saw. A marketplace's roster changes without
    // us, so this is an upsert keyed on (marketplace, seller); it never touches
    // linked_store_id or its evidence, which only the seed may set.
    if (seenSellers.size > 0) {
      await tx
        .insert(schema.marketplaceSellers)
        .values(
          [...seenSellers].map(([sellerId, sellerName]) => ({
            marketplaceStoreId: storeId,
            sellerId,
            sellerName,
          })),
        )
        .onConflictDoUpdate({
          target: [schema.marketplaceSellers.marketplaceStoreId, schema.marketplaceSellers.sellerId],
          set: {
            sellerName: sql`excluded.seller_name`,
            lastSeenAt: sql`now()`,
          },
        });
    }

    const [previous] = await tx.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM previous_store_listings WHERE in_stock
    `);
    // Conservative catastrophic shrink guard: publish observations, but do not infer loss or trends.
    const verifiedEmpty = scraper instanceof CardCritterScraper && scraper.confirmedEmpty;
    const reliable = scraper.crawlComplete !== false && (verifiedEmpty || (classifyStoreHealth(total, matched) === "ok"
      && (previous?.count === undefined || matched >= previous.count / 2)));
    publishedReliable = reliable;
    await observeOffers(tx, storeId, runId, scraper.crawlComplete !== false, reliable);
    // Legacy daily charts keep their old grain, but newly written rows choose the lowest in-stock
    // sell/buylist offer across ALL batches/sellers. Existing historical records are never rewritten.
    await tx.execute(sql`
      INSERT INTO price_history(printing_id, store_id, price_type, recorded_at, price_aud)
      SELECT printing_id, store_id, price_type, ${today}::date, MIN(price_aud::numeric)::text
      FROM store_prices WHERE store_id = ${storeId} AND in_stock
      GROUP BY printing_id, store_id, price_type ON CONFLICT DO NOTHING
    `);
    await tx.execute(sql`UPDATE scrape_runs SET completed_at = clock_timestamp(), status = ${reliable ? "success" : "partial"},
      crawl_complete = ${scraper.crawlComplete !== false}, total = ${total}, matched = ${matched}, unmatched = ${unmatched},
      matching_rate = ${matchRate(matched, total)}, duration_ms = ${Date.now() - startedAt}, published = true,
      reliable = ${reliable} WHERE id = ${runId}`);

    // Carry forward what this run did not see.
    //
    // Complete crawl: an offer that disappeared is retained as out of stock, with
    // its last observed price, for DELISTED_LISTING_RETENTION_DAYS.
    //
    // Incomplete crawl: nothing may be inferred. Rows we did not look at keep
    // their real in_stock and scraped_at, so a deliberately bounded or partly
    // failed run cannot look like a stock wipe. That is the whole reason
    // BaseScraper.crawlComplete exists — see gamelocker.ts, whose crawl can be
    // bounded with GL_MAX_CARDS for a test run.
    const retainAs = reliable ? sql`false` : sql`old.in_stock`;
    const retentionWindow = reliable
      ? sql`old.scraped_at >= CURRENT_TIMESTAMP - ${DELISTED_LISTING_RETENTION_DAYS}::int * INTERVAL '1 day'`
      : sql`true`;
    await tx.execute(sql`
      INSERT INTO store_prices (printing_id, store_id, seller_id, seller_name, price_aud, shipping_aud, price_type, condition, in_stock, url, scraped_at, inventory_quantity, original_price, source_metadata)
      SELECT DISTINCT ON (old.printing_id, old.price_type, old.condition, old.seller_id)
        old.printing_id, old.store_id, old.seller_id, old.seller_name, old.price_aud, old.shipping_aud,
        old.price_type, old.condition, ${retainAs}, old.url, old.scraped_at, old.inventory_quantity, old.original_price, old.source_metadata
      FROM previous_store_listings old
      WHERE ${retentionWindow}
        AND NOT EXISTS (SELECT 1 FROM store_prices fresh WHERE fresh.store_id = old.store_id
        AND fresh.printing_id = old.printing_id AND fresh.price_type = old.price_type
        AND fresh.condition IS NOT DISTINCT FROM old.condition
        AND fresh.seller_id IS NOT DISTINCT FROM old.seller_id)
        AND NOT EXISTS (SELECT 1 FROM store_prices fresh WHERE fresh.store_id = old.store_id
          AND fresh.url = old.url AND fresh.price_type = old.price_type
          AND fresh.condition IS NOT DISTINCT FROM old.condition
          AND fresh.seller_id IS NOT DISTINCT FROM old.seller_id)
        -- A product re-observed this run says where its offers belong. If no fresh row
        -- keeps this printing, retaining the old placement would keep publishing a
        -- corrected wrong-set match as an out-of-stock offer for the whole window.
        AND NOT EXISTS (SELECT 1 FROM store_prices fresh WHERE fresh.store_id = old.store_id
          AND fresh.price_type = old.price_type
          AND fresh.condition IS NOT DISTINCT FROM old.condition
          AND fresh.seller_id IS NOT DISTINCT FROM old.seller_id
          AND split_part(fresh.url, '?', 1) = split_part(old.url, '?', 1))
        AND NOT EXISTS (SELECT 1 FROM unmatched_cards rejected WHERE rejected.store_id = old.store_id
          AND rejected.source_url = old.url)
      ORDER BY old.printing_id, old.price_type, old.condition, old.seller_id, old.scraped_at DESC
    `);
  });
  } catch (err) {
    await db.execute(sql`UPDATE scrape_runs SET completed_at = clock_timestamp(), status = 'failed', total = ${total},
      matched = ${matched}, unmatched = ${unmatched}, duration_ms = ${Date.now() - startedAt} WHERE id = ${runId}`);
    throw err;
  }

  const rate = matchRate(matched, total);
  const issue = (!publishedReliable && matched > 0 && classifyStoreHealth(total, matched) === "ok") || scraper.crawlComplete === false && matched > 0 ? "partial" : classifyStoreHealth(total, matched);

  if (issue !== "ok") {
    log.error({ store: storeId, total, matched, match_rate: rate, issue }, "Store health check failed");
  }

  log.info(
    {
      store: storeId, total, matched, unmatched, match_rate: rate,
      avg_confidence: matched > 0 ? +(totalConfidence / matched).toFixed(3) : 0,
      by_match_type: byMatchType,
      // Per-store duration is what ordering and lane decisions need; without it the
      // only evidence was intuition.
      duration_ms: Date.now() - startedAt,
      complete: scraper.crawlComplete,
      reliable: publishedReliable,
    },
    "Store scrape complete",
  );

  return { storeId, total, matched, issue };
}

// ── Row builders ──────────────────────────────────────────────────────────────

export function buildPriceRow(
  storeId: string,
  card: ScrapedCard,
  printingId: string,
): typeof schema.storePrices.$inferInsert {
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
    originalPrice: card.originalPrice ?? null,
    sourceMetadata: { productId: card.sourceProductId ?? null, variantId: card.sourceVariantId ?? null,
      ...(card.sourceTitle ? { title: card.sourceTitle } : {}), sku: card.sourceSku ?? null, createdAt: card.sourceCreatedAt ?? null, modifiedAt: card.sourceModifiedAt ?? null },
    priceType: card.priceType,
    condition: card.condition,
    inStock: card.inStock,
    url: card.sourceUrl,
  };
}

function buildUnmatchedRow(
  storeId: string,
  card: ScrapedCard,
): typeof schema.unmatchedCards.$inferInsert {
  return {
    storeId,
    rawName: card.sourceTitle ?? card.rawName,
    rawSetName: card.setName,
    rawPrice: card.price,
    sourceUrl: card.sourceUrl,
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────

export async function runAllStores(): Promise<void> {
  const ran = await withStoreScrapeLock(scrapeAllStores);
  if (!ran) log.warn("Store scrape already running — skipping overlapping invocation");
}

async function scrapeAllStores(): Promise<void> {
  await seedStores();
  log.info("Building card matcher index");
  const matcher = new CardMatcher();
  await matcher.build();

  const enabledStores = await db
    .select()
    .from(schema.stores)
    .where(eq(schema.stores.scraperEnabled, true));

  if (enabledStores.length === 0) {
    log.info("No stores with scraperEnabled = true — done");
    return;
  }

  // Group stores by how many requests their adapter needs, and publish after each
  // GROUP completes rather than once per run.
  //
  // The old split was "CrystalCommerce + Game Locker" versus everything else, and the
  // pool published only when its last store finished. That meant two heavy stores in
  // the pool (a Playwright one and a 17,000-product WooCommerce one) gated the
  // publication of eighty stores that had finished in minutes — the group's rebuild
  // waited on its slowest member. Ordering the queue does not fix that; publishing per
  // group does.
  //
  // Grouping is by adapter, not by listing count: request count is what decides
  // duration, and the two disagree wildly. Game Locker holds ~430k offers but needs
  // 100,073 requests (one per card); a Shopify store holding 50k products needs a few
  // hundred cursored queries. A store with no rows yet is unknown, not small — Mana
  // Reserve is exactly that case and takes far longer than its first-run size suggested.
  //
  // Game Locker is its own lane and is dispatched LAST. It holds the same share of the
  // catalogue as every other store combined but needs an order of magnitude more
  // requests, so while it runs it owns the box's slow disks. Sharing a lane with
  // CrystalCommerce meant The Games Cube waited behind eight hours of Game Locker and
  // published two-day-old prices; in its own lane it starts immediately and the rest
  // of the catalogue is fresh within minutes.
  const gameLockerIds = new Set(["game_locker"]);
  const heavyIds = new Set(crystalCommerceStores().map((c) => c.id));
  // One page per set (Playwright), one page per product (WooCommerce), or one page per
  // 36 listings (Magento): slow, but not hours.
  const mediumIds = new Set([...wooCommerceStores().map((c) => c.id), ...magentoStores().map((c) => c.id), "mtg_mate"]);
  const gameLockerStores = enabledStores.filter((s) => gameLockerIds.has(s.id));
  const heavyStores = enabledStores.filter((s) => !gameLockerIds.has(s.id) && heavyIds.has(s.id));
  const mediumStores = enabledStores.filter((s) => !gameLockerIds.has(s.id) && !heavyIds.has(s.id) && mediumIds.has(s.id));
  const fastStores = enabledStores.filter((s) => !gameLockerIds.has(s.id) && !heavyIds.has(s.id) && !mediumIds.has(s.id));

  log.info(
    {
      fast: fastStores.map((s) => s.id),
      medium: mediumStores.map((s) => s.id),
      heavy: heavyStores.map((s) => s.id),
      gameLocker: gameLockerStores.map((s) => s.id),
      concurrency: STORE_CONCURRENCY,
    },
    "Starting store scrapes",
  );

  // Publish once per completed group, serialized so two groups finishing together do
  // not run two full-table rebuilds at once. The fast group finishing first is what
  // makes most of the catalogue fresh within minutes.
  let refreshChain = Promise.resolve();
  const publishGroup = async (group: string, health: StoreHealth[]) => {
    if (health.length > 0) logLaneDone(group, health);
    if (health.some((store) => store.issue !== "error")) {
      refreshChain = refreshChain.then(() => refreshPrices(`group:${group}`));
      await refreshChain;
    }
    return health;
  };
  // All lanes start together and each publishes when it finishes, so a heavy lane
  // never holds back one that is already done. Concurrency stays limited: three fast
  // stores, one medium, one CrystalCommerce. Game Locker is held back until the fast
  // group has published — it is the last thing to be scanned, and by then the rest of
  // the catalogue is already live.
  let openGameLocker!: () => void;
  const fastGroupPublished = new Promise<void>((resolve) => {
    openGameLocker = resolve;
  });
  const runLane = (group: string, stores: typeof fastStores, concurrency: number) =>
    mapWithConcurrency(stores, concurrency, (store) => scrapeStore(store.id, matcher))
      .then((health) => publishGroup(group, health));

  const fastLane = runLane("fast", fastStores, STORE_CONCURRENCY).finally(openGameLocker);
  const mediumLane = runLane("medium", mediumStores, 1);
  const heavyLane = runLane("heavy", heavyStores, 1);
  const gameLockerLane = fastGroupPublished.then(() => runLane("game-locker", gameLockerStores, 1));

  const [fastHealth, mediumHealth, heavyHealth, gameLockerHealth] = await Promise.all([
    fastLane, mediumLane, heavyLane, gameLockerLane,
  ]);

  logLaneDone("all", [...fastHealth, ...mediumHealth, ...heavyHealth, ...gameLockerHealth]);
  await refreshMarket().catch((err) => log.error({ err }, "Prospective market refresh failed"));
}

/**
 * Runs one store end to end. Safe to run many at once: `matcher` is read-only once
 * built, each store writes only its own store_id rows, and BaseScraper's rate limiter
 * is per-instance so every store keeps its own pacing against its own host.
 *
 * Errors are caught, never rethrown, so one failure can't abort the others via
 * mapWithConcurrency's fail-fast.
 */
async function scrapeStore(storeId: string, matcher: CardMatcher): Promise<StoreHealth> {
  const factory = SCRAPERS[storeId];
  if (!factory) {
    log.warn({ store: storeId }, "No scraper registered for store — skipping");
    return { storeId, total: 0, matched: 0, issue: "error" };
  }

  const scraper = factory();
  try {
    return await runStore(storeId, scraper, matcher);
  } catch (err) {
    log.error({ err, store: storeId }, "Fatal error scraping store");
    return { storeId, total: 0, matched: 0, issue: "error" };
  } finally {
    await scraper.close();
  }
}

function logLaneDone(lane: string, health: StoreHealth[]): void {
  const unhealthy = health.filter((h) => h.issue !== "ok");
  log.info(
    { lane, total_stores: health.length, unhealthy_count: unhealthy.length, unhealthy: unhealthy.map((h) => ({ store: h.storeId, issue: h.issue })) },
    lane === "all" ? "All stores done" : "Store lane done",
  );
}

/**
 * store_prices has just been rewritten, so the card-row price aggregates the search
 * page reads are now stale by exactly one scrape. Runs after each completed lane, so
 * the fast pool does not wait for the long-running stores.
 * Deliberately not inside computeMarketStats() and not behind MARKET_STATS_ENABLED —
 * it reads store_prices, never price_history, which is what that flag holds back.
 *
 * Failure here must not fail the scrape: the prices themselves are committed and
 * correct, and a stale aggregate is a far smaller problem than a run marked failed.
 */
async function refreshPrices(reason: string): Promise<void> {
  try {
    await refreshCardPrices();
  } catch (err) {
    log.error({ err, reason }, "Card price aggregate refresh failed — search prices are stale until the next run");
  }
  // What the site reads listings from. Never throws; on failure the previous copy keeps serving.
  await rebuildCardListings(reason);
}

// Only run when invoked directly (pnpm scrape:stores), not when imported by index.ts
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runAllStores().then(() => process.exit(0)).catch((err) => {
    log.error({ err }, "Store scrape run failed");
    process.exit(1);
  });
}
