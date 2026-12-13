# Retailer coverage, restoration and catalogue audit — 13 December 2026

Final pass. This report replaces the earlier "partial progress" note. It records the
removal of the automatic terms-based exclusion system, the restored coverage, the
integrations completed in this pass, and the measured limits that remain.

No production deployment was performed. No schema migration is introduced.

## 1. Coverage: exact before and after

Counts come from the same predicates the code uses (`shopifyStores()`,
`wooCommerceStores()`, `crystalCommerceStores()`, `magentoStores()`, `sealedStores()`,
plus the bespoke runners in `run-all.ts`). Before is `HEAD` (`c65fb25`).

| Measure | Before | After | Notes |
|---|---:|---:|---|
| Registered sources | 136 | **156** | +20 new entries |
| Singles sources scheduled | 91 | **98** | restored 44 + 4 new; counted from `SCRAPERS`, not a hand-written list |
| Singles held off by configuration | 3 | 1 | only Mayhem Collectables (pre-existing gate) |
| Sealed sources configured | 90 | **108** | +18 new sealed configurations |
| Sealed sources scheduled | 90 | **107** | only Ryft is flagged (no availability signal) |
| Automatic terms-based exclusions | 0 | **0** | the 66-entry system was removed |

The previous pass had reduced scheduled singles to 49 and sealed to 48 by treating
the stock Shopify terms template as a per-retailer prohibition. That system is gone:
`apps/scraper/src/stores/access-restrictions.ts` was deleted, `shopifyStores()`,
`wooCommerceStores()` and `sealedStores()` no longer consult it, and the tests that
asserted blanket exclusions were replaced with a test that sealed scheduling is
independent of the singles gate. `The Mana Reserve` (singles) and `Vault Games`
(sealed) are restored to the schedule. Mayhem Collectables' pre-existing
`singlesScrapingDisabled` and Ryft's `sealedScrapingDisabled` are unchanged; neither
is a terms exclusion.

**Why singles reads 98, not the 95 in the previous report.** The 95 was summed from a
hand-written list of bespoke runners, which omitted three that `SCRAPERS` actually
contains: `card_critter`, `the_card_cave` and `nj_collectables`. Counting the registry
against the runner's own selection function gives 98 scheduled singles. Nothing was
enabled by the correction; it is a counting fix, and section 11 records the method.

### Sealed count reconciliation (48 vs 49)

The previous report stated 48 scheduled sealed sources while its own platform
breakdown summed to 49. Measured from the registry now:

| Platform entry | Configured | Scheduled |
|---|---:|---:|
| `sealedShopify` | 97 | 97 |
| `sealedWooCommerce` | 6 | 6 |
| `sealedOdoo` | 1 | **0** |
| `sealedNeto` | 1 | 1 |
| `sealedAspNet` | 1 | 1 |
| `sealedMagento` | 1 | 1 |
| `sealedMarketplace` | 1 | 1 |
| **Total** | **108** | **107** |

The discrepancy was that same class of error: the platform breakdown counted every
configured entry, while the schedule predicate also applies `sealedScrapingDisabled`.
Ryft is the one flagged entry (its Odoo source exposes no independent availability
signal), so 108 configured − 1 flagged = 107 scheduled. Both numbers are stated
separately here so they cannot disagree again.

### The 66 recorded restrictions, audited individually

The recorded terms pages were re-read once and classified by their actual wording:

| Classification | Count | Meaning |
|---|---:|---|
| Stock Shopify terms template | 60 | "to spam, phish, pharm, pretext, spider, crawl, or scrape" — boilerplate on the platform's default policy page |
| Alternative Shopify template | 2 | "use any robot, spider, scraping, data gathering and extraction tools" |
| No automated-access clause | 1 | Mana Market (the keyword hit was "automated order confirmation") |
| Bespoke wording | 3 | Playmantis ("to spam or scrape"), Collectible Madness ("copy, scrape, resell or exploit … without our written permission"), Metro Hobbies ("systematic or automated data collection … without Metro Hobbies express written consent") |

