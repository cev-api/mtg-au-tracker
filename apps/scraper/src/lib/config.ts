/**
 * Centralized configuration for the scraper service.
 *
 * All environment variable reads and tunable constants live here.
 * Import from this module instead of reading process.env directly.
 */

// ── Env parsing ──────────────────────────────────────────────────────────────

/**
 * Read a positive integer from the environment, falling back on anything
 * unusable (unset, empty, non-numeric, zero, negative, fractional).
 *
 * Number()/parseInt() return NaN for a typo'd value, and NaN propagates
 * silently: a NaN concurrency limit makes mapWithConcurrency spawn zero
 * workers, so a run scrapes nothing and still reports success — after the
 * store's prices have already been deleted. Fail back to the default loudly
 * instead.
 */
function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    process.stderr.write(
      `[config] ${name}="${raw}" is not a positive integer — using default ${fallback}\n`,
    );
    return fallback;
  }
  return parsed;
}

/**
 * Read a string from the environment, treating blank as unset.
 *
 * `process.env.X ?? default` only falls back on undefined, so a variable that is
 * declared-but-empty — which is exactly what Compose produces for
 * `${USER_AGENT:-}` when .env doesn't set it — overrides the default with "".
 * For USER_AGENT that means scraping with no User-Agent header at all.
 */
function stringEnv(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === "" ? fallback : raw;
}

/** Like positiveIntEnv, but 0 is a meaningful value (e.g. GL_MAX_CARDS = no cap). */
export function nonNegativeIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    process.stderr.write(
      `[config] ${name}="${raw}" is not a non-negative integer — using default ${fallback}\n`,
    );
    return fallback;
  }
  return parsed;
}

/** Boolean env: exactly "true"/"false" (case-insensitive); anything else is the fallback. */
export function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === "true") return true;
  if (raw === "false") return false;
  return fallback;
}

// ── Database ─────────────────────────────────────────────────────────────────

export const DATABASE_URL = process.env.DATABASE_URL;

// ── Scheduling ───────────────────────────────────────────────────────────────

export const CRON_TIMEZONE = "Australia/Sydney";
export const CRON_SCRYFALL = stringEnv("SCRAPE_CRON_SCRYFALL", "0 3 * * *");
/** Legacy daily display/fallback value; the scheduler ticks on CRON_STORES_TICK. */
export const CRON_STORES = stringEnv("SCRAPE_CRON_STORES", "0 5 * * *");
/**
 * Store scheduler heartbeat. Each tick only runs sources whose persisted
 * next_due_at is due, so healthy daily sources still refresh once per day.
 * A missed or failed run is caught on the next tick instead of waiting a day.
 */
export const CRON_STORES_TICK = stringEnv("SCRAPE_CRON_STORES_TICK", "*/30 * * * *");
export const CRON_EBAY = stringEnv("SCRAPE_CRON_EBAY", "0 6 * * *");
export const CRON_MARKET = stringEnv("SCRAPE_CRON_MARKET", "0 7 * * *"); // fallback after eBay import

/**
 * Market stats (scrymarket prices, movers, set_card_daily, set values) are PAUSED
 * by default. Set MARKET_STATS_ENABLED=true to turn them back on.
 *
 * They read the whole of price_history and can saturate storage for hours on
 * large datasets. Disabled until that job is reworked to run incrementally.
 *
 * The flag gates computeMarketStats() itself rather than the cron registration,
 * because the eBay import calls it too. Running the script by hand still works.
 */
export const MARKET_STATS_ENABLED = process.env.MARKET_STATS_ENABLED === "true";

/**
 * How long a day's row survives in set_card_daily.
 *
 * The table is a derived cache, and without this it grows forever: production adds
 * roughly 29k rows a day (one per card per set that had a sell price), so a year is
 * ~10.6M rows and five years is the beginning of a second price_history. Pruning the
 * tail nightly bounds it at ~1GB.
 *
 * price_history remains the source of truth, so raising this and re-running the
 * refresh backfills the extra days rather than losing them permanently. Anything
 * dropped here disappears from the card price chart and the set-page timelines.
 */
export const SET_CARD_DAILY_RETENTION_DAYS = positiveIntEnv("SET_CARD_DAILY_RETENTION_DAYS", 365);

