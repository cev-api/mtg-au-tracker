# Market observations, statistics and Find Similar

Implemented against the current fork on 9 December 2026. This document describes the actual implementation and deployment requirements, including its limits.

## Audit and compatibility

The implementation inspected the shared scraper contract, Drizzle schema and migration history, all store publication paths, Shopify/MTG Mate/Game Locker/CrystalCommerce and other supported adapters, eBay publication, listing rebuilds, retention, daily rollups, card aggregates, search attribution, set catalogues and card detail controls.

Existing responsibilities remain:

- `store_prices` publishes the cheapest comparable offer at its existing printing/source/seller/condition/price-type grain. `card_listings` remains the physically clustered public listing cache; the existing optimiser and card/search readers keep their interfaces.
- `retailer_key` and curated `marketplace_sellers` links define retailer identity. Healthy direct offers take precedence over the same retailer's marketplace offer for an equivalent printing and condition. Unknown seller links are never inferred.
- `price_history`, `printing_price_daily` and `set_card_daily` remain available to existing charts. They cannot supply historical conditions, seller identities or reliable stock evidence. They are **not** used as historical medians or rich market observations.
- The orphaned `market_movers` migration and former purpose were reviewed. Its three-card, card/set-level shape cannot represent the new printing/condition rankings; it remains untouched, with no new writer or reader.
- The expensive legacy `computeMarketStats()` remains gated by `MARKET_STATS_ENABLED`. Leave that flag disabled. New market jobs do not call its full-history computation.
- eBay's incremental per-card import, pricing and shipping handling remain unchanged. eBay is excluded from the new retailer statistics because that path does not establish a complete retailer catalogue or canonical individual seller cohort.

## Retention and offer identity

Migration `0025_market_observations.sql` is additive. It adds nullable source metadata, inventory quantity and original price to `store_prices`, and nullable Scryfall mana value to `cards`. Existing historical rows are not changed or deleted.

New tables:

| Table | Purpose |
| --- | --- |
| `scrape_runs` | Run identity, source, start/completion, status, completeness, counts, matching rate, duration, publication and reliability |
| `offer_state` | Current individual source-offer state, canonical retailer, provenance, first/last observation and change timestamps |
| `offer_events` | Initial observations and change-only history, including old/new values |
| `market_daily` | Compact daily printing/condition/price-type minimum, numeric median, maximum, retailer breadth and source cohort |
| `market_current` | Rebuildable current measures, seven historical references, recorded extrema/variability and availability-event summaries |
| `market_reports` | Precomputed set/family, retailer/set, search-activity and index summaries |
| `market_index_basket` | Frozen printings, baseline prices, retailer identities and segment membership |
| `market_index_daily` | Complete fixed-basket index observations |
| `card_mechanics` | Versioned derived rules features and structured abilities, with a GIN tag index |
| `discovery_prices` | Small oracle-card price and independent-retailer summaries for indexed discovery queries |

Publication stages each store's raw matched offers in a durable table (`scrape_stage_offers`, migration 0027) while the crawl runs, then reduces them for `store_prices` in one short transaction; the stage is removed in the same transaction that publishes it. History can therefore distinguish separate reported source variants that compete for the same public offer slot, and a crash no longer discards retrieved offers. See `docs/scraper-performance.md` §2.2. Source variant ID is preferred, then product ID, then URL where no ID is exposed. Printing, seller, condition, source and price type remain part of identity. The serial `store_prices.id` is never a historical identity.

The public reduction is one set-based `DISTINCT ON` over the whole staged run (not per 500-row batch), preferring an in-stock offer then the lowest asking price, so the winner cannot depend on streaming order. Comparisons use exact integer cents or PostgreSQL numeric operations. Offers are reconciled in place rather than by deleting and re-inserting the store's catalogue; see `docs/scraper-performance.md`. Each retailer contributes at most one comparable price to a median; even sample sizes average the central two numeric values.

Events distinguish `initial`, `price_increased`, `price_decreased`, `out_of_stock`, `restocked`, `disappeared`, `reappeared` and reliably known `quantity_changed`. Initial events retain starting price, availability, quantity, shipping and original price. First observation means first observed **by this instrumentation**, not the product's creation date. Initial observations never count as restocks. A repeated identical scrape writes no new events.