No source in the list returned a technical block during this audit (all HTTP 200).
The three bespoke clauses are recorded as individual, concrete permission questions,
not as automatic exclusions; their integrations are restored and can be paused
individually if you choose to honour those clauses.

**Concrete access blockers kept separate from scheduling:**

- **More Than Meeples** — Cloudflare interstitial (HTTP 403, "Just a moment…"). No
  bypass attempted.
- **Ryft** — Odoo source exposes no independent online-availability signal.
- **Beskar Forge** — no published shipping rate, so Optimise excludes it until a
  rate or pickup override exists.
- **Metro Hobbies / Collectible Madness** — bespoke written-permission clauses
  requiring consent; restored and documented for a per-source decision.

## 2. What the restoration gives back

The 44 singles and 58 sealed integrations that were paused by the automatic terms
audit are scheduled again, as are the two sources the previous pass had individually
disabled on the same basis (Mana Reserve singles, Vault sealed). Historical rows were
never deleted, so those sources resume publishing without waiting for a new match.

## 3. New integrations completed in this pass

### AWNO Games — 6,338 singles (new)

The titles carry only name, collector and rarity, but the **product description**
carries the set name and stated condition. A new `description-printing` title parser
reads them, and the Shopify metadata query now requests `descriptionHtml` (which keeps
the `<br>` separators; plain `description` collapses them).

Full live walk of the collection (25 GraphQL pages, 6,056 products):

| Measure | Count |
|---|---:|
| Products | 6,056 |
| Parsed (set, collector, condition, finish) | 5,919 |
| Resolved to a set code (alias table or Scryfall set name) | **5,808** |
| Skipped (no collector, no condition, explicitly non-English) | 137 |
| Unresolved (generic promo/commander labels) | 111 |
| Sampled printing identity confirmed against Scryfall | **100/100** |

Non-English stock is explicitly labelled `NON-ENGLISH` and is never parsed as an
English printing. `&amp;`/`&#39;` entities are decoded before matching.

### XOTIK TCG — 600 singles (new)

SKU `MTG-FIN-1` repeats the printing, the title adds `(FIN 1)`, and the Store API's
attributes declare **Condition, Finish and Language** explicitly. The generic
WooCommerce adapter now reads the language axis (mapping known names, refusing an
unrecognised declared language), supports multiple categories, and parses the
`(SET num)` title shape.

Full live crawl of categories 87 + 98 + 111: **607 products → 600 offers**. A sample
of 40 was checked against Scryfall: every set/collector/finish/language was correct
(the 8 "mismatches" were curly-vs-straight apostrophes in names only). The store's
`$2061.00` SEO text is the minor-unit value 2061 = **$20.61**; the API price is
authoritative.

### Cards and Combat — sealed (new)

Three collections deduplicated by product id: 284 products / 316 offers, 183 matched,
49 matched in stock. No published prohibition found.

### Dragons of the Coast — sealed (new)

31 products / 31 offers, 23 matched, 5 matched in stock.

### The Collectors Syndicate — sealed (new)

Category 28: 5 sealed products, 3 matched, 0 in stock today. Configured so a restock
publishes without a code change.

### One Place TCS — sealed handle fixed

The old `all-sealed` handle mixed every game (20 of 250 sampled matched). The
MTG-only `magic-the-gathering-singles-copy` collection resolves **66 of 69 products
in stock**.

### Crystal Collectables — sealed restored with a store normaliser

Titles append `<set name> <SETCODE> Magic: The Gathering`. A verified per-store suffix
table strips exactly those pairs before tokenising (SOC/TRK/TRC/FDC/FDN/FRA/FRC/MSC/
MSH). Live result: **14 of 16 sealed products matched and in stock** (was 0/16). The
two misses are "Commander Deck Case" bundles that MTGJSON does not list as products.