/** Delisted offers expire after this many days since the store last supplied them. */
export const DELISTED_LISTING_RETENTION_DAYS = positiveIntEnv("DELISTED_LISTING_RETENTION_DAYS", 30);

/** Bounds the derived exact-printing history table, including foil and etched finishes. */
export const PRINTING_DAILY_RETENTION_DAYS = positiveIntEnv("PRINTING_DAILY_RETENTION_DAYS", 90);

/** Intermediate publication cadence for slow crawls; 0 disables checkpoints. */
export const CHECKPOINT_PUBLISH_MINUTES = nonNegativeIntEnv("CHECKPOINT_PUBLISH_MINUTES", 15);

/** Internal web URL used to invalidate cached card pages after publication. */
export const WEB_INTERNAL_URL = stringEnv("WEB_INTERNAL_URL", "http://127.0.0.1:3000").replace(/\/+$/, "");
export const INTERNAL_REVALIDATE_SECRET = process.env.INTERNAL_REVALIDATE_SECRET?.trim() || "";

/**
 * How long an observation counts as current stock.
 *
 * Shared with the web app through the same environment variable, because the two
 * must agree: a market rollup that counted offers the site already treats as stale
 * would publish a price no shopper can see.
 */
export const LISTING_FRESHNESS_HOURS = positiveIntEnv("LISTING_FRESHNESS_HOURS", 72);

/**
 * How many days of raw price_history to keep.
 *
 * This is the only table that grows without bound. Every in-stock offer writes one
 * row per day — production adds ~1.0–1.5M rows (~200MB with indexes) a day, so the
 * 20GB VPS disk fills in weeks and a year would be ~70GB.
 *
 * Nothing the site renders reads it: the card chart uses set_card_daily,
 * printing_price_daily and market_daily, which are derived from here and retained
 * longer. What the window really bounds is how far back a rebuild of those caches
 * can reach — truncating set_card_daily and re-running only restores what is still
 * in raw history. 21 days matches what the disk can hold, not a product decision.
 */
export const PRICE_HISTORY_RETENTION_DAYS = positiveIntEnv("PRICE_HISTORY_RETENTION_DAYS", 21);

// ── Batch processing ─────────────────────────────────────────────────────────

/** Shared batch size for all DB bulk inserts (store prices, history, printings) */
export const BATCH_SIZE = 500;

// ── Scryfall ─────────────────────────────────────────────────────────────────

export const SCRYFALL_BULK_API_URL = stringEnv(
  "SCRYFALL_BULK_URL",
  "https://api.scryfall.com/bulk-data",
);
/**
 * Where the Scryfall bulk file is downloaded to. Configurable because the default
 * lands in /tmp, which is a tmpfs in the prod container — RAM, charged against the
 * 2g cgroup. default_cards measured 624MB uncompressed (77MB gzipped) on
 * 2026-08-22: it fits, but spends a third of the budget holding a file that is
 * read once and discarded. Prod points this at the scraper_data volume instead.
 */
export const SCRYFALL_OUTPUT_DIR = stringEnv("SCRYFALL_OUTPUT_DIR", "/tmp/mtg-scraper");
export { SCRYFALL_USER_AGENT } from "@mtg-au/shared";

// ── eBay ─────────────────────────────────────────────────────────────────────

export const EBAY_STORE_ID = "ebay_au";

export const EBAY_ENV = (process.env.EBAY_ENV ?? "production") as "production" | "sandbox";
export const EBAY_CLIENT_ID = process.env.EBAY_CLIENT_ID;
export const EBAY_CLIENT_SECRET = process.env.EBAY_CLIENT_SECRET;

export const EBAY_DAILY_TARGET = positiveIntEnv("EBAY_DAILY_TARGET", 4500);
export const EBAY_PAGES_PER_SET = positiveIntEnv("EBAY_PAGES_PER_SET", 5);
export const EBAY_PAGES_PER_CARD = positiveIntEnv("EBAY_PAGES_PER_CARD", 1);

/** Items per page — eBay Browse API max is 200 */
export const EBAY_PAGE_SIZE = 200;

/** Minimum delay between API calls (ms) */
export const EBAY_REQUEST_DELAY_MS = 500;

/** Retry config for 429 Too Many Requests */
export const EBAY_MAX_RETRIES = 3;
export const EBAY_RETRY_BACKOFF_MS = [5_000, 15_000, 30_000];