All observation/state/event writes occur inside the catalogue publication transaction. A failure rolls them back and records a failed run separately. A killed process can leave a `running` run; this is excluded from statistics. Per-source advisory locks prevent overlapping publications from racing.

Missing offers are marked disappeared only after a complete, reliable run. Partial crawls preserve unseen public stock and timestamps. An unmatched URL is not evidence of stock loss. A URL rematched to another printing is also not treated as stock loss. The existing delisted-public-listing retention remains in place, with new metadata carried forward.

Reliability requires a complete crawl, nonzero matched observations, at least a 50% match rate and no catastrophic shrink below half the previous in-stock public catalogue. Card Critter's positively verified empty catalogue is a special case. This guard is conservative, not proof that a retailer's own response was complete. MTG Mate, CrystalCommerce, Cardtastic and Grand J now mark skipped failures/truncation incomplete instead of silently publishing disappearance evidence. Existing request/retry strategies are preserved.

Availability is an observation, never a sale. Staleness/unknown status is interpreted from timestamps and the latest source run, rather than rewriting an old positive observation as a new negative one.

### Information retained by source

| Source | Additional retained data from existing responses |
| --- | --- |
| Shopify Storefront | Product/variant IDs, SKU, creation/modification timestamps and compare-at price; quantity stays NULL |
| MTG Mate | `quantity` and `uuid` |
| Game Locker | `available`, catalogue/card IDs and existing seller identity |
| CrystalCommerce | Existing variant form `data-id`; inspected HTML/fixtures do not establish a reliable total quantity, so quantity stays NULL |
| WooCommerce | Existing product/variation IDs, SKU and regular price where supplied by the already-fetched response |
| Magento | Explicit product ID where present in listing HTML |
| Grand J | Existing product ID |
| Magic Hothub | Already-parsed numeric stock quantity |
| Decked Out | Already-parsed SKU |
| Warhold | Already-validated variant ID |
| Card Critter | Already-validated copy ID |
| Cardtastic | Native product ID from the existing product route |
| Other adapters | Generic shipping/source fields propagate when supplied; unsupported optional fields remain NULL |

Shopify creation/modification and compare-at fields are requested on the **same** existing GraphQL requests. No extra HTTP requests, credentials, quantity probing, cart manipulation or new API services were introduced. Shopify's synthetic `inventory_quantity: 0` is never persisted as real quantity. Location variants still represent the retailer's combined stock; the chosen available minimum carries its own source metadata.

`buildPriceRow()` now propagates `shippingCost`, including a real `0.00` for free shipping. NULL remains unknown. Delivered comparisons add the chosen offer's known item shipping or existing retailer flat rate for a single-card order. They are not multi-card postage quotes. Marketplace postage does not inherit a linked direct storefront's shipping policy.

Condition stays in offer identity. A condition change cannot safely be asserted to represent the same physical copy across these heterogeneous sources, so it is represented by distinct offers rather than a fabricated `condition_changed` event. Metadata/shipping changes alone are not separate event categories; historical delivered-price reconstruction is not offered.

## Market aggregation and customer statistics

`initialize:discovery` now runs automatically on startup and in the native deployment helper before swapping releases. It derives mechanics from already-stored Oracle text and current statistics from existing fresh catalogue listings, without HTTP requests. A market initialization completed within fifteen minutes is reused on restart. `refresh:market` also runs after scrape groups/manual runs and in the market cron. Newly instrumented sources require their latest run to be successful, reliable, complete and completed within three days. Fresh existing listings from sources with no run metadata can support current comparisons, but are labelled internally as current-only coverage; they never generate synthetic runs, events or historical daily observations. Sources whose latest run is partial, failed or running are excluded. Current reports expire from the web after one day without refresh; page timestamps show the last generated data.

The job reads current state, resolves canonical identities, prefers healthy direct offers and selects the minimum in-stock offer per independent retailer. Missing/disappeared observations can retain a zero-retailer printing dimension. Unknown conditions cannot supply comparable rankings. Condition labels follow the existing adapters: some listings inherit the project’s established NM default when a retailer omits a condition option. This change does not certify grading or silently rewrite those working adapters. That inherited assumption is a limitation of condition comparisons. Quantity is not an input to any market-wide statistic.

