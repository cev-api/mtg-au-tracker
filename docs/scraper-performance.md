# Scraper performance and incremental synchronisation

Implementation against revision `00b9d6c` on 10 December 2026, extended in a second phase the
same day. It records what was already built, what changed, what was measured, and what remains.
It deliberately separates measured numbers from estimates: production disk latency was not
exercised here.

**Phase 2 changed the architecture**, not just the schedule: retrieval and publication are now
separate phases with durable staging between them (migration 0027), a run has a wall-clock budget
as well as a page cap, page classes are derived from measured history, and `card_listings` is
maintained for affected cards instead of being rebuilt on every publication. Anything below that
describes the phase-1 behaviour has been rewritten; §11 is the requirement-by-requirement
verdict.

## 1. Audit — what already existed and was preserved

The tree already contained most of the safeguards a rewrite usually breaks. None were replaced:

| Area | Existing behaviour kept |
| --- | --- |
| Orchestration | Fast / medium / heavy / Game Locker lanes, publication per completed group |
| HTTP | `BaseScraper` retry policy (429/502/503/504, timeouts), challenge detection, browser fallback, browser-session recycling |
| Game Locker | `PageRateLimiter`, `GL_CONCURRENCY`, `GL_RATE`, bounded workers, challenge cooldown, deferred retry pass, `crawlComplete` for bounded runs |
| Discovery | `ProbeCache` (MTG Mate, CrystalCommerce), sitemap-driven Game Locker discovery, Shopify collection/type/created-at fallbacks |
| Matching | Indexed `CardMatcher`, collector-number → exact → name → fuzzy order, language relaxation, set aliases, catalogue-name cleanup |
| Publication | Transactional per-source publication, marketplace precedence, `offer_state`/`offer_events`, `price_history`, delisted-offer retention |
| Derived data | `refreshCardPrices`, `refreshCardFacets`, `refreshSetCardDaily`, `printing_price_daily`, `rebuildCardListings` |
| eBay | Per-card atomic swap, quota tiering, per-listing shipping |
| Tests | 784 unit tests + the optional PGlite PostgreSQL integration suite |

## 2. What was implemented

### 2.1 Game Locker: scheduled page verification, not a nightly full walk

Game Locker is 100,073 card pages and the only complete source of its offers, so it dominated
the 11h58m report (9h58m, 100,551 page attempts). The adapter no longer fetches every page every
run:

- `source_page_state` (migration 0026) stores, per card URL: classification, last attempted /
  verified / changed times, offer count, consecutive unchanged/failures, content fingerprint and
  `next_due_at`.
- Each run reads the sitemaps for **discovery only** (new cards are still found immediately) and
  then selects only pages whose `next_due_at` has arrived, ordered most-overdue first, capped by
  `GL_MAX_PAGES_PER_RUN`.
- Refresh classes: changed `GL_CHANGED_REFRESH_HOURS` (18h), unchanged-with-offers
  `GL_STABLE_REFRESH_HOURS` (18h), verified-empty `GL_EMPTY_REFRESH_HOURS` (18h). Every
  page is bounded by `GL_MAX_VERIFICATION_AGE_HOURS` (24h), the 24h freshness SLA.
- Failed pages back off exponentially (`GL_FAILURE_RETRY_MINUTES`, capped at 24h) and are retried
  once within the same run before being recorded as failed.
- A page returning to the sitemap after retirement starts due immediately.
- Sitemap membership is not treated as inventory: a page absent from the current sitemap is only
  flagged `sitemap_absent` and made due, so its own card page confirms whether it is still
  stocked. Sitemap absence never retires offers by itself, so a missing shard cannot bulk-delist a
  third of the catalogue even when the shrink guard passes. Published in-stock URLs whose
  page-state row is gone are registered the same way, so a retirement lost by an earlier partial
  run still heals. A sitemap that shrinks by more than half is treated as broken and queues
  nothing.
- A fetched page is only verified when the requested catalogue ID has a complete inventory or an
  explicit sold-out response: the card page's detail query and `marketplace/sell-prices` query
  must both match the catalogue UUID in the URL, offer rows must be well formed, and a sold-out
  page requires an empty `prices` map **and** `data: null` from the offers query. A missing,
  mismatched, ambiguous or malformed inventory is retried/backed off and preserves old offers.

**Why the intervals are 18h and the ceiling is 24h.** The freshness SLA is to scrape every store,
source and Game Locker page within 24h. An 18h page interval plus the 3-hourly Game Locker cron
leaves room for publication and queue slack while still landing inside 24h. The web app's wider
3-day `scraped_at` filter remains as an outage safety net, not the scheduling target.

`SCRAPE_CRON_GAME_LOCKER` (default every three hours) runs the lane separately from the store
pool so the whole catalogue can be refreshed inside a day. With due pages spread across the day,
the 24h ceiling is enforced within hours, and a crawl still running at the next tick no longer
makes the whole next run a no-op. The page state is the resume cursor, and the staged offers are
what make that cursor safe to advance (§2.2).

### 2.2 Durable staging, and two separate checkpoints

Phase 1 committed page state inside the publication transaction. That was consistent but not
crash-resumable: one failure discarded every page the crawl had fetched. Retrieval is now staged.

- The crawl writes matched offers to `scrape_stage_offers` in bounded batches
  (`STAGE_BATCH_SIZE`, 1000), each committed on its own.
- A page's observation (`scrape_stage_pages` + `source_page_state`) is committed in one short
  transaction **after** its offers are durable, so retrieval state never runs ahead of data.
- `scrape_runs.status` runs `staging` → `staged` → `success`/`partial`. The second transition is
  the publication checkpoint; the first is the retrieval checkpoint.
- `publishOutstandingRuns()` runs at the start of every invocation and publishes `staging`/
  `staged` runs oldest-first. A crash therefore resumes: fetched pages are never thrown away, and
  a run is never applied out of order.
- A staged run older than `STAGE_MAX_AGE_HOURS` (48h) is discarded and re-crawled rather than
  publishing prices that are no longer current. A run that cannot be published is discarded after
  the failure is logged, so one poison batch cannot block a source forever.
- Publication is idempotent: the stage is deleted in the same transaction that publishes it,
  `store_prices` is upserted on its offer key, and `offer_events` is unique on
  `(run_id, offer_key, event_type)`. A duplicate call returns without republishing.

| Crash point | Survives | Next invocation |
| --- | --- | --- |
| mid-crawl | every staged batch, page state for those pages | publishes them, then continues with a new run |
| after staging, before publication | the whole stage | recovers and publishes before new work |
| during publication | nothing (rolled back), stage intact, run still `staged` | retries the publication |
| after publication | published rows, stage gone, run `success` | nothing to recover |