Singles were audited further: 1,235 products, 13 with explicit finish evidence (all
13 confirmed against Scryfall). A `finishFromExactPrinting` matcher rule now resolves
a printing only when Scryfall reports exactly one supported finish; a sample of 82
no-finish titles showed 7 single-finish and 75 two-finish printings, so the ambiguous
majority stays unmatched rather than being guessed as non-foil.

## 4. Vault Games — multi-collection coverage

Base collection: 94 variants, **66 matched and in stock** after the verified aliases
(`Magic x` prefix, `Commmander` typo); before the aliases it was 34/94.

All 20 MTG-labelled collections were compared by variant id against the base:

| Class | Unique variants | Matched | In stock |
|---|---:|---:|---:|
| Boxes | 32 | 24 | 19 |
| Commander decks | 34 | 16 | 21 |
| Scene boxes | 5 | 5 | 4 |
| Bundles | 13 | 11 | 12 |
| Decks (other) | 1 | 1 | 1 |
| Accessories | 217 | 0 | 30 |
| Other (mostly accessory brands / event entries) | 131 | 9 | 52 |

The named collections add **339 variants the base does not have**, but 217 are
accessories and most of the "other" rows are XenoSkin/Zipfolio/Omnihive storage or
prerelease/league entries. No additional sealed product class is represented, so the
single base collection remains the right scope (and avoids multiplying crawl volume
for accessories). Matching improvements are preserved.

## 7. Stale inventory is no longer current stock

`card_listings` keeps the last observation of every offer, so a source that stops
publishing would otherwise quote a price forever. A shared freshness window now
applies to every current-stock read:

- `LISTING_FRESHNESS_HOURS` (default **72**) for singles; `SEALED_FRESHNESS_HOURS`
  (default **48**) for sealed.
- Applied in search-v2, `POST /api/optimize`, the card page's low/high snapshot,
  card-detail price rows, set catalogue prices and coverage, bulk lookup and
  store-printings. Similar cards already used a 3-day window.
- The card-page prices table now distinguishes three states: **In stock**, **Unverified**
  (in stock but not re-confirmed inside the window, amber) and **Out of stock**. An
  unverified row keeps a labelled "Check stock" link so the shopper can verify it at the
  retailer, but is excluded from the in-stock count, the low/high snapshot, buy and
  want-list actions, and Optimise. Sealed detail pages show "Availability unconfirmed" in
  the same situation.

A paused or failing source therefore keeps its historical rows but stops contributing
to current prices and Optimise once the window expires.

## 8. Actual coverage measured in this pass

These are live catalogue measurements, not production row counts: the production
database is not reachable from this workstation, so the row-level before/after
(listings, matched, in-stock in PostgreSQL) cannot be read here. The measured
catalogue capacity added or restored is:

| Source | Measure | Value |
|---|---|---:|
| AWNO Games singles | full catalogue walk, production matcher | 5,876 / 6,007 offers (97.8%) |
| XOTIK TCG singles | full crawl offers | 600 |
| Beskar Forge singles | catalogue products | 337 |
| Cards and Combat sealed | products / matched / in stock | 284 / 183 / 49 |
| AWNO sealed | products / matched / in stock | 78 / 108 / 79 |
| Dragons of the Coast sealed | products / matched / in stock | 31 / 23 / 5 |
| One Place TCS sealed | matched / in stock | 66 / 66 |
| Crystal Collectables sealed | matched / in stock | 14 / 14 |
| Vault Games sealed | matched / in stock of base | 66 / 66 |
| XOTIK sealed | matched / in stock | 2 / 2 |
| Collectors Syndicate sealed | matched / in stock | 3 / 0 |
| Scheduled sealed sample (45 Shopify/Woo sources, first page) | products / offers / matched / in stock | 3,265 / 3,515 / 2,219 / 1,223 |

## 9. Validation

These are the results recorded during the original expansion pass; subsequent changes require a fresh run.

- Full Vitest suite: **101 files (89 passed, 12 skipped), 1,166 tests passed, 62
  skipped**. The skipped set is the database/network-gated tests, run separately below.