A versioned hash of canonical retailer identities is computed separately for each printing, condition and price type, including recorded out-of-stock identities. Daily comparisons require that printing's **same** tracked retailers. An unrelated retailer joining or failing cannot invalidate its history. Legacy global hashes remain stored but are not misrepresented as the new comparison groups; no historical coverage is fabricated.

Daily rows are the latest successful rollup for that Brisbane calendar date: minimum/median/maximum **across current independent retailer asking prices**, not an intraday low across all scraped observations. They do not contain per-offer snapshots or daily retailer price maps. Repeated refreshes update that day's derived row. Legacy observations are never backfilled into these richer aggregates.

The rollup performs one bounded scan of at most 90 days of the compact daily table. Common measures and seven reference dates are persisted in `market_current`; web requests do not aggregate raw history or events. Charts fetch at most 48 selected printings × 90 prior daily observations after ranking, with matching cohorts. Discovery joins a small precomputed oracle-card price table before its candidate limit.

Retention is bounded: daily market aggregates retain approximately 120 days; offer events, run metadata and offer states not seen for 180 days expire. A return beyond state retention is a new observation. Historical index values and its frozen basket are retained. Legacy history retention is unchanged. These are ordinary indexed tables: no expensive repartitioning of the legacy 89-million-row history was introduced. Production retention/index maintenance should be monitored as the new event volume becomes known.

### `/stats`

The responsive page is linked from desktop navigation and the mobile menu. It uses the existing theme, thumbnails, card/printing links and shared components. GET filters and navigation are shareable and work with browser back/forward.

- **Price movements:** the default view shows actual retailer price cuts and increases, in percentage or dollar order. It compares the first recorded old price in the selected period with the same currently available offer, displays the retailer and last price-change observation, and excludes initial listings, unreliable runs, changed identities, sold-out offers and net reversals. A minimum-change filter defaults to 50¢. Compact summaries are refreshed from reliable offer events, not calculated on web requests. Separate market-minimum rankings use 1/3/7/14/30/60/90-day exact references; near/new recorded lows, new recorded highs and relative daily variability. Market-minimum moves require a $1 reference, three retailers at both endpoints and at least a 50¢ change. Recorded extrema and variability require seven comparable prior observed days and cover at most 90 days, not all-time history.
- **Best deals:** percentage/dollar savings versus current numeric retailer median, historical reductions, retailer spread, and separately labelled retailer-advertised discounts. Median/spread comparisons require at least three canonical retailers. Delivered prices appear only with known postage.
- **Availability:** one/few retailers, increasing/decreasing retailer breadth, explicit restocks, reappeared offers, newly available printings with a recorded zero-stock baseline, repeated availability changes and interpretable rising-price/falling-availability or cooling components. Event summaries count a canonical retailer/event type/day once. No arbitrary momentum score or demand prediction is displayed.
- **Collectors:** exact physical foil/nonfoil counterparts, cheaper foils, foil premiums, borderless alternatives at the same price or cheaper, extended-art/showcase alternatives at most 25% above a standard counterpart, Secret Lair, affordable mythics/rare variants, original printings, original/reprint premiums, expensive/scarce treatments and premium cards with standard alternatives at most $10. The affordable foil view caps premiums at 10%. Alternative artworks are explicitly distinguished from exact foil upgrades. Etched is not treated as ordinary foil.
- **Sets:** available subtotals, complete costs only with 100% coverage, availability, available mythic averages, exact foil/nonfoil ratios and historical changes over identical paired printing baskets. Filters distinguish finish, treatment, language scope and release type. Recursive parent-family summaries preserve the same denominators and numeric calculations. Historical set changes show their paired printing count; newly available cards cannot inflate the comparison basket. They require five comparable printings for movement ranking.
- **Retailers:** normalized asking-price/median ratios with eligible-basket counts, unique printing catalogue, set breadth, foil selection and exclusives. Overall price comparisons require 30 eligible offers; set-specific comparisons and buylist ratios require 10. Each underlying comparable median needs three retailers. Catalogue mix still differs; the UI explains that this is not a universal cheapest-store claim.
- **Scrymarket search activity:** only aggregate attributed card counts, at least ten over fourteen days; weekly changes require ten in each week. These are not unique-user counts or Australian sales. Top-result attribution is disclosed. No raw customer queries are exposed. Fresh oracle-card price/availability summaries provide purchasing context. Shareable views rank total activity or weekly trends, and filter to limited retailer breadth or cards with a comparable printing at least 20% below its current median.