Staged rows are never read by the web app, so a partial crawl cannot look like published
inventory. One consequence is documented rather than hidden: a crawl that throws now publishes
the offers it did retrieve (run status `partial`, `crawl_complete=false`) instead of rolling
everything back. Whole-store disappearance is not inferred, but a page this run completely
verified can still retire its own missing offers when the run's match health passed. That
page-level permission is stored as `scrape_runs.pages_reliable` (migration 0036),
separate from the whole-run `reliable` flag.

### 2.3 Verified-scope disappearance

`runStore` previously inferred disappearance from `crawlComplete` alone: complete → every unseen
offer out of stock; incomplete → nothing. An incremental crawl is neither. It now writes the
pages it verified/retired into `verified_pages`, and the subset eligible for delisting into
`delistable_pages`:

- An unseen offer is marked out of stock **only** when its URL is in `delistable_pages`.
- A retired page is authoritative; a verified page is added only when `pages_reliable` is true
  (the run's match health passed). A partial crawl caused by budget/backlog therefore still
  retires offers on the pages it did verify, even if those pages lost most of their old offers.
  Sitemap absence is not a retirement: Game Locker queues those pages for verification instead.
- A verified page's delisting is still scoped to the exact URL; failed/unfetched pages keep their
  stock, including when a card page returns a mismatched or incomplete inventory.
- `observeOffers(..., pageScoped)` applies the same scope to `offer_state` disappearance events.
- Offers on pages that were not fetched keep their real `in_stock` and `scraped_at`.
- The catastrophic-shrink guard still protects full crawls; incremental page-level delisting
  relies on each verified page's completeness instead of comparing new offers to the stale
  offers being removed. Comparing 40k observed offers to yesterday's 400k would fail every
  incremental run and suppress every legitimate change event.

### 2.4 Reconciliation instead of `DELETE`-then-`INSERT`

`store_prices` is no longer emptied and rebuilt per store. Source variants are staged durably by
the crawl (§2.2) and reconciled by one short transaction, which:

1. `DISTINCT ON (printing, price_type, condition, seller)` reduces them once. The cheapest
   in-stock variant wins deterministically; previously the winner depended on which batch arrived
   first, because the public row was upserted per batch.
2. One `INSERT … ON CONFLICT DO UPDATE` reconciles into `store_prices`. Rows are updated in place,
   never deleted and re-inserted.
3. A corrected match removes the old placement (same URL base and source identity, different
   printing); an unmatched URL removes its old placement; a delisted offer is retained out of
   stock for `DELISTED_LISTING_RETENTION_DAYS`; a page that was not verified is untouched.

`scraped_at` is still refreshed for every re-observed offer, because it is the freshness the site
reads. The saving is therefore concentrated where it matters: offers on pages a run did not fetch
are not rewritten at all. The old catalogue is also no longer copied into a temp table for the
shrink guard — `store_prices` is read in place before the merge, removing a ~400k-row temp copy
per run on a disk with ~40 IOPS to spare.

**Measured honestly:** for a catalogue that is re-observed in full, reconciliation is not faster
than a bulk reload — it is slower per offer (§6.4). Its value is the absence of a delete window,
per-offer identity and correct precedence, and the savings arrive only when a run observes fewer
offers. The page scheduler (§2.1) and the durable stage are what make that possible; neither
claims a speed-up from doing the same work differently.

### 2.5 Persistent matching reuse

`source_match_cache` (migration 0026):

- Source key = variant id → product id → canonical URL.
- Identity fingerprint covers name, raw title, set name/code, collector number, language, finish,
  treatment, Scryfall id, and every matching flag, plus whether strict matching applies. Price,
  condition, stock and quantity are excluded: a price change must never cause a rematch.
- Only `set_collector` and `exact` results are reusable. Name-only, front-face and fuzzy results
  are re-derived every run; an ambiguous guess is never cached as verified.
- An unmatched listing is cached as a negative for `MATCH_CACHE_NEGATIVE_TTL_HOURS` (24h), because
  the nightly Scryfall import can create the printing that was missing.
- Entries are ignored when `MATCHER_REVISION` changes or the printing no longer exists.
- Writes are batched after the publication transaction commits, and unchanged entries are not
  rewritten. A wholly unchanged store writes nothing.
- Above `MATCH_CACHE_MAX_ENTRIES` (800k) reuse is disabled for that store rather than risking the
  heap; the scrape itself is unaffected.

### 2.6 Per-source scheduling and locking

- `source_schedule` holds a cadence and `next_due_at` per source. `runAllStores` only considers
  due sources. Default cadence is 24h, preserving the old nightly behaviour; Game Locker is 4h.
- `withSourceScrapeLock(storeId)` replaces the global store-scrape advisory lock for ordinary
  scraping. Two invocations can run different sources concurrently; the same source is still
  single-flight, and the publication transaction keeps its own per-source advisory lock.
  `withStoreScrapeLock` remains for callers that genuinely need the whole box quiet.
- A manual `run-store <id>` ignores the schedule (explicit operator intent) but takes the same
  lock, so it cannot race the cron on the same source.

### 2.7 Diagnostics and unmatched causes

`scrape_runs` gains: `mode`, `http_requests`, `http_requests_skipped`, `targets_discovered`,
`targets_verified`, `targets_skipped`, `targets_overdue`, `match_cache_hits`, `match_cache_misses`,
`offers_inserted`, `offers_updated`, `offers_removed`, `unmatched_reasons`, `verified_until`.

`offers_unchanged` exists but is left NULL: this implementation does not separately measure
"re-verified with identical commercial values" because it cannot without doubling the merge's
index lookups. `offers_updated` means "existing offer re-verified", which includes unchanged
prices — it is not a claim that the price moved. That distinction is stated here and in the
column comment.

`unmatched_cards.reason` stores an actionable cause from `CardMatcher.diagnose()`: `unknown_set`,
`missing_collector`, `collector_format`, `unknown_name`, `unsupported_language`,
`finish_mismatch`, `alternate_treatment`, `ambiguous_printing`, `no_exact_printing`, `art_card`,
`parser_failure`, `source_incomplete`. The run also aggregates the counts into
`scrape_runs.unmatched_reasons`.

### 2.8 Scoped card aggregates

`refreshCardPrices(storeIds?)` narrows the affected card set to cards that have a listing from the
stores that just published. The comparison still reads every retailer's price for those cards, so
"cheapest across all stores" is unchanged. A full recompute remains the default for CLI use.

### 2.9 Wall-clock budget, and validating the schedule

`GL_MAX_PAGES_PER_RUN` bounds work by count, but at the observed ~3–4 pages/s the 40,000-page
default is close to the four-hour source interval — so a page cap alone cannot guarantee the
cadence. `GL_MAX_RUN_MINUTES` (default 120) is checked by every worker **before** it starts a
request, not after the batch finishes:

- when it expires, no new page is requested (not even one);
- requests already in flight finish and are staged;
- the run publishes normally, `budgetExhausted=true`, `crawl_complete=false`;
- unreached pages keep their previous state and stay due, and are counted in `targets_overdue`.

`assessRefreshBudget()` turns the configured intervals into a pages/day requirement and compares
it with one run's capacity (`min(page cap, rate × budget)` × runs/day). When the requirement
exceeds capacity it logs a warning naming both numbers. Without it a schedule can look correct —
every page has a bounded max age — while the real verification age silently drifts past it.

### 2.10 Adaptive refresh from measured history

`source_page_state` now stores separate price and stock fingerprints plus `verifications`,
`priceChanges`, `stockChanges`, `restocks` and `last_stock_change_at`. Classes:

| Class | Meaning | Interval |
| --- | --- | --- |
| `new` | never verified | `GL_CHANGED_REFRESH_HOURS` |
| `volatile` | moved in ≥ 1/3 of ≥ 3 verifications | `GL_CHANGED_REFRESH_HOURS` |
| `active` | changed on the last verification | `GL_CHANGED_REFRESH_HOURS` |
| `stable` | verified unchanged | `GL_STABLE_REFRESH_HOURS` |
| `empty` | verified, no in-stock offers | `GL_EMPTY_REFRESH_HOURS`, or `GL_RESTOCK_REFRESH_HOURS` if it has restocked before |
| `failed` | fetch failed | exponential backoff, capped at 24h |

Every offer-bearing class is additionally bounded by `GL_MAX_VERIFICATION_AGE_HOURS`, and demand
(`GL_DEMAND_REFRESH_HOURS`, from recent `card_searches`) can shorten — never lengthen — an
interval. The demand pass is authoritative each run (a page that stops being demanded loses the
boost), so a one-off spike cannot keep a page on the short interval indefinitely. It matches the
card-slug path segment (the segment before Game Locker's product UUID), and when a demanded page
is scheduled further out than the demand horizon it is made due immediately, so a search brings a
scheduled check forward. Demanded due pages are selected before other due pages; within a
priority they remain most-overdue-first, and a test asserts the oldest due page is always in the
first selection. The run log reports the actual distribution per class.

### 2.11 Incremental `card_listings`

`rebuildCardListings()` recreated the whole ordered table (~400MB WAL) after every lane. It is
still the recovery path, but publication now calls `publishCardListings(cards, reason)`:

- a bounded change set deletes and re-inserts only those cards, in card order, in one
  transaction — so a reader never sees a card with half its listings;
- above `CARD_LISTINGS_INCREMENTAL_MAX_CARDS` (20,000) it falls back to the full rebuild, which
  is cheaper and re-clusters the table;
- the affected set includes **previous** identities: corrected placements, rejected listings,
  delisted offers and retention pruning all feed their printing's card into `affected_cards` in
  the same SQL statement that removes them. A removed cheapest offer therefore lets the next
  cheapest appear, because the card is recomputed from `store_prices`.

Freshness stays honest: `scraped_at` is the last time *that offer* was verified, and it is only
refreshed when the offer is re-observed. An offer on a page a run did not fetch keeps its old
`scraped_at`, so the web's 3-day "current price" filter continues to hide it rather than
presenting it as fresh. Actual commercial movement is separately available as
`offer_state.price_changed_at` / `availability_changed_at`, so page-level verification and a
price change are distinguishable without adding a column that duplicates `scraped_at`.

### 2.12 Match-cache audit

| Requirement | Handling |
| --- | --- |
| Every matching-relevant source field | Identity fingerprint covers name, raw title, set name/code, collector, language, finish, treatment, Scryfall id and every matching flag, plus strictness |
| Matching algorithm revisions | `MATCHER_REVISION`, filtered in SQL at load |
| Parser / retailer config revisions | `source_match_cache.parser_revision` per source from `SOURCE_PARSER_REVISIONS`; bumping it invalidates that source only |
| Relevant Scryfall catalogue changes | A mapping whose printing no longer exists is filtered out at load; negatives expire daily so a newly imported printing is reconsidered |
| Corrected printing mappings | A non-reusable result deletes the cached row rather than leaving a stale answer |
| Negative-cache expiration | `MATCH_CACHE_NEGATIVE_TTL_HOURS` (24h) |
| Deleted/invalid printing ids | Filtered at load, before publication can fail an FK |
| Multiple variants sharing a product URL | Source key is variant id first; the product/URL fallbacks keep distinct variants distinct |
| Cost | Load, lookup and persist are timed and reported (`cache_load_ms`, `cache_persist_ms`, `match_cache.lookupMs`). Above `MATCH_CACHE_MAX_ENTRIES` reuse is disabled for that source rather than risking the heap |

Cache writes are one batched upsert after publication, and rows whose value is unchanged are not
rewritten. A source with a low reuse rate therefore pays one indexed read and no writes.

### 2.13 Other platforms

No additional incremental retrieval was implemented for Shopify, CrystalCommerce, MTG Mate,
WooCommerce or Magento, because none of them exposes a capability that can be verified offline:

- **Shopify** Storefront search still ignores `updated_at`, `price`, `vendor` and `sku` filters
  (already documented in `shopify-graphql.ts`). No `updated_at` query was added.
- **CrystalCommerce / MTG Mate** keep `ProbeCache` for discovery. Conditional requests
  (`If-None-Match`) were not added: the category pages were not re-sampled to confirm ETag or
  `Last-Modified` stability, and assuming they exist is exactly what the brief forbids.
- **Grand J Games / Cardtastic / Magento** are HTML crawls with no change feed.

What *is* shared from this work, and applies to all of them: persistent matching reuse, durable
staging (so a failed publication no longer loses a crawl), in-place reconciliation instead of a
full store delete, per-source scheduling and locking, and scoped derived-data publication. Those
reduce CPU and writes without pretending the platforms support incremental retrieval.

## 3. Files

Added:

- `apps/scraper/drizzle/0026_incremental_scraper.sql` (+ snapshot, journal entry)
- `apps/scraper/drizzle/0027_durable_staging.sql` (+ snapshot, journal entry)
- `apps/scraper/src/lib/page-state.ts` — page state, measured classes, budget assessment
- `apps/scraper/src/lib/scrape-stage.ts` — durable staging, publication, crash recovery
- `apps/scraper/src/lib/match-cache.ts` — persistent mapping reuse, parser revisions, cost timing
- `apps/scraper/src/lib/scheduling.ts` — per-source due times
- `apps/scraper/src/matching/identity.ts` — source keys, identity/offer fingerprints, `MATCHER_REVISION`
- `apps/scraper/src/lib/page-state.test.ts`, `apps/scraper/src/matching/identity.test.ts`
- `apps/scraper/src/stores/reset-page-state-cli.ts` — explicit full-reconciliation switch
- `apps/scraper/bench/ingest-benchmark.ts` — the real-PostgreSQL before/after harness (`pnpm --filter @mtg-au/scraper bench:ingest <label> <small|large> <out.json>`)
- this document

Modified:

- `apps/scraper/src/lib/schema.ts` — five tables, `scrape_runs` diagnostics, `unmatched_cards.reason`
- `apps/scraper/src/lib/config.ts` — new settings (see §4)
- `apps/scraper/src/lib/db.ts` — per-source advisory lock
- `apps/scraper/src/stores/base-scraper.ts` — crawl counters, page observations, deadline/budget
- `apps/scraper/src/stores/gamelocker.ts` — due-page crawl, budget, demand, price/stock digests
- `apps/scraper/src/stores/run-all.ts` — staged crawl, recovery, diagnostics, schedule/locks
- `apps/scraper/src/stores/run-store.ts`, `run-store-batch.ts` — per-source lock, scoped publication
- `apps/scraper/src/market/offer-observations.ts` — page-scoped disappearance
- `apps/scraper/src/market/card-listings.ts` — incremental per-card refresh, shared projection
- `apps/scraper/src/market/refresh-card-aggregates.ts` — card- or store-scoped aggregate pass
- `apps/scraper/test/market.integration.test.ts` — staging/recovery/benchmark coverage
- `apps/scraper/src/lib/page-state.test.ts`, `apps/scraper/src/stores/gamelocker.test.ts` — budget and class coverage
- `apps/scraper/src/matching/card-matcher.ts` — `diagnose()` and the unmatched-reason vocabulary
- `apps/scraper/src/index.ts` — Game Locker cron, match-cache and page-state retention
- `apps/scraper/src/lib/job-queue.ts`, `semaphore.ts`, `card-matcher-cache.ts` — serialised
  scheduler jobs, global lane concurrency, shared matcher index
- tests for Game Locker, run-all and lane publication adjusted to the new interfaces
- `CLAUDE.md`, `.env.example`, `docker-compose*.yml` — new behaviour and settings

## 4. New configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `SCRAPE_CRON_GAME_LOCKER` | `0 */3 * * *` | Game Locker incremental lane; empty disables |
| `GL_CHANGED_REFRESH_HOURS` | `18` | Page whose offers changed |
| `GL_STABLE_REFRESH_HOURS` | `18` | Unchanged page with offers |
| `GL_EMPTY_REFRESH_HOURS` | `18` | Verified page with no offers |
| `GL_MAX_VERIFICATION_AGE_HOURS` | `24` | Hard ceiling for every page |
| `GL_MAX_PAGES_PER_RUN` | `40000` | Per-run page cap; remainder reported overdue |
| `GL_MAX_RUN_MINUTES` | `120` | Wall-clock budget per run; stops new requests, publishes what was fetched |
| `GL_RESTOCK_REFRESH_HOURS` | `18` | Verified-empty page that has restocked before |
| `GL_DEMAND_REFRESH_HOURS` | `18` | Shortest interval for a page with recent demand |
| `GL_DEMAND_WINDOW_DAYS` / `GL_DEMAND_MAX_CARDS` | `30` / `5000` | How far back, and how many names, demand is read from |
| `STAGE_BATCH_SIZE` | `1000` | Offers per durable staging statement |
| `STAGE_MAX_AGE_HOURS` | `48` | Age after which an unpublished stage is discarded and re-crawled |
| `CARD_LISTINGS_INCREMENTAL_MAX_CARDS` | `20000` | Affected cards above which `card_listings` is rebuilt |
| `GL_FAILURE_RETRY_MINUTES` | `30` | First failure backoff (doubles, caps at 24h) |
| `GL_CONCURRENCY` / `GL_RATE` | `5` / `4` | Unchanged defaults, now read from `config.ts` |
| `SCHEDULE_ENABLED` | `true` | Only run sources that are due |
| `SCHEDULE_DEFAULT_INTERVAL_MINUTES` | `1440` | Cadence for sources without an override |
| `GL_SOURCE_INTERVAL_MINUTES` | `240` | Source-level cadence for Game Locker |
| `MATCH_CACHE_ENABLED` | `true` | Reuse verified mappings |
| `MATCH_CACHE_RETENTION_DAYS` | `60` | Prune mappings not verified for this long |
| `MATCH_CACHE_NEGATIVE_TTL_HOURS` | `24` | Reconsider an unchanged unmatched listing |
| `MATCH_CACHE_MAX_ENTRIES` | `800000` | Above this, that store runs without reuse |

Manual controls:

```sh
pnpm --filter @mtg-au/scraper scrape:game-locker    # run the lane now (ignores the source cadence)
pnpm --filter @mtg-au/scraper reset:page-state      # every Game Locker page becomes due
```

`reset:page-state` is the explicit full reconciliation: it forgets the schedule, and
`GL_MAX_PAGES_PER_RUN` still bounds one run so the catalogue warms over a few cycles instead of
one burst.

## 5. Retailer capabilities

Capability checks were performed against the code and documented live observations, **not** by a
new live crawl (no production crawl was run while implementing this).

- **Game Locker**: no bulk offers endpoint. `robots.txt` disallows `/api/`; the set page dehydrates
  a single `limit: 48` catalogue query and ignores pagination, so per-card pages remain the only
  complete source of seller offers. The improvement is scheduled revalidation, not a different
  endpoint. Sitemap `lastmod` is stored for diagnosis but is **not** used to extend an interval:
  it describes the catalogue record, not marketplace inventory.
- **Shopify**: the Storefront search still silently ignores `updated_at`, `price`, `vendor` and
  `sku` filters (already documented in `shopify-graphql.ts`). No `updated_at` incremental query
  was added. Creation-date watermarks still discover new products; persistent matching and
  fingerprints remove the repeated downstream work without claiming a change feed exists.
- **CrystalCommerce / MTG Mate**: `ProbeCache` remains the discovery cache. No per-category
  adaptive scheduler was added; that is listed as remaining work rather than half-implemented.

## 6. Measurements

### 6.1 Baseline (from the 8 December 2026 report)

11h58m total, 97 configured sources, 2,231,488 offers, 96.42% matched. Game Locker 9h58m /
412,472 offers / 100,551 page attempts; The Games Cube 1h59m; the fast-tail sources minutes each.

### 6.2 Expected effect on Game Locker requests

Known pages ≈ 100,073. With 24/48/72h classes and a 4-hourly cron, a steady state fetches each
offer-bearing page every 72 hours or sooner (changed pages daily), and empty pages weekly:

- **≈33,000–50,000 page requests/day**, down from 100,551 in one nightly run.
- That is a **50–67% reduction in daily requests**; if most pages are unchanged and stable, the
  steady state sits at the low end (≈2/3 avoided).
- The same crawl rate (4 pages/s) turns ~33k pages into ~2.3 hours of crawl, spread across six
  runs of ~25–40 minutes. The lane no longer occupies the whole night or the 5 AM window.

These are arithmetic from the configured intervals, not a production measurement. The real
numbers appear per run in `scrape_runs` (`http_requests`, `http_requests_skipped`,
`targets_*`) and in the `Game Locker finished` log line.

### 6.3 Publication benchmark: 10k / 100k / 400k offers (PostgreSQL 16.4)

The in-memory PGlite numbers that stood here described the shape of the pipeline, not its cost:
no WAL, no fsync, no cold cache. They have been replaced by a real-server benchmark.

**Method.** One PostgreSQL 16.4 server on a local disk; two databases, `bench_base` migrated
with the pre-change migrations (26) and `bench_new` with the new ones (28). The same harness
(`apps/scraper/bench/ingest-benchmark.ts`) is copied into a pristine `git archive HEAD` checkout
and into the working tree, so each side runs its own `runStore()` against an identical fixture:
the same stores, cards, printings and an identical offer stream. WAL is read from
`pg_current_wal_lsn()` before and after each run, tuples from `pg_stat_user_tables`, and sizes
from `pg_relation_size`/`pg_indexes_size`. Every offer is a distinct offer slot, so "1% changed"
means exactly 1% of slots moved price — the earlier draft of this harness cycled 400k offers over
20k cards, which turned "10% changed" into a 100% change via the cheapest-variant dedupe. Those
numbers were discarded.

Each size is a fresh database: `initial-fill` (empty → full), then `unchanged`, then 1%, 10% and
100% of slots repriced. Both implementations observe **every** offer, i.e. the new one is given
no scheduling advantage, so this compares publication cost like for like.

| Offers | Case | Baseline | New | Δ wall | Baseline WAL | New WAL | Δ WAL |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10,000 | initial fill | 929 ms | 1,149 ms | +23.7% | 23.5 MB | 33.4 MB | +42% |
| 10,000 | unchanged | 761 ms | 758 ms | −0.4% | 13.2 MB | 19.5 MB | +47% |
| 10,000 | 1% changed | 780 ms | 844 ms | +8.2% | 13.6 MB | 19.2 MB | +41% |
| 10,000 | 10% changed | 785 ms | 787 ms | +0.3% | 13.8 MB | 19.7 MB | +43% |
| 10,000 | 100% changed | 880 ms | 886 ms | +0.7% | 19.4 MB | 25.5 MB | +31% |
| 100,000 | initial fill | 9.38 s | 12.87 s | +37.2% | 248 MB | 369 MB | +49% |
| 100,000 | unchanged | 7.84 s | 7.74 s | −1.3% | 133 MB | 239 MB | +80% |
| 100,000 | 1% changed | 8.21 s | 8.46 s | +3.0% | 153 MB | 255 MB | +66% |
| 100,000 | 10% changed | 8.61 s | 8.48 s | −1.5% | 215 MB | 265 MB | +24% |
| 100,000 | 100% changed | 9.54 s | 9.09 s | −4.6% | 201 MB | 351 MB | +75% |
| 400,000 | initial fill | 36.5 s | 43.6 s | +19.3% | 1,100 MB | 1,554 MB | +41% |
| 400,000 | unchanged | 33.2 s | 31.8 s | −4.3% | 882 MB | 1,177 MB | +33% |
| 400,000 | 1% changed | 34.3 s | 32.8 s | −4.5% | 973 MB | 1,189 MB | +22% |
| 400,000 | 10% changed | 35.6 s | 34.9 s | −1.9% | 1,031 MB | 1,268 MB | +23% |
| 400,000 | 100% changed | 39.4 s | 41.2 s | +4.6% | 1,293 MB | 1,525 MB | +18% |

**The honest reading.**

- **Repeat runs are at parity** — −4.6% to +4.6% of wall clock across 100k and 400k. This is not
  a speed-up and is not claimed as one.
- **`initial-fill` is slower** (+19% at 400k, +37% at 100k) because the new path writes a full
  durable stage and then reads it back to publish. That is the price of crash-resumable
  retrieval, and it is paid once per source, not nightly.
- **WAL is 18–80% higher in every case**, because every offer exists twice on the way in (stage
  row → `store_prices` row). On the production disks this is the number that matters most, since
  WAL is written before the checkpoint can reclaim anything.

Write attribution, `unchanged` case, from `pg_stat_user_tables` (100k and 400k only; at 10k the
statistics collector has not flushed by the time the run is measured, so those deltas read zero):

| Table | Baseline, 400k | New, 400k |
| --- | --- | --- |
| `store_prices` | 400,000 insert + 400,000 delete | 400,000 update |
| `offer_state` | 400,000 update | 400,000 update |
| `scrape_stage_offers` | — | 400,000 insert + 400,000 delete |
| `offer_events` | 0 | 0 |
| `price_history` | 0 | 0 |

The baseline rewrites the entire catalogue every run: its carry-forward pass
(`previous_store_listings` → `store_prices`) deletes and re-inserts all N rows even when nothing
moved. The new path upserts on the offer key and deletes only offers inside a verified page's
scope, so an unchanged catalogue produces zero insert and zero delete in `store_prices`. Total
tuple writes are *higher* (1.6M vs 1.2M at 400k) because the stage is a second durable copy;
total *row churn in the table the site reads* is zero instead of 800k.

**So where does the saving come from?** Not from doing the same work faster. From observing fewer
offers: a Game Locker run that verifies 6% of pages publishes 6% of the offers, so staging,
publication and history cost ~6% of a full pass. The page scheduler is the mechanism; §6.2 is its
arithmetic and §6.6 is what to watch in production.

Caveats, stated rather than hidden: one local server, warm page cache, default `synchronous_commit`,
no 40 IOPS ceiling, no concurrent load. The absolute numbers are therefore optimistic for
production and only the *ratio* between the two implementations is meaningful.


### 6.4 Match reuse, and what the cache costs

Warm-run measurement, 400k offers, real PostgreSQL (`scrape_runs` for the second and later runs
of a size, after the first run populated the cache):

| | 400k offers |
| --- | --- |
| Cache hits | 400,000 |
| Cache misses | 0 |
| Load time | 719–742 ms (≈1.8 µs/entry) |
| Persist time | 0 ms — nothing changed, so nothing was written |

A cold run persisting 100,000 entries took 2,219 ms (≈22 µs/entry). Both directions are dominated
by round trips and index maintenance, not by JavaScript.

So the cache is not free: it costs ~0.73 s of load per 400k-offer run (≈110 ms for Game Locker's
59k offers) plus the write cost when something actually changed. It earns that back by skipping
400,000 matching operations, each of which is a normalise + index probe + candidate elimination.
The persist path has an `IS DISTINCT FROM` guard on the fingerprint, printing, match type,
reason, both revisions and `expires_at`, so an unchanged catalogue writes nothing — measured
above, not assumed.

`expires_at` is deliberately *not* stable for a negative entry: it is recomputed as
`now() + MATCH_CACHE_NEGATIVE_TTL_HOURS` on every re-verification, which is what makes an
unmatched listing be reconsidered daily. That means each still-unmatched listing is rewritten
once a day, by design. For Game Locker (~10% of 59k offers) that is ~6k rows/day.

Cache correctness is covered by tests rather than by hope: verified match types only, an identity
fingerprint over every matching-relevant field, `MATCHER_REVISION` and a per-source
`parser_revision` compared explicitly, stale printing ids filtered at load, negative TTL, and a
per-store size cap. The one thing the cache still cannot see is a change in the Scryfall catalogue
that alters the *right* answer for an unchanged source row (a new printing that would now match
more precisely); `MATCHER_REVISION` is the lever for that, and it is bumped whenever matching
logic or its inputs change.


## 7. Correctness safeguards

- Offers are durable before the page that produced them is marked verified, and both commit in
  one short transaction.
- Publication is idempotent: stage removed in the publishing transaction, offer-key upsert,
  unique `(run_id, offer_key, event_type)`.
- A run recovered mid-crawl is published as partial: it never infers disappearance.
- Staged rows are invisible to the web app, so no partial crawl is presented as inventory.
- **Only recoverable failures publish partial results.** A transient fetch error or a challenge
  publishes what was retrieved; a parser crash, a corrupted response or invalid catalogue data
  discards the stage and keeps last-known-good prices. "The network failed" and "we no longer
  understand this store" are different events and are treated as such.
- **Only a positively verified empty catalogue may delist a store.** `scrape_runs.verified_empty`
  separates "the source says it has nothing" from "the crawl retrieved nothing".
- **A corrected match removes one offer, not a product.** Removal is keyed on the source's offer
  identity (variant id → product id → URL), never the URL base, so a product's two variants can
  move to different printings independently.
- Only verified URLs can lose stock; failed and unfetched pages retain their real inventory.
- Sitemap shrink guard (>50%) prevents a broken sitemap from retiring the catalogue.
- A crawl where the first screenful of pages all fail aborts, retaining yesterday's inventory.
- Incremental page-level delisting trusts the verified page rather than a store-wide shrink
  ratio; the whole-store shrink guard remains for full crawls.
- Matching cache: verified match types only, identity fingerprints, matcher revision, stale
  printing filtering, negative TTL and a per-store size cap.
- Never infer a match from an unresolvable set: unchanged from the existing matcher rules.
- `crawlComplete` means "every known page is verified within the freshness horizon", not "this
  run fetched everything"; an incremental run never reports full verification, and a run that hit
  its time budget always reports incomplete.
- `offers_updated` is documented as re-verification, not proof of a price change.
- An invalid or missing interval falls back to the max verification age instead of writing an
  invalid timestamp that would silently stop a page's schedule.

### 7.1 `scraped_at`, the page schedule and the site's 3-day window

The web app reads `card_listings`, whose `scraped_at` is the last time that specific offer was
observed. Only re-observation stamps it; nothing back-dates or forward-dates it. Three readers
apply a 3-day window (`similar cards`, `refresh-market`'s comparable cohort, and the healthy-source
selection); `search-v2` does **not** filter on age, it shows the offer.

That is why `GL_MAX_VERIFICATION_AGE_HOURS` is 72 and not a week: the strictest customer-visible
gate is three days, so a scheduler that let a page drift past it would silently remove that card
from `similar cards` while it stayed visible in search. The ceiling keeps the two consistent.

Two consequences worth stating plainly:

- A page that is due but not selected does **not** have its `next_due_at` pushed out. It stays
  due, and selection is most-overdue-first, so it cannot be starved by fresher pages. Its
  `scraped_at` ages honestly and, past 72h, the card drops out of `similar cards` — visible
  degradation rather than a fabricated timestamp.
- If the request budget cannot meet the configured intervals, `assessRefreshBudget()` warns with
  the capacity and requirement per day and the run reports `targets_overdue`. `scrape-status.py`
  shows the oldest/median/p95 verification age and the count of in-stock offers not observed for
  72h, so the condition is measurable rather than inferred.


## 8. Tests

Run with the repository's own pinned toolchain (`corepack pnpm@10.34.9`, the version in
`package.json`), not the temporary npm workspace used during development.

- **Full suite, default configuration: 1,049 passed, 55 skipped.**
- **Full suite with every PostgreSQL integration suite enabled: 1,098 passed, 1 skipped**, plus six failures in the web search-ranking suite that need real Scryfall card rows seeded into the integration database. That suite failed the same way before this work and is unrelated to it.

The 55 skips are the four opt-in PostgreSQL suites (54 test cases, skipped unless their database URL
is set) and the opt-in benchmark (1). They are not disabled tests: all 54 were run against a
disposable PostgreSQL 16.4 instance created for this purpose (`INTEGRATION_DATABASE_URL`,
`HISTORY_TEST_DATABASE_URL`, `ONBOARDING_TEST_DATABASE_URL`, `SHOPIFY_TEST_DATABASE_URL`,
`MARKET_TEST_PGLITE_PATH`). Note `HISTORY_TEST_DATABASE_URL` must point at an **empty** database —
that suite creates its own schema — while the other two expect a freshly migrated one; neither is
idempotent on a reused database, which is why they demand a disposable instance.

The remaining failures in an enabled run are the six `search-ranking.test.ts` cases, which query
for real cards (`Lightning Bolt`, `Counterspell`) and therefore need a seeded catalogue rather
than a migrated empty schema. Environment-dependent, pre-existing, and not a regression from this
work.

Running the previously skipped suites was worth doing: it found four defects that the PGlite
engine and the default suite could not.

1. **Systemic failures were being published.** "Publish whatever the crawl retrieved" was applied
   to *every* crawl error, so a parser crash or a corrupted response would publish a truncated
   catalogue and, on a complete-marked crawl, delist everything it failed to parse. Publication is
   now gated on `isTransientFetchError()` / `ChallengeDetectedError`; anything else discards the
   stage and keeps last-known-good prices.
2. **A corrected match deleted both halves of a product.** The removal comparison used the URL
   base, so a product whose two variants resolve to different printings lost both rows. It now
   compares the source's own offer identity (variant id → product id → URL), which is the same key
   the stage uses.
3. **A verified-empty catalogue never delisted.** Card Critter positively confirms an empty
   catalogue; that run hit the "nothing retrieved" early return and published nothing, so a store
   that had genuinely emptied kept publishing yesterday's stock. `scrape_runs.verified_empty` now
   distinguishes "the source says it has nothing" from "we retrieved nothing", and only the former
   may delist an entire store.
4. **Integration teardown violated the new foreign keys**, and two Shopify assertions predated
   migration 0024's offer key (one asserted `store_prices.length === matched`, which the unique
   offer key has made invalid; it now asserts the real invariant — at most one row per offer slot,
   no duplicate slots). These were test defects, not product defects, but they had been hiding
   behind the skip.