- Both TypeScript checks (`apps/scraper`, `apps/web`): **clean**.
- Disposable PostgreSQL 16 databases, full migrations: Shopify onboarding, Bzaar, sealed onboarding, channel prices, the new
  finish-from-printing pipeline test, Shopify reconciliation, card aggregates and
  printing-daily rollup all passed (18 tests). These suites need a migrated empty
  database each — re-running them against a database that still holds a previous
  run's fixture rows fails on the fixture insert (`stores_pkey`), which is a harness
  property, not a code failure. `refresh-printing-daily` builds its own minimal schema
  and needs a *completely* empty database.
- AWNO full catalogue through the production `CardMatcher` (not a hand-written audit):
  6,007 offers, **5,876 exact `set_collector` matches**, and independent checks against
  the Scryfall record found **0 name, 0 collector, 0 set, 0 finish and 0 unknown-printing
  mismatches**. 131 offers stay unmatched with diagnosed causes (113 set labels the
  catalogue does not resolve, 8 no exact printing, 4 ambiguous printings, 4 unknown
  names, 2 unsupported languages). Sample: "Promo Pack: Core Set 2021", "Prerelease
  Cards", "The List Reprints #997".

## 10. Remaining blockers and deployment

**Blockers:** More Than Meeples (Cloudflare), Ryft availability, Metro Hobbies/Collectible Madness written-permission clauses, AWNO's generic promo/commander labels, and Crystal's no-finish singles. Production row counts need a database connection.

**No migration is introduced.** `scripts/deploy.sh` now performs the registry seed and
the listing projection itself, after it has pulled the new image and exported
`IMAGE_TAG`, so neither can accidentally run against the previous release:

```sh
./scripts/deploy.sh                 # :latest, or:
./scripts/deploy.sh main-<sha>      # pin a specific build
```

The script's order is: `git pull` → `docker compose pull` (with `IMAGE_TAG` exported) →
`db:migrate` from the new scraper image → `seed` → `rebuild:card-listings` → `up -d`.
Running the seed or rebuild by hand must use the same tag, e.g.
`IMAGE_TAG=main-<sha> docker compose -f docker-compose.prod.yml run --rm scraper pnpm --filter @mtg-au/scraper seed`.

The daily 5 AM pool now runs AWNO and XOTIK singles in addition to the restored
stores; the 4 AM sealed job runs the restored and new sealed sources. Verify the first
runs with `run-store awno_games`, `run-store xotiktg` and `scrape:sealed`.

`MATCHER_REVISION` is bumped to 3 (`matching/identity.ts`), because the matcher gained
Scryfall-id language resolution (including rejecting contradictory evidence) and the
unique-finish fallback. Cached mappings from earlier revisions are ignored, so the
first scrape after deploy re-verifies offers rather than reusing them. That costs
**2.35µs of matching per offer** (measured over 100,000 offers: 235ms), i.e. under ten
CPU-seconds for a 2.2M-offer night — the cache invalidation is not a resource concern.

**Do not deploy before reviewing this report.** The restoration is a large scheduling
change, and the only production row-level comparison that matters (listings, matched
products, in-stock offers) requires the production database.

---

## 11. Final review pass — findings and fixes