All filters operate on actual stored data; empty states replace unsupported or insufficient statistics. Individual preconstructed decks/sealed products and expansion search trends are not inferred from card searches or invented composition data.

### Prospective asking-price index

After at least fourteen qualifying observed dates, a deterministic sample of up to 500 English near-mint printings with at least three retailers is frozen (minimum thirty printings). Each printing's contributing retailer identities and baseline minimum are frozen too. New retailers cannot change an existing basket member's price measure.

After seven further days, complete segments publish `100 × mean(current comparable minimum / baseline minimum)` using PostgreSQL numeric arithmetic. Every frozen printing and every contributing retailer must still have comparable current coverage. Missing members suppress that segment; they are never replaced or silently removed. Same-day provisional index rows are invalidated when coverage becomes incomplete.

Segments include overall, finish, rarity, Commander/Standard legality at basket formation, and set; a segment needs ten members. This is a tracked sample, not a claim to value every Australian MTG card or predict prices. Its strict completeness requirement may leave the index unavailable for extended periods. Legalities and basket membership are not retroactively changed. No unsupported legacy index is fabricated.

## Find Similar

The card detail page links to `/cards/[slug]/similar`. Existing listing/unlisted tiles, card images, mana symbols and want-list interactions are reused. Results group by oracle identity and exclude the source; unavailable cards remain discoverable by default.

`refresh:mechanics` and the Scryfall import derive versioned features in resumable 500-card batches. Only changed card name/rules or extraction version is processed. A feature-refresh failure is logged without blocking the existing committed card import or facet refresh; the standalone command remains available to retry. Bulk writes avoid per-card network round trips; GIN pending entries are merged and table statistics analyzed after changes. Double-faced rules and real Scryfall mana value, previously discarded by this import, are retained. Original Oracle text is never replaced by normalized text.

Extraction separates abilities, modes and faces; modal choices inherit their header trigger. It recognizes common triggers, effects, roles, recurring/optional/conditional/cost restrictions, effect magnitudes and common token attributes. Trigger actions are separated from resulting effects: “whenever you draw” is not itself a draw-card effect. Self life loss, opponent life loss, life gain, damage and token copying have distinct categories. Only recognizable reminder templates are removed; meaningful parentheses survive.

Indexed tags retrieve at most 600 candidates. Supporting metadata filters apply before that limit. Detailed scoring compares abilities locally: substantive shared effects dominate, shared triggers and attributes add weight, exact normalized matches receive a bonus and lexical overlap is tightly bounded. Trigger-only matches score poorly in the default mode; the explicit trigger mode retrieves/ranks trigger candidates directly. Related damage/life-loss effects remain labelled as different. Results explain shared mechanics, different timing/recipients and missing source effects rather than showing an unexplained percentage.

Modes cover all/closest, triggers, effects, tokens and recurring abilities. Users can select a source ability or derived mechanic, Commander colour identity, mana value, format, card/creature type, rarity, price, stock-only and relevance/price/mana/availability ordering. Cross-colour discovery remains the default. Colourless and unrestricted identity are separate choices.

Limitations: this is deterministic template matching, not a complete Magic rules interpreter. Unrecognized effects, ability-word variants, complex conditionals, unusual token types and contextual pronouns can lose nuance. Text and differences remain visible for review. Candidate/result caps and hourly caching are disclosed. No all-pairs comparison, embedding service, paid API or additional infrastructure is required.

## Deployment and recovery