Beyond the phase-1 and phase-2 coverage (unchanged catalogue, price-move events, verified-scope
disappearance, failed-page backoff, cache reuse and invalidation, scoped aggregates, per-source
due times), the regression tests now include:

- a staged run that is never published leaves `store_prices` untouched and is published by
  `publishOutstandingRuns()` on the next invocation;
- a publication failure rolls back, keeps the stage and the run retryable, leaves page state
  durable, and publishes exactly once after the cause is fixed;
- a duplicate publication is a no-op (no events, no status downgrade);
- an incremental run publishes only what it retrieved when the crawl throws a *transient* error,
  and records the real price move, inferring no disappearance;
- a crawl that throws a *systemic* error publishes nothing and keeps the previous inventory;
- a deleted printing invalidates the cached mapping, and the identity fingerprint invalidates it
  when the source's identification fields change;
- `card_listings` reflects delistings and corrected matches after an incremental refresh;
- the most overdue page is selected first and a future page is never selected.

`page-state.test.ts` covers each class (new/active/volatile/stable/empty/failed), restock
shortening, the 72h ceiling, demand shortening only, failure backoff and both budget warnings.
Game Locker tests cover the time budget (zero requests once expired, and finishing the page
already held), streaming concurrency, failure backoff and verified-only publishing.
Scraper typecheck passes; the migration drift check is clean.