/** eBay category ID for "Collectible Card Games > Magic: The Gathering" */
export const EBAY_MTG_CATEGORY_ID = "2536";

export const EBAY_API_BASE = {
  production: "https://api.ebay.com/buy/browse/v1",
  sandbox: "https://api.sandbox.ebay.com/buy/browse/v1",
};

export const EBAY_TOKEN_URL = {
  production: "https://api.ebay.com/identity/v1/oauth2/token",
  sandbox: "https://api.sandbox.ebay.com/identity/v1/oauth2/token",
};

// ── Browser / HTTP ───────────────────────────────────────────────────────────

export const USER_AGENT = stringEnv(
  "USER_AGENT",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:120.0) Gecko/20100101 Firefox/120.0",
);

/**
 * Timeout for BaseScraper's plain fetch() paths. Node's fetch has no default
 * timeout, so without this a server that accepts a connection and never
 * responds stalls a scrape indefinitely. Matches the Playwright page timeouts.
 */
export const PLAIN_FETCH_TIMEOUT_MS = 30_000;

/**
 * Retries for transient upstream failures (429/502/503/504) on the plain-fetch
 * paths. These are not bot challenges, so the browser fallback can't help — the
 * only useful response is to wait and ask again.
 *
 * Deliberately short and few: a store shedding load wants less traffic, not
 * more. Scrapers with their own retry loop (CrystalCommerce) stack on top of
 * this, so the backoff stays modest to bound the worst case.
 */
export const HTTP_MAX_RETRIES = 2;
export const HTTP_RETRY_BACKOFF_MS = [2_000, 6_000];

// ── MTG Mate ─────────────────────────────────────────────────────────────────

/**
 * Set-data probes in flight.
 *
 * One, not three. Cloudflare sits in front of mtgmate.com.au and challenges bursts
 * of page loads: three concurrent navigations tripped it every couple of minutes and
 * each challenge failed a whole set, while a single sequential stream of the same
 * requests ran clean.
 */
export const MTGMATE_CONCURRENCY = 1;

/**
 * Gap between MTG Mate set-data probes.
 *
 * Cloudflare's budget here is tight and measured, not guessed: after a quiet period,
 * 22 consecutive probes at 4s spacing succeeded 22/22, while the same probes at
 * 0.5s were challenged within a couple of minutes and then the whole IP stayed
 * blocked for several more. 690 sets at this spacing is ~45 minutes, which fits
 * comfortably in the medium lane.
 */
export const MTGMATE_REQUEST_DELAY_MS = positiveIntEnv("MTGMATE_REQUEST_DELAY_MS", 4000);

/**
 * Pause after consecutive challenge failures.
 *
 * A challenge is not a per-request coin flip — once it starts, every request is
 * refused for a while. Continuing to probe spends the recovery window and delays
 * it further, so the scraper stops asking and waits for the penalty to lapse.
 */
export const MTGMATE_CHALLENGE_COOLDOWN_MS = positiveIntEnv("MTGMATE_CHALLENGE_COOLDOWN_MS", 300_000);
/** Consecutive failed sets that trigger the cooldown above. */
export const MTGMATE_COOLDOWN_AFTER_FAILURES = positiveIntEnv("MTGMATE_COOLDOWN_AFTER_FAILURES", 3);

/** Days between full re-probes of every set code (vs. only those known to be valid). */
export const MTGMATE_FULL_SCAN_DAYS = positiveIntEnv("MTGMATE_FULL_SCAN_DAYS", 7);

// ── Grand J Games ────────────────────────────────────────────────────────────

/** The largest size in the store's own per-page menu. Fewer requests than its default of 40. */
export const GRANDJ_PAGE_SIZE = 100;

/** BigCommerce lists at most 10,000 products per category view. */
export const GRANDJ_MAX_PAGES = 10_000 / GRANDJ_PAGE_SIZE;

/** Failed pages before a run is abandoned — about 2% of a ~700-page run. */
export const GRANDJ_MAX_FAILED_PAGES = 14;

// ── CrystalCommerce ──────────────────────────────────────────────────────────

/** CrystalCommerce drops connections under sustained load — retry before skipping a page. */
export const CC_MAX_RETRIES = 3;
export const CC_RETRY_BACKOFF_MS = [2_000, 5_000, 10_000];