1. Apply `pnpm --filter @mtg-au/scraper db:migrate` from the new scraper image before restarting the new services, following `scripts/deploy.sh`. The additive columns/tables are compatible with the previous application version. Review normal database backup and lock monitoring procedures; the migration does not scan/backfill raw history.
2. Restart the scraper/web with the matching code. Keep `MARKET_STATS_ENABLED` disabled. Existing source prices and charts continue serving before the new tables populate.
3. Startup/deployment automatically runs `pnpm --filter @mtg-au/scraper initialize:discovery`. No new retailer scrape or Scryfall download is needed for stored Oracle text and current quotes. The same command can retry local initialization manually. Mana filters can use stored mana symbols when the new mana-value column is empty. Previously discarded face text still needs the normal Scryfall import where no rules text was stored.
4. Current comparisons are available from existing fresh quotes immediately after initialization. Allow normal store crawls to collect actual offer observations for richer future history. Run `pnpm --filter @mtg-au/scraper refresh:market` to refresh immediately after successful crawls, or wait for the normal publication/cron hooks. Recorded retailer changes are available as soon as verified price-change events exist. Daily market-minimum views require their stated periods and per-printing retailer coverage.
5. Rollback application code if necessary without dropping these tables. All new market summaries are derived and rebuildable; observation history and legacy records should be preserved. Interrupted scrape transactions roll back; rerunning a source is safe. A killed scheduled process's run row remains a health signal until the next run.

No rich-offer historical backfill exists because the missing information was never collected. No mandatory full-history startup job was introduced. The existing set-daily cold start was made safe too: it begins with yesterday/today instead of automatically walking the entire legacy history.

Optional **legacy chart** backfills are explicit, date-bounded and idempotent:

```sh
pnpm --filter @mtg-au/scraper refresh:printing-daily 30
pnpm --filter @mtg-au/scraper refresh:set-card-daily --days=30
```

Check each table's configured retention limit before choosing a window. These jobs constrain reads by `recorded_at` and preserve partition pruning. Each date commits independently; interrupted runs can safely be repeated. They do not manufacture rich offer provenance or availability.

## Validation

The full automated suite passed: **969 passed, 0 failed, 20 existing skipped tests** (including the optional PostgreSQL integration suite). Scraper/web TypeScript checks, migration generation/drift check and a standard Next.js production build also passed. PostgreSQL-engine integration tests cover transactional publication/rollback, initial-versus-restock events, explicit losses, partial crawls, variants/sellers/conditions, cross-batch minima, shipping/unknown quantity, canonical retailer deduplication, exact medians, stale/changed cohorts, set family coverage/consistent baskets, all ranking queries, foil identity, incremental rules extraction, indexed discovery, fixed index membership and incomplete-index suppression.

The optional integration suite uses an isolated PGlite PostgreSQL engine and the production Drizzle SQL driver. It adds no product dependency and never connects to production. To reproduce, install PGlite outside the workspace and point to that package directory:

```sh
npm install --prefix /tmp/scrymarket-test @electric-sql/pglite --no-save
MARKET_TEST_PGLITE_PATH=/tmp/scrymarket-test/node_modules/@electric-sql/pglite \
MARKET_TEST_REPORT=/tmp/market-benchmark.json \
pnpm exec vitest run --maxWorkers=2
```

Without that environment variable only the optional integration suite is skipped; ordinary tests remain available through `pnpm test`. The pre-existing concurrency scheduling test was made deterministic with a deferred gate instead of wall-clock timing; no scheduler runtime behaviour changed.

Benchmark evidence is in `market-discovery-benchmark.json`. It uses synthetic **test-only** fixtures: 16,000 current offers, 2,000 printings, 28,000 daily aggregate rows and 30,000 mechanical-feature rows. Timings and `EXPLAIN (ANALYZE, BUFFERS)` plans describe an in-memory local engine on Windows, **not production HDD latency**. The mechanical tag lookup uses its GIN bitmap index after pending-list cleanup. Production-scale cold-cache timings, concurrency, WAL/vacuum pressure and retention growth still need observation after deployment; no unsupported production speedup is claimed. The saved run measured 474.6 ms for current rollup, 575.1 ms with the fourteen-day aggregate fixture, and 52.2 ms for ranking plus bounded chart retrieval. These are local test timings only.

Windows/NAS package junctions prevented reliable local dependency execution in the shared repository, so verification used an isolated temporary copy of the same changed files. The normal standalone build compiled/typechecked/generated pages but Windows rejected its final symlink packaging with `EPERM`; standard output built successfully in that verification copy. The repository's Linux/Docker `standalone` configuration was preserved. A live production browser/database smoke test and actual production migration were not performed as part of this implementation.