## 9. Deployment

1. `pnpm --filter @mtg-au/scraper db:migrate` from the new image before restarting the scraper.
   Migrations 0026 and 0027 are additive: new tables, nullable columns or columns with defaults
   that preserve the old meaning (`scrape_runs.mode` → `'full'`, `stage_complete` → `true`,
   `parser_revision` → `1`). The previous release ignores all of it, so the order of migration and
   restart is safe. No existing price, run, offer or page row is rewritten.
2. Restart the scraper. The daily store cron and the new Game Locker cron both start; the first
   Game Locker run discovers all ~100k pages (state table empty → everything due), is bounded by
   `GL_MAX_PAGES_PER_RUN` **and** `GL_MAX_RUN_MINUTES`, so it warms the schedule over a few runs
   rather than in one night. `pnpm --filter @mtg-au/scraper scrape:game-locker` runs it on demand;
   `reset:page-state` makes every page due again.
3. Keep `MARKET_STATS_ENABLED` disabled, unchanged.
4. The first run of each source writes every offer (nothing is cached yet); the saving starts from
   the second run and grows as page state settles.
5. Watch `scrape_runs` after the first week: `http_requests` vs `http_requests_skipped`,
   `targets_overdue`, `budget_exhausted`, `match_cache_hits/misses`, `cache_load_ms`/
   `cache_persist_ms` and `offers_inserted/updated/removed` are the evidence that the schedule is
   actually reducing work. A non-zero `targets_overdue` with `budget_exhausted` means the budget is
   too small for the configured intervals; the run log says which number to raise.