/** Days between full re-scans of every category (vs. only those known to have stock). */
export const CC_FULL_SCAN_DAYS = positiveIntEnv("CC_FULL_SCAN_DAYS", 7);

/**
 * Categories fetched in parallel. CrystalCommerce serves ~30 products/page at
 * ~2.3s TTFB, so a full Games Cube sweep is ~3,500 pages. Measured at 3-wide:
 * 88 min, 1.65x faster than sequential.
 *
 * Only 1.65x rather than 3x because the store's latency roughly doubles under
 * parallel load — it's Passenger-worker-bound. Do not raise without
 * re-measuring: 4-wide returned a 503, i.e. it sheds load. If 503s show up at
 * 3, drop to 2.
 */
export const CC_CONCURRENCY = positiveIntEnv("CC_CONCURRENCY", 3);

// ── Game Locker incremental crawl ────────────────────────────────────────────
//
// Game Locker is ~100k individual card pages and the only complete source of its
// offers, so it dominates a run. The crawl is now incremental: every page has a
// persisted due time, and only due pages are fetched. These intervals are the
// scheduling classes; `GL_MAX_VERIFICATION_AGE_HOURS` is the hard bound that no
// class may exceed. The freshness SLA is 24h for every source.

export const GL_CONCURRENCY = positiveIntEnv("GL_CONCURRENCY", 5);
export const GL_RATE = positiveIntEnv("GL_RATE", 4);
/** Diagnostic runs only: truncates the page count and marks inventory incomplete. 0 = no cap. */
export const GL_MAX_CARDS = nonNegativeIntEnv("GL_MAX_CARDS", 0);

// The whole catalogue is refreshed inside 24h. Class intervals are 18h rather
// than 24h so a 3-hourly run plus publication/scheduler slack still lands inside
// the 24h ceiling.
/** Pages that changed on the last verification, and pages never verified. */
export const GL_CHANGED_REFRESH_HOURS = positiveIntEnv("GL_CHANGED_REFRESH_HOURS", 18);
/** Pages verified unchanged, but whose offers still need to look current. */
export const GL_STABLE_REFRESH_HOURS = positiveIntEnv("GL_STABLE_REFRESH_HOURS", 18);
/** Verified pages with no in-stock offers. Nothing can go stale, so this is the longest class. */
export const GL_EMPTY_REFRESH_HOURS = positiveIntEnv("GL_EMPTY_REFRESH_HOURS", 18);
/**
 * Hard ceiling on how long any offer-bearing page may go unverified. The
 * freshness SLA is 24h; the web app's current-price filter remains wider as a
 * safety net for outages.
 */
export const GL_MAX_VERIFICATION_AGE_HOURS = positiveIntEnv("GL_MAX_VERIFICATION_AGE_HOURS", 24);
/** A single run will not fetch more than this; the remainder stays due and is reported overdue. */
export const GL_MAX_PAGES_PER_RUN = positiveIntEnv("GL_MAX_PAGES_PER_RUN", 40_000);
/** Failed-page retry backoff, doubled per consecutive failure up to one day. */
export const GL_FAILURE_RETRY_MINUTES = positiveIntEnv("GL_FAILURE_RETRY_MINUTES", 30);

/**
 * Wall-clock budget for one Game Locker run.
 *
 * `GL_MAX_PAGES_PER_RUN` bounds work by count, but at the observed ~2.8 pages/s
 * the default 40,000-page cap is close to four hours — the whole schedule interval.
 * A run that overruns its interval means the next invocation starts late (or the
 * per-source lock makes it a no-op), so the page-count cap alone cannot guarantee
 * the cadence. This budget stops *scheduling new targets* when it expires; requests
 * already in flight are awaited, their pages are staged and published, and anything
 * unprocessed stays due for the next run.
 *
 * Default 120 min against a 180 min source interval leaves an hour for retries,
 * publication and scheduler jitter.
 */
export const GL_MAX_RUN_MINUTES = positiveIntEnv("GL_MAX_RUN_MINUTES", 120);
/**
 * A page with recorded demand (recent card searches) is re-verified at least this
 * often. It can only *shorten* an interval — demand never extends one, and a run
 * with no demand data behaves exactly as before.
 */
