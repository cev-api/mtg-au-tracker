# Retailer repair validation

This is a review report for the local changes; it is not a production deployment report.

## Bounded live validation, 11 December

Fresh Shopify collection responses were retrieved from the VPS without publishing or changing production data. HOKO and Urban Empire were fully paginated in two requests each; Mayhem was checked with one request, and Heretics was stopped after one 429 with no `Retry-After`. The responses were mapped and matched locally against the saved 155,083-entry Scryfall printing index, which is a snapshot rather than a live production matcher. The results below measure matching outcomes, not independently audited accuracy; they must not be presented as production results.

| Metric | HOKO, before → local validation | Urban Empire, before → local validation |
|---|---|---|
| Products / variants retrieved | Not recorded → 478 / 478 | Not recorded → 290 / 290 |
| Eligible observations | 474 processed → 474 | 250 processed → 252 |
| Matched | 105 → 190 | 73 → 124 |
| Unmatched | 369 → 284 | 177 → 128 |
| Match rate | 22.2% → 40.1% | 29.2% → 49.2% |
| Products producing no eligible observation | Not recorded → 4 | Not recorded → 38 |
| HTTP requests | 2 → 2 | 2 → 2 |

The comparisons use different retrieval dates and an offline matcher snapshot. No cache or publication was used in the validation; cache hit/miss and publication duration are therefore not applicable. Local index construction and matching for all three returned catalogues together took approximately 0.6 seconds, excluding retrieval and file loading. HOKO's remaining failures were unknown name 52, ambiguous printing 88, missing collector 34, unknown set 28, and no exact printing 82. Urban's were unknown set 40, unknown name 37, missing collector 35, no exact printing 6, finish mismatch 7, source incomplete 2, and ambiguous printing 1. Neither result meets the 90% target.

Mayhem returned 13 products: nine boxes and four booster packs; none produced an eligible single. Heretics returned HTTP 429 on its only request, so its catalogue and cooldown behavior could not be validated end-to-end. Manually checked local printing records include Picard `TRK #497` with showcase and surge-foil metadata, and Jace, the Mind Sculptor `BLC #93` with borderless and raised-foil metadata. Full raw responses and matching outcomes are saved in `.local-tools/retailer-probe-2026-12-11.jsonl` and `.local-tools/retailer-validation-2026-12-11.json`; this directory is gitignored.

## Evidence and comparison

The request reports the latest production HOKO run as 474 processed, 105 matched and 369 unmatched (22.2%), and Urban Empire as 250 processed, 73 matched and 177 unmatched (29.2%). Those totals are not independently verified eligible-singles counts. The older local `.local-tools/unmatched-audit.jsonl.gz` snapshot contains 370 HOKO and 153 Urban Empire unmatched rows dated 8 December. Its retained fields are parsed names, set labels, prices and URLs, not complete Shopify variant/product payloads; it cannot reproduce every original matching input or stock verification.

The live HOKO singles collection showed 478 items when inspected; its broader Magic collection showed 480 items and included a sealed deck and a card bundle. Urban Empire's Picard product page explicitly gives collector number 497, Showcase and Surge Foil in its description and image alt text. The Picard test verifies extraction from both forms but is not a production match-rate measurement. The Mayhem discovery above confirms that its present 13-product collection contains no eligible singles. Previous inventory remains visible and no catalogue is marked verified empty.

## Changes

- HOKO's `mapProduct` parsing removes its leading game label, understands the observed Near Mint suffix and collector-only titles, resolves known Commander labels, and rejects explicit graded listings. The existing singles collection and product-type allowlist exclude the observed sealed and bundle listings. The sealed scraper is not disabled or newly configured.
- Urban Empire uses an opt-in paginated GraphQL query for description and featured-image alt text. Collector numbers are accepted from an explicitly labelled description or an alt text beginning with the parsed name. Conflicting numbers prevent matching. Multiple treatment parentheses are parsed; `UMP` is not mapped to an invented Scryfall set.
- Heretics Haven stops on the first 429 and records a durable cooldown in `source_schedule`. `Retry-After` numeric and HTTP-date forms are parsed; the fallback is 45 minutes, configurable with `HERETICS_COOLDOWN_MINUTES`, with exponential backoff across consecutive rate-limited runs. Scheduled and manual entry points check the persisted gate, including under the source lock. A successful complete retrieval clears it. The existing partial-crawl reconciliation retains unseen inventory.
- Mayhem remains a registered, website-enabled store, while `singlesScrapingDisabled` excludes it from singles scraper registration. Sealed registration is independent. No automatic weekly discovery is implemented.
- HOKO and Urban Empire parser revisions alone were raised to 2. The existing fingerprint includes extracted matching inputs, and the existing staged publication removes obsolete active matches for the same source offer while preserving price history. Previous unmatched rows for these four stores are archived when a new run begins.
- Shopify retrieval counters include product, variant, eligible observation and known exclusion counts. The status helper displays these counts, match reasons and cooldown state. Exclusion counts only classify recognised cases; an unclassified product is not represented as a known sealed, graded or accessory exclusion.

The migration `0031_source_cooldown.sql` adds cooldown fields, a JSON diagnostics column and an unmatched-observation archive. It must be applied before this code runs. Existing rows are not purged, and no global match-cache flush is needed.

## Reuse and limits

`pnpm --filter @mtg-au/scraper exec tsx src/stores/rematch-stored-observations.ts hoko_collectables` (or `urban_empire`) performs a read-only rematch of current unmatched rows that explicitly contain finish, set and collector evidence. It neither publishes offers nor updates verification timestamps. Most rows in the older snapshot lack one or more of those fields, so a subsequent bounded source scrape is needed to collect missing metadata and safely reconcile stock and corrected offers.

HOKO titles with generic labels such as `Promos` or `Avatar`, and Urban Empire `UMP` listings, remain potentially ambiguous without stronger evidence. Full catalogue match accuracy, product/variant exclusion coverage, restart behavior against PostgreSQL and corrected-match publication have not been measured in production. Retailer access restrictions and a viable alternate Heretics endpoint remain unverified. The new cooldown and archive migration have not been exercised against a disposable PostgreSQL instance here.

The configured Storefront version `2025-01` is outside Shopify's supported version window. Shopify says requests to inaccessible versions fall forward to the oldest accessible stable version, and the response's `X-Shopify-API-Version` identifies the version actually used. The observed 429 did not provide a usable response header in this environment, so the version serving Heretics could not be confirmed. See [Shopify API versioning](https://shopify.dev/docs/api/usage/versioning). Changing the shared API version would affect other retailers and is outside this targeted change.

## Checks and expected cost

The complete Vitest run in a temporary local validation copy passed 1,083 tests; 55 were skipped because their optional environments were not present. Scraper TypeScript checking passed. Database integration tests among the skipped tests require a disposable migrated PostgreSQL database. No production service was restarted and no unrestricted scrape was started.

Urban's extra description and one image-alt field add response bytes but no per-product HTTP requests. The cooldown saves repeat Heretics requests during throttling. Mayhem's paused singles source saves its regular crawl. The archive adds storage proportional to unmatched rows from the four targeted sources; product diagnostics add one small JSON update per targeted completed run. CPU and RAM effects are expected to be small but have not been measured on the VPS.