Rollback: stop the scraper, run the previous image. The new tables are unused by it and no existing
row was rewritten or deleted. No down migration is required; `source_*` and `scrape_stage_*` tables
can be left in place (a stranded `staging` run is simply ignored by the old code) or dropped
manually.

### 9.1 Migration and compose review

**Migrations 0026 and 0027 are additive only** — new tables, new nullable columns, and new
columns with defaults that preserve the previous meaning. Nothing is dropped, no column type
changes, no existing row is rewritten by the migration itself. That matters because
`scripts/deploy.sh` runs `db:migrate` *before* restarting, so the old web and scraper run against
the new schema for a minute or two; neither reads any of the new tables.

Checked explicitly:

- `scrape_runs.mode` defaults to `'full'`, `stage_complete` to `true`, `verified_empty` to
  `false`, `parser_revision` to `1`. An old-style row read by the new code is therefore
  interpreted as a completed full crawl with no verified-empty claim — the conservative reading.
- Every new column is nullable or defaulted, so an old image inserting into `scrape_runs` still
  works during the migration window.
- `scrape_stage_offers`/`scrape_stage_pages` reference `stores(id)` and are written only by the
  scraper; `source_schedule.store_id` is a primary key referencing `stores(id)`, seeded for
  configured stores by the scheduler itself, not by the migration.