export const GL_DEMAND_REFRESH_HOURS = positiveIntEnv("GL_DEMAND_REFRESH_HOURS", 18);
/** How far back to look for demand. Older searches say nothing about current interest. */
export const GL_DEMAND_WINDOW_DAYS = positiveIntEnv("GL_DEMAND_WINDOW_DAYS", 30);
/** Cap on demanded card names folded into one run's priority pass. */
export const GL_DEMAND_MAX_CARDS = positiveIntEnv("GL_DEMAND_MAX_CARDS", 5000);
/**
 * A verified page with no offers that has restocked before is visited sooner than
 * one that has never held stock — the first is a plausible restock, the second is
 * usually genuinely empty. An empty page carries no offer that can go stale, so
 * the verification-age ceiling does not apply to it; this interval is the bound.
 */
export const GL_RESTOCK_REFRESH_HOURS = positiveIntEnv("GL_RESTOCK_REFRESH_HOURS", 18);

// ── Durable staging ──────────────────────────────────────────────────────────

/**
 * Offers written per staging statement. Each batch is its own short transaction,
 * so a crash loses at most one batch of *retrieval* work — the pages themselves
 * are only marked verified once their offers are durably staged.
 */
export const STAGE_BATCH_SIZE = positiveIntEnv("STAGE_BATCH_SIZE", 1000);
/**
 * Staged runs for a source block nothing, but a run left 'staging' by a killed
 * process is recovered on the next invocation. Beyond this age a staged run is
 * discarded rather than published: its offers would be older than the freshness
 * window and re-crawling is cheaper and more correct.
 */
export const STAGE_MAX_AGE_HOURS = positiveIntEnv("STAGE_MAX_AGE_HOURS", 48);
/**
 * Incremental `card_listings` maintenance is used up to this many affected cards;
 * above it a full ordered rebuild is cheaper and keeps the table clustered.
 */
export const CARD_LISTINGS_INCREMENTAL_MAX_CARDS = positiveIntEnv("CARD_LISTINGS_INCREMENTAL_MAX_CARDS", 20_000);

/**
 * Optional Game Locker-only cron. Running the lane on its own schedule is what
 * keeps a 100k-page crawl from holding up the fast retailers: the daily 5 AM run
 * no longer has to finish Game Locker before it can complete, and a long crawl no
 * longer makes tomorrow's whole run a no-op. Empty string disables it.
 */
export const CRON_GAME_LOCKER = stringEnv("SCRAPE_CRON_GAME_LOCKER", "0 */3 * * *");

// ── Persistent matching reuse ────────────────────────────────────────────────

export const MATCH_CACHE_ENABLED = boolEnv("MATCH_CACHE_ENABLED", true);
/** Entries not verified for this long are pruned; a source product that returns is re-matched. */
export const MATCH_CACHE_RETENTION_DAYS = positiveIntEnv("MATCH_CACHE_RETENTION_DAYS", 60);
/**
 * How long an unchanged *unmatched* listing is trusted to stay unmatched. Kept
 * short on purpose: the nightly Scryfall import can create a printing that makes
 * yesterday's miss resolvable, and the match should be reconsidered the next day.
 */
export const MATCH_CACHE_NEGATIVE_TTL_HOURS = positiveIntEnv("MATCH_CACHE_NEGATIVE_TTL_HOURS", 24);
/** Above this many rows for one source, reuse is disabled rather than risking the heap. */
export const MATCH_CACHE_MAX_ENTRIES = positiveIntEnv("MATCH_CACHE_MAX_ENTRIES", 800_000);

/**
 * Parser/config revision per source.
 *
 * A title parser or adapter option change can alter the printing a listing
 * resolves to without touching the listing's own fields, so the identity
 * fingerprint alone cannot see it. Bumping a source's number here invalidates
 * every cached mapping for that source on the next run. Keep the default at 1;
 * raise it in the same commit that changes an adapter's parsing.
 *
 * The number is stored per cache row, not folded into the matching-logic
 * revision, so a single source can be invalidated without discarding the rest.
 */
export const SOURCE_PARSER_REVISIONS: Readonly<Record<string, number>> = {
  hoko_collectables: 2,
  urban_empire: 2,
};

export function parserRevisionFor(storeId: string): number {
  return SOURCE_PARSER_REVISIONS[storeId] ?? 1;
}