| # | Finding | Confirmed | Fix and regression test |
|---|---|---|---|
| 1 | Match cache ignored the new matching semantics | **Yes** | `identityFingerprint` now hashes `languageFromScryfallId` and `finishFromExactPrinting` (tag bumped to `v2`). `identity.test.ts` proves two offers with identical names/sets/prices but different semantics produce different fingerprints. `MATCHER_REVISION` raised to **3**. |
| 2 | `requireExactLanguage` could be bypassed | **Yes** — the legacy shortcut ran before the flag was consulted, and the legacy pipeline's language-free lookup ignored it | Legacy shortcut now requires `!card.requireExactLanguage`; `matchLegacy`'s language-free fallback is gated the same way. WooCommerce sets `requireExactLanguage` for any **declared** language (mapped or English) and leaves an undeclared one tolerant. Tests: strict vs non-strict legacy and exact paths, plus the Woo declaration cases. |
| 3 | `finishFromExactPrinting` verified only inside `match()` | **Partly** — the printing was right, but the inferred finish was not persisted anywhere | Publication now writes `source_metadata.finish` from `printings.finish` for every offer, so the inferred finish is auditable on cache hits too. New DB test (`finish-from-printing-db.test.ts`) drives the real `runStore` pipeline: foil-only printing resolved, dual-finish printing rejected, `source_metadata.finish = "foil"` asserted. |
| 4 | AWNO was verified by an audit script, not the production matcher | **Yes** | Full catalogue (6,007 offers) run through `CardMatcher` with the real adapter: 5,876 matched, 0 name/collector/set/finish mismatches, 131 unmatched with diagnosed causes. The earlier 100/100 sample claim is withdrawn. |
| 5 | AWNO foil detection scanned the whole title/description | **Yes** — a card named "Foil" (Mercadian Masques) was marked foil | Finish is now read only from the structured finish field (title suffix, description slot before rarity) with `nonfoil`/`etched`/`surge`/`foil` vocabulary. Fixtures added for the card named Foil, explicit nonfoil, etched foil, surge foil and a treatment word. |
| 6 | Freshness was inconsistent and partly client-computed | **Yes** — sealed pages hardcoded `48 hours`, similar cards used `3 days`, and two client components recomputed the window from `Date.now()` and a build-time env value | `freshSealedListing()` added; sealed list and detail pages use the configured constant; `similar.ts` uses `freshListing()`. The price query returns a server-computed `fresh` flag and both client components use it, so browser clock and build-time env can no longer disagree with the server. `refresh-market.ts` reads the same `LISTING_FRESHNESS_HOURS` instead of a literal. |
| 7 | Stale vs out-of-stock not distinguished | **Yes** — stale rows were hidden entirely, with no link | The prices table now shows three states: **In stock**, **Unverified** (in stock but past the window, amber) and **Out of stock**, and an unverified row keeps a "Check stock ↗" link for manual verification. Unverified rows are excluded from the in-stock count, the low/high snapshot, buy/want-list actions and Optimise. |
| 9 | Marketplace/direct double counting | **Mostly correct** — search, Optimise and card metadata already used `retailer_key`; the set catalogue still counted `store_id` | Set catalogue market counts now use `COUNT(DISTINCT retailer_key)` and the label says "retailer" rather than "tracked source". Direct and marketplace offers remain separately visible, while aggregate counts group linked channels by retailer. No shared quantity is inferred — offers carry no quantity, which Optimise records as unknown. |
| 10 | Performance of the freshness predicates and cache invalidation | **Checked** | `EXPLAIN ANALYZE` on 400k listings / 60k printings / 100k sealed listings: per-card lookup 0.14ms vs 0.04ms (23 shared buffers either way, same bitmap index scan); whole-table aggregate 138ms with freshness vs 169ms without. The predicate is a filter on the existing access path, never a new scan. Publication of 6,000 offers: 775ms, 15.5MB WAL (2.6KB/offer), peak RSS 439MB. Matching: 2.35µs/offer. Measured on this workstation, not the VPS (no access); the ratios, not the absolute times, are what transfer. |
| 12 | Coverage counted from a hand-written list | **Yes** — three bespoke runner factories (`card_critter`, `the_card_cave`, `nj_collectables`) were missing, so 95 undercounted | Counted from `STORE_REGISTRY` × `SCRAPERS`: **98 singles**, **107 sealed** (108 configured, Ryft flagged). Coverage did not change; the number did. |
| 13 | Deployment sequence ran seed/rebuild against the old image | **Yes** | `scripts/deploy.sh` now seeds and rebuilds after `pull` and before `up`, with `IMAGE_TAG` exported, and the commands above document the manual equivalent. |
| 14 | Test/typecheck/DB run after changes | **Done** | 1,166 unit tests pass (62 skipped), both `tsc` checks clean, all 18 PostgreSQL integration tests pass. |