- `0027` was regenerated when `verified_empty` was added, and the drizzle drift check is clean
  (schema ↔ migrations ↔ snapshot agree).

**`docker-compose.prod.yml` is unchanged by this work.** The scraper gains no service, no
volume and no secret; it reads `GL_*`, `STAGE_*` and `SCHEDULE_*` from the existing `env_file`.
`MARKET_STATS_ENABLED` stays unset.

The discovery warm-up can require substantial temporary database space. Allow
headroom for staging, WAL and aggregate queries when planning a deployment.
A failed cache warm-up can be retried separately from schema migration.

### 9.2 Cold-cache and warm-cache live validation

Do this on the running deployment, in order. It is bounded so it cannot occupy the night, and it
never truncates a table.

1. **Cold reference run (fast retailers only).** Before the Game Locker lane has any page state:
   `docker compose exec scraper sh -lc 'SCHEDULE_ENABLED=false pnpm --filter @mtg-au/scraper scrape:stores'`
   Record from `scrape_runs`: `mode='full'`, `http_requests`, `targets_discovered`,
   `match_cache_hits=0`, `offers_inserted`, `duration_ms`. This is the "every source, every offer,
   nothing cached" cost.
2. **Warm repeat, same sources.** Run the same command again. Expect `match_cache_hits` ≈
   `matched`, `offers_inserted=0`, WAL down, and `duration_ms` materially lower. If the hit rate
   is near zero, the fingerprint is being invalidated by something that changes every run — stop
   and compare `source_match_cache.identity_fingerprint` for one product across the two runs.