// ── Store orchestration ──────────────────────────────────────────────────────

/**
 * Maximum concurrent non-fast store scrapers across the medium, heavy, Game Locker
 * and marketplace lanes. Fast Shopify/API stores have their own lightweight pool
 * (`FAST_STORE_CONCURRENCY`) because they need no browser and can finish quickly.
 *
 * Kept low because a store that hits a bot challenge launches its own Chromium
 * via BaseScraper — this bounds the worst-case number of live browsers.
 */
export const STORE_CONCURRENCY = positiveIntEnv("STORE_CONCURRENCY", 3);
/** Concurrent fast-lane (Shopify/Storefront API) stores. */
export const FAST_STORE_CONCURRENCY = positiveIntEnv("FAST_STORE_CONCURRENCY", 2);
/** Refresh website listings as each store completes; false publishes after each lane. */
export const STORE_PUBLISH_PER_STORE = boolEnv("STORE_PUBLISH_PER_STORE", true);

// ── Independent source scheduling ────────────────────────────────────────────

/**
 * When false, every registered source runs on every invocation, exactly as
 * before. The persisted schedule is still updated, so turning this on later
 * starts from real completion times rather than an empty table.
 */
export const SCHEDULE_ENABLED = boolEnv("SCHEDULE_ENABLED", true);

/**
 * Cadence for a source with no explicit override. 20h leaves 4h of slack for
 * cron ticks and queue waits so no store exceeds the 24h freshness SLA.
 */
export const SCHEDULE_DEFAULT_INTERVAL_MINUTES = positiveIntEnv("SCHEDULE_DEFAULT_INTERVAL_MINUTES", 1200);

/** Cheap Storefront/API stores refresh more often; bespoke HTML crawls keep the daily default. */
export const FAST_SOURCE_INTERVAL_MINUTES = positiveIntEnv("FAST_SOURCE_INTERVAL_MINUTES", 720);

/** Retry backoff for failed/partial sources, capped below the normal cadence. */
export const SOURCE_RETRY_BASE_MINUTES = positiveIntEnv("SOURCE_RETRY_BASE_MINUTES", 60);
export const SOURCE_RETRY_MAX_MINUTES = positiveIntEnv("SOURCE_RETRY_MAX_MINUTES", 240);

/** How overdue a source may be before the scheduler logs a stale-source warning. */
export const SOURCE_STALE_GRACE_MINUTES = positiveIntEnv("SOURCE_STALE_GRACE_MINUTES", 120);

/**
 * How early a source may be considered due.
 *
 * A run records `next_due_at = started_at + interval`, and the cron fires at a
 * fixed minute. Without tolerance a daily source that started at 05:00:03 would
 * not be due at 05:00:00 the next day, and the nightly run would skip everything
 * by a few seconds. Ten minutes of slack cannot make a source materially staler:
 * a source is still rerun at most once per invocation.
 */
export const SCHEDULE_DUE_TOLERANCE_MINUTES = positiveIntEnv("SCHEDULE_DUE_TOLERANCE_MINUTES", 10);

/**
 * Per-source cadences. Startup/health gauges are what these numbers are for: a
 * fast API retailer can be refreshed several times a day for a tiny fraction of
 * the IO a full catalogue walk costs, while a bespoke HTML crawl should not be.
 * Keys absent here fall back to SCHEDULE_DEFAULT_INTERVAL_MINUTES.
 */
export const SOURCE_INTERVAL_MINUTES: Readonly<Record<string, number>> = {
  // Runs in its own cron lane; the page-level scheduler inside the crawl decides
  // which of its 100k pages are actually due.
  game_locker: positiveIntEnv("GL_SOURCE_INTERVAL_MINUTES", 180),
  // ~1.5-4h per sweep; 20h leaves queue slack while staying under the 24h SLA.
  games_cube: positiveIntEnv("CC_SOURCE_INTERVAL_MINUTES", 1200),
  // Cloudflare paces MTG Mate to ~45 minutes of probes per run.
  mtg_mate: positiveIntEnv("MTGMATE_SOURCE_INTERVAL_MINUTES", 1200),
  // eBay's API quota is daily; keep it at one run per day and catch up on ticks.
  ebay_au: positiveIntEnv("EBAY_SOURCE_INTERVAL_MINUTES", 1440),
};