The implementation deliberately does not claim confirmed sales, customer demand, all-time lows, an automatically changing market index, reliable per-expansion search attribution, a complete rules engine, or historically unavailable seller/condition/stock information.

## File inventory

### Added

- `apps/scraper/drizzle/0025_market_observations.sql`
- `apps/scraper/drizzle/meta/0025_snapshot.json`
- `apps/scraper/src/market/initialize-discovery.ts`
- `apps/scraper/src/market/offer-observations.ts`
- `apps/scraper/src/market/refresh-market.ts`
- `apps/scraper/src/scryfall/refresh-mechanics.ts`
- `apps/scraper/src/stores/crawl-completeness.test.ts`
- `apps/scraper/test/market.integration.test.ts`
- `apps/web/src/app/cards/[slug]/similar/page.tsx`
- `apps/web/src/app/stats/page.tsx`
- `apps/web/src/lib/db/market-generation.test.ts`
- `apps/web/src/lib/db/market-generation.ts`
- `apps/web/src/lib/db/similar.ts`
- `apps/web/src/lib/db/stats-searches.ts`
- `apps/web/src/lib/db/stats.ts`
- `docs/market-discovery-benchmark.json`
- `docs/market-discovery.md`
- `packages/shared/src/mechanics.test.ts`
- `packages/shared/src/mechanics.ts`
- `packages/shared/src/utils/money.test.ts`
- `packages/shared/src/utils/money.ts`

### Modified

- `apps/scraper/drizzle/meta/_journal.json`
- `apps/scraper/package.json`
- `apps/scraper/src/index.ts`
- `apps/scraper/src/lib/schema.ts`
- `apps/scraper/src/lib/utils.test.ts`
- `apps/scraper/src/market/compute-market-stats.ts`
- `apps/scraper/src/market/refresh-set-card-daily.ts`
- `apps/scraper/src/scryfall/bulk-import.ts`
- `apps/scraper/src/scryfall/transform.test.ts`
- `apps/scraper/src/scryfall/transform.ts`
- `apps/scraper/src/stores/cardcritter.ts`
- `apps/scraper/src/stores/cardtastic.test.ts`
- `apps/scraper/src/stores/cardtastic.ts`
- `apps/scraper/src/stores/crystalcommerce.test.ts`
- `apps/scraper/src/stores/crystalcommerce.ts`
- `apps/scraper/src/stores/gamelocker.ts`
- `apps/scraper/src/stores/grandjgames.ts`
- `apps/scraper/src/stores/magento.ts`
- `apps/scraper/src/stores/mtgmate.ts`
- `apps/scraper/src/stores/run-all-publish.test.ts`
- `apps/scraper/src/stores/run-all.test.ts`
- `apps/scraper/src/stores/run-all.ts`
- `apps/scraper/src/stores/run-store.ts`
- `apps/scraper/src/stores/shopify-graphql.ts`
- `apps/scraper/src/stores/shopify-types.ts`
- `apps/scraper/src/stores/shopify.test.ts`
- `apps/scraper/src/stores/shopify.ts`
- `apps/scraper/src/stores/singles-catalogues.ts`
- `apps/scraper/src/stores/woocommerce.ts`
- `apps/web/src/app/cards/[slug]/CardDetailView.tsx`
- `apps/web/src/app/layout.tsx`
- `apps/web/src/lib/nav.ts`
- `packages/shared/src/index.ts`
- `packages/shared/src/types/scraper.ts`
- `vitest.config.ts`

## Existing-installation initialization fix

Find Similar and current statistics do not require a new retailer scrape. Initial deployment previously left derived tables empty on an existing database; this is corrected by automatic local initialization. Web caches now use completed initialization/refresh generations, bypass caching before initialization, and invalidate immediately when a generation changes. A visit during startup cannot pin an empty result for an hour. Legacy current quotes contribute to current asking-price comparisons only; reliable historical price/availability changes still require prospective observations. The header uses a **Stats** button with Browse Sets styling, and the mobile menu also labels it Stats.