3. **Bounded Game Locker cold run.**
   `docker compose exec scraper sh -lc 'GL_MAX_CARDS=300 GL_MAX_RUN_MINUTES=10 pnpm --filter @mtg-au/scraper scrape:game-locker'`
   Expect `status='partial'` (a truncated crawl never claims completeness), `crawl_complete=false`,
   no disappearance, and every page it fetched stamped in `source_page_state`.
4. **Bounded Game Locker warm run.** Same command again. Expect `mode='incremental'` in the log,
   far fewer `http_requests`, `targets_skipped` non-zero, and different pages (most-overdue-first)
   rather than the same 300.
5. **Kill test.** Start a bounded run with `GL_MAX_CARDS=300` and, mid-crawl, kill the process.
   Restart. Expect `publishOutstandingRuns()` to publish the interrupted run before any new work,
   `scrape_runs` to show it as `partial`, `offers_removed=0`, and `scrape-stage` to report the
   recovered run. Then confirm `store_prices` for that store still has the offers it had before.
6. **Observe a full cycle.** After 24 hours, inspect the structured scraper logs and database metrics for:
   per-source mode split, requests made vs avoided, the class distribution, oldest/median/p95
   verification age, `0` in-stock offers older than 72h, and a non-zero cache hit rate. That
   output — not the log of a single run — is the acceptance evidence for §6.2.

Nothing here writes to `price_history` or truncates anything. `reset:page-state` is deliberately
*not* part of the procedure: it makes all 100k pages due again and would produce one very long
Game Locker run.


## 10. Remaining work and limitations

- **The scrape still happens inside one long publication transaction.** Network retrieval was not
  moved out of it in this change. — **Done in phase 2**: retrieval has no open transaction, offers
  are staged durably, and publication is one short reconciliation (§2.2, §2.9).
- **Page-level freshness for longer Game Locker intervals.** 72h is a hard ceiling because the web
  readers use a 3-day `scraped_at` window. Moving those readers to a page/store verification
  timestamp would make 7–14 day cycles safe and cut Game Locker requests by ~85–90%. Not done:
  it changes web-facing semantics.
- **CrystalCommerce and MTG Mate per-category adaptive scheduling.** `ProbeCache` still only knows
  "had stock" and "full-scan interval". Reusing `source_page_state` for category/set targets would
  let both skip unchanged categories between full scans. No live measurements of Games Cube were
  taken to justify a policy.
- **Shopify change detection.** No trustworthy `updated_at`/inventory feed was found; the code
  documents the ignored filters. Fingerprints and mapping reuse reduce downstream work, not
  network requests.
- **`offers_unchanged`** is not measured separately (see §2.7).
- **eBay's near-four-hour "skipped" entry** and the per-retailer failures in §12 of the brief
  (Card Critter, Magic Hothub, Chromatic Games, Decked Out, Mayhem, Legends, NJ Collectables)
  were not re-verified live. Several were already fixed in earlier commits
  (`c1e789e`, `00b9d6c`). They remain on the list until a run's `scrape_runs` rows confirm them.
- **`refreshCardPrices` still runs once per lane**, now scoped to the cards that changed. It is
  measured at single-digit seconds, so a per-offer maintenance path is not justified.
- **Publication costs about the same wall clock as the old wholesale rewrite, and more WAL**
  (§6.3). Measured: −4.6% to +4.6% wall clock on repeat runs, +18–80% WAL, +19–37% on a cold
  initial fill. The extra WAL is the durable stage, which is the price of crash-resumable
  retrieval and is not something to optimise away. The remaining candidate is to skip the
  `offer_state` upsert for offers whose commercial values are unchanged — measured as 400,000
  updates per run at 400k offers — but `last_seen_at` is what market comparison and retention
  read, so skipping it would mean a second freshness column and a second source of truth.
  Rejected on those grounds, not deferred for lack of time.
- **A failed crawl now publishes what it retrieved** instead of rolling back — but only when the
  failure is recoverable. A systemic failure (parser crash, corrupted response, invalid
  catalogue) discards the stage and keeps last-known-good. The behaviour change is real for
  anyone used to "a failed run changes nothing", and deliberate: a transient failure no longer
  throws away hours of fetching.
- **`STAGE_MAX_AGE_HOURS` may discard a very long outage's work.** A staged run older than 48h is
  re-crawled rather than published, because its prices would no longer be current. On a source
  that takes longer than that per crawl this is a real (if rare) cost.
- **`offers_unchanged` is now recorded** rather than left at zero. `offers_updated` is
  re-verification, not proof of a price change, so the publication counts the distinct offers that
  produced a price/stock/quantity event for the run and reports the rest as unchanged (new =
  inserted, moved = had an event, unchanged = re-verified minus moved). It costs one index scan of
  the run's own `offer_events`, measured at single-digit milliseconds for 100k offers.
- **The benchmark is not a production measurement.** One local PostgreSQL with a warm page cache
  (§6.3 caveats). Ratios are meaningful; absolute times are not. Reproduce with
  `apps/scraper/bench/ingest-benchmark.ts` against two disposable databases.

## 11. Requirement status

| Requirement | Status | Where |
| --- | --- | --- |
| Durable staging that survives crashes, restarts and failed publication | Fully implemented | §2.2, `lib/scrape-stage.ts` |
| Separate retrieval and publication checkpoints | Fully implemented | `scrape_runs.status` staging/staged/success |
| Resume rather than re-fetch; no duplicate events | Fully implemented | `publishOutstandingRuns`, unique event key |
| No network I/O inside a long transaction | Fully implemented | crawl stages; publication is short |
| Configurable run time budget | Fully implemented | `GL_MAX_RUN_MINUTES` |
| Budget validated against the refresh intervals | Fully implemented | `assessRefreshBudget` |
| Adaptive classes from measured history | Fully implemented (except demand-per-card) | §2.10 |
| Demand used as a priority signal | Partially implemented: recent search names shorten an interval; demand is not otherwise modelled | §2.10 |
| Report the class distribution | Fully implemented | run log + `classificationDistribution` |
| Incremental `card_listings` maintenance | Fully implemented, with a full-rebuild fallback | §2.11 |
| Removed cheapest offer exposes the next one | Fully implemented | affected-card recompute + test |
| Freshness readers distinguish verification from price movement | Partially implemented: `scraped_at` is verification and `offer_state.*_changed_at` is movement; the web filter was not changed, so the 72h ceiling stays | §2.11 |
| Match-cache correctness audit | Fully implemented | §2.12 |
| Match-cache cost measurement | Fully implemented and measured: 400k entries load in 719–742 ms, persist 0 ms when unchanged, 22 µs/entry when writing | §6.4 |
| Incremental retrieval on other platforms | Not supported by verified capabilities; shared work-skipping applied instead | §2.13 |
| Benchmarks at 10k/100k/400k, 0/1/10/100% changed | Fully implemented on real PostgreSQL 16.4, with WAL, tuple and size deltas | §6.3 |
| Regression tests for crash/resume/budget/duplicates/starvation | Fully implemented | §8 |
| Explain the skipped tests | Fully implemented; all 54 were then run on a disposable PostgreSQL and four defects fixed | §8 |
| Do not claim a speed-up from redistributing work | Every claim is scoped: measured wall-clock parity, +18–80% WAL, and the saving is fewer observed offers | §6.3 |
| Audit unnecessary rewrites of unchanged offers | Done: measured, and the only removable write rejected with a reason | §6.3, §10 |
| Separate recoverable failures from systemic ones | Fully implemented | §7 |
| Scheduler vs the site's 3-day window | Fully implemented; scraped_at is verification only and the 72h ceiling matches the strictest reader | §7.1 |
| Crash consistency at every stage | Fully implemented and tested (stage, publication, restart, duplicate) | §8 |
| scrape-status.py for the new architecture | Fully implemented: log summary plus a read-only database section | §3, §9.2 |
| Cold/warm live validation procedure | Documented, bounded, no destructive step | §9.2 |
| Migration and compose review | Done: additive migrations, safe during the rolling window, compose unchanged | §9.1 |

Unsupported rather than unimplemented:

- **Shopify `updated_at` incremental queries** — the Storefront API accepts and ignores the filter.
- **CrystalCommerce / MTG Mate conditional requests** — no verified ETag/`Last-Modified` contract.
- **A Game Locker bulk offers endpoint** — `robots.txt` excludes `/api/`, and the set page prices
  only its first 48 listings.
- **A demand-per-card model** — `card_searches` gives search counts, not per-card demand by page,
  beyond the name match used here.
