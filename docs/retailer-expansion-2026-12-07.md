# Retailer and marketplace expansion — 2026-12-07

Status of the Australian MTG singles source expansion. Each source below was probed
live; nothing is registered on the strength of a guess. Sources that could not be
made to work are listed with the evidence, because "we tried and it is closed" is a
result worth keeping.

## What shipped

| Change | File |
|---|---|
| Game Locker marketplace adapter | `apps/scraper/src/stores/gamelocker.ts` (new) |
| Game Locker adapter tests | `apps/scraper/src/stores/gamelocker.test.ts` (new) |
| `sellerId`/`sellerName` on the scraper contract | `packages/shared/src/types/scraper.ts` |
| Marketplace schema (migration 0024) | `apps/scraper/drizzle/0024_marketplace_sellers.sql`, `lib/schema.ts` |
| Verified seller links + tests | `stores/marketplace-sellers.config.ts`, `.test.ts` (new) |
| Seller precedence in the listing rebuild | `market/card-listings.ts` |
| Partial-crawl publication guard | `stores/base-scraper.ts`, `stores/run-all.ts` |
| Generic WooCommerce adapter (The Mana Reserve) | `stores/woocommerce.ts`, `.test.ts` (new) |
| Generic Magento adapter (NJ Collectables) | `stores/magento.ts`, `.test.ts` (new) |
| The Card Cave registered (Shopify) | `apps/scraper/src/stores/stores.config.ts` |
| `MTG-SET-NUM-FINISH-SUFFIX` SKU format | `apps/scraper/src/stores/sku-parser.ts` |
| One language map, three call sites | `apps/scraper/src/lib/language.ts` (new) |
| Web: sellers displayed, duplicates excluded | `lib/db/cards.ts`, `lib/search-v2/query.ts`, `lib/set-catalog.ts`, card page `PricesTable.tsx`, `LandingStats.tsx`, three API routes |

Registry after this change: **99 registered stores, 97 enabled, 2 deliberately
disabled**. Three new sources: `game_locker` (marketplace), `mana_reserve`
(WooCommerce), `nj_collectables` (Magento), plus `the_card_cave` (Shopify). Game
Locker remains **one scraper**; its 59 MTG sellers are retail identities on the
listing, not 59 stores.

## Per-source status

### Retailers in the brief

| Source | Finding | Status |
|---|---|---|
| Magic Hothub | Shopify | already registered |
| Decked Out Gaming | Shopify | already registered |
| Warhold | Shopify | already registered |
| Grand J Games | BigCommerce HTML | already registered |
| **The Card Cave** | Shopify, `/collections/magic-singles` = 1,210 products, product type `MTG Singles`, SKU `MTG-TMT-302-F-…` | **added** |
| Trio TCG | Shopify, but the whole MTG catalogue is ~80 singles spread over per-set collections (`magic-singles` holds 31) and contains no recent set | not viable — too little stock to be worth a nightly lane |
| Obsession Gaming | Shopify, but `/collections.json` 404 and `/products.json` 403 | blocked |
| Beskar Forge Gaming | Shopify Storefront API works (AUD, ships AU/NZ) but it is a Star Wars store; the only Magic product is an accessory | not MTG |
| NJ Collectables | Magento; REST 401 (needs a token), `Magento_Captcha` present, category listing structured | **added** via the Magento HTML adapter |
| The Mana Reserve | WooCommerce Store API: 17,448 singles, AUD, SKU `MTG-TRK-244`, variations by Condition/Finish | **added** via the WooCommerce adapter |
| The Card Garage | `thecardgarage.com.au`, `www.`, and `cardgarage.com.au` all fail DNS — the storefront is gone | not obtainable |
| EB Games AU | HTTP 403 on every path tried | blocked |

### Marketplaces in the brief

| Source | Finding | Status |
|---|---|---|
| **Game Locker** | Server-rendered HTML + sitemaps; 100,073 MTG card URLs; 64 sellers, 59 with MTG stock | **added** |
| Card Stars | HTTP 429 on every request | blocked |
| Bzaar | Reachable, no detectable platform markers or card catalogue | not viable |
| CardYard | Reachable, no detectable platform markers | not viable |
| Fetch TCG | Reachable, no detectable platform markers | not viable |
| CardPop | Reachable, no detectable platform markers | not viable |
| Midnight Merchant | Reachable, no detectable platform markers | not viable |

## Game Locker

### Why the crawl is paced, not windowed

`robots.txt` disallows `/api/`, so the marketplace REST API is off limits and this
adapter never calls it. The HTML is what remains, and it is shaped badly for a full
sweep:

- **Set pages are not a price source.** `/cards/magic-the-gathering/{set}` renders
  ~800 entries but attaches per-seller `listings` to only the first 48 — it ships one
  dehydrated `limit: 48` catalogue query. Every pagination and sort parameter is
  ignored: `?page=2`, `?offset=`, `?cursor=`, `?nextPageKey=` (with the set page's own
  published cursor), `?pageKey=`, `?sortBy=cardNumberDesc`, `?limit=96` all return a
  byte-identical 48-item payload. The payload's `totalCount: 6565` for LCI is listings
  we otherwise can't reach. Seller storefronts and `/search` render their catalogues
  client side only, so they carry no offers at all.
- **Card pages are the only complete source.** Each one dehydrates the same
  `catalogueId` twice: a detail entry (name, aggregate `prices`) and an offers entry
  carrying `locations` per seller, and that second entry is double-escaped in the RSC
  flight stream. Merging both views is required; reading only the first occurrence —
  or only the first escape level — reports every card as having no sellers. The
  adapter merges by `catalogueId` and de-duplicates offers on
  `(locationId, cardId, condition, sellPrice)`.

That means 100,073 card pages at ~580KB decoded (~60KB on the wire, gzipped). The
first cut of this adapter treated that as a multi-night job and windowed the crawl
across nights from a cursor. Two measurements replaced that:

1. **Unpaced, the store rate-limits.** Fetched 6-wide with no pacing it answers with a
   **403 challenge** after a few thousand requests. `BaseScraper` treats 403 as a
   refusal, which is right for a store that has blocked us and wrong here — the
   challenge clears in about a minute and the same URL then returns 200. So the crawl
   now gates every request through one global rate (`PageRateLimiter`) and, if
   challenged anyway, cools down and retries the page instead of discarding hours of
   work.
2. **Paced, it is an ordinary nightly job.** At a target of 8 pages/s across 5 workers
   it sustained **6.5–7.8 pages/s** with no challenges and no transient failures over
   2,000 pages, so a full pass is about **4–4.5 hours**. That is why `run-all.ts`
   keeps this store in the long lane beside the CrystalCommerce stores rather than
   taking a pool slot. The windowing and its two `scraper_cache` keys are gone.

| Setting | Meaning |
|---|---|
| `GL_CONCURRENCY` | card pages in flight, default 5 |
| `GL_RATE` | target pages/s, default 8 — lower this first if `challenged the crawl` appears |
| `GL_MAX_CARDS` | deliberate truncation for bounded test runs only — logs a warning, because it publishes a partial catalogue as though it were the whole store |

### Set names are the real correctness problem

Matching is exact (set + collector + finish + language), and Game Locker publishes
none of Scryfall's set vocabulary. Left raw, **18.7% of rows never matched** — not
because the cards were missing, but because `"Universes Beyond: Fallout"`,
`"Avatar: The Last Airbender: Eternal-Legal"`, `"Commander: Duskmourn: House of
Horror"`, `"Magic 2015 (M15)"` and `"Promo Pack: Bloomburrow"` name no Scryfall set.
`scryfallSetName()` rewrites them and maps the handful Scryfall spells differently,
each entry verified against the printing index rather than guessed.

One rule was wrong at first and is worth recording: `": Eternal-Legal"` must become
`" Eternal"`, not be stripped. Scryfall's sets are `Avatar: The Last Airbender
Eternal` (TLE) and `Avatar: The Last Airbender` (TLA); stripping the suffix pointed
every Eternal-legal listing at the non-Eternal set, which would have published real
prices against the wrong printing.

| Sample (1,400 card pages, 5,730 rows) | exact match |
|---|---|
| raw names | 81.3% |
| rewrite + aliases | **92.6%** |
| name-only / front-face guesses | **0** |

What is left is the shop's own promo groupings (`Prerelease Cards`, `FNM Promos`,
`Buy-A-Box Promos`, `30th Anniversary Promos`) which name no single set. They land in
`unmatched_cards`, which is what that table is for.

### Identity

`catalogueId` is Game Locker's own UUID, **not** a Scryfall ID. Verified: `lci` #47
is `000398f3-948a-4a15-97d8-dc8e7d8a9233` on Game Locker and `68a6ede0-…` in
Scryfall. Listings therefore match on set name + collector number + finish +
language, like any store that supplies no Scryfall ID.

### Measured against live pages

| Fixture | Result |
|---|---|
| Set page (`the-lost-caverns-of-ixalan`) | 48 items, 34 eligible, 352 seller offers |
| Card page (`lci` #47, double-sided) | 1 item, 18 seller offers, correct conditions and prices |
| `/stores` | 64 sellers, 59 stocking MTG (game id 1) |
| Bounded crawl, 240 card pages | 1,078 rows, 52 sellers, 125 sets, 13.7s — 4.49 offers/page |
| Bounded crawl, 2,000 card pages | 8,261 rows, 55 sellers, 308 sets, 310s — 6.45 pages/s |
| Paced crawl, 1,400 card pages | 5,730 rows, 308 sets, ~180s — 7.8 pages/s |
| Yield across the 240-page sample | 1 of 240 cards had no offers at all |
| Full-pass projection | ~430,000 (seller, condition, price) rows in ~4–4.5 hours |
| Collector parsing | `47/291`→`47`, `040/252`→`40`, `12a/150`→`12a`, `17 // 1`→null |

## The Card Cave

Titles carry the identifiers twice — once as prose and once as a tag:

```
MAGIC: THE GATHERING  - Donatello, Mutant Mechanic (Borderless) (Gold-Stamped Signature) (TMT-302) - Teenage Mutant Ninja Turtles Foil
```

The SKU carries them a third time, with the finish made explicit:
`MTG-TMT-302-F-QGBASUIJ2Z`. That SKU shape is `MTG-SET-COLLECTOR-FINISH-SUFFIX`,
which previously matched the Gameology pattern (`MTG-SET-COLLECTOR-RANDOMSUFFIX`)
and reported `isFoil: null`, so **every foil was being priced as a non-foil**. The
SKU parser now reads the finish token before falling back to the Gameology shape.

`pnpm --filter @mtg-au/scraper check:shopify the_card_cave` with the
production-shaped printing index:

| | before | after |
|---|---|---|
| matched | 6 / 12 | **10 / 12** |
| finish | all `nonfoil` | `foil` where the SKU says `-F-` |
| sample printing | `null` for tagged titles | correct foil printing id |

The two unmatched samples are `Amonkhet Invocations` (`mps2`) and a Secret Lair
inclusion absent from the sample index — not parser failures.

Strict matching was tried and rejected: it matches 0 of 12 here, because the titles
name sets in prose ("Teenage Mutant Ninja Turtles") that do not resolve to a set
code, which is exactly the case strict mode refuses to guess at. Legacy matching
keeps the SKU-derived set and collector, which are unambiguous.

## Per-seller pricing on marketplaces

Approved and implemented (migration 0024). This is the architecture the rest of the
marketplace work is built on.

### The model

`store_id` keeps meaning exactly what it always meant: **the scraping source**. A
marketplace is one source, so `game_locker` remains a single registered store and a
single scraper. What is new is a second dimension on the price row:

| Column | Meaning |
|---|---|
| `stores.is_marketplace` | this source is one scrape, many retail identities |
| `store_prices.seller_id` | the marketplace's own seller id; **null for a direct retailer** |
| `store_prices.seller_name` | display name as published; never a join key |
| `marketplace_sellers` | canonical seller identity + the verified link to a direct store |
| `card_listings.seller_id` / `seller_name` | carried through so the web app never joins back |
| `card_listings.retailer_key` | one identity per retailer, whichever route the offer came from |
| `card_listings.suppressed` | this marketplace row is a duplicate of a direct retailer's offer |

Everything is generic. No table, query, route or component knows the string
"game_locker"; a second marketplace is a `STORE_REGISTRY` entry plus a scraper that
sets `sellerId`/`sellerName`.

### Precedence: direct retailer wins

The rule asked for — prefer the directly scraped retailer, let the marketplace fill
gaps — is computed **once**, in `rebuildCardListings()`, into `card_listings.suppressed`:

```sql
EXISTS (
  SELECT 1 FROM store_prices direct
  JOIN marketplace_sellers ms
    ON ms.marketplace_store_id = sp.store_id AND ms.seller_id = sp.seller_id
  WHERE sp.seller_id IS NOT NULL
    AND direct.store_id = ms.linked_store_id
    AND direct.printing_id = sp.printing_id
    AND direct.price_type = sp.price_type
    AND direct.in_stock
)
```

A marketplace row is suppressed only for a printing its linked direct store **has in
stock**. So the retailer appears once where both have the card, and the marketplace
still supplies the printing where the direct scrape missed it. Readers only need
`WHERE NOT suppressed`; none of them re-derive the rule.

`retailer_key` is the count identity: `store:<id>` for a direct row,
`seller:<linked store | marketplace:seller>` otherwise. "N stores from $X" and card
metadata count retailers, not scrape sources, so a linked seller is never counted
twice and an unlinked one is never hidden.

### Verified links only, never fuzzy

`marketplace-sellers.config.ts` is the only place a marketplace seller is equated
with a direct store. Each entry passed **two independent checks** — the seller name
equals the registered store name, *and* that store's own domain carries the same
distinctive token — and the evidence string records both. Twenty links are live for
Game Locker (Good Games Adelaide/Cannington/Greensborough/Modbury/Morley/North,
Turtle TCG, Mint Collectables, Horizon Trading Cards, KC Collectibles, Turn Order
Games, Duellers Den, The CollectorSmith, Zen Collective, Chromatic Games, Cardboard
Vault, Omega Games Busselton, The Adventurers Guild, Wonderland Games).

Deliberately **not** linked: the 25 pickup-only Good Games venues against the
national `good_games` web store (different stock, different fulfilment), and any
seller whose domain does not corroborate the name. Tests enforce that every link
points at a real store, never at another marketplace, and never at `good_games`.

### Nullable seller ids and uniqueness

`store_prices_offer_key` is a unique index over
`(printing_id, store_id, price_type, COALESCE(condition,''), COALESCE(seller_id,''))`.
The `COALESCE` is the whole point: a plain unique index treats `(null, null)` as
unequal to itself, so it would permit unlimited duplicates of exactly the direct-
retailer rows we have most of. Verified against Postgres:

| Attempt | Result |
|---|---|
| two rows, same direct store + printing + condition | **rejected** |
| same printing + condition, two different sellers | accepted |
| same seller, printing, condition twice | **rejected** |
| null condition vs `NM` | accepted (distinct offers) |

The constraint immediately caught a real defect: Game Locker can list one printing
twice for the same seller, which was a silent double-count. `flushPrices()` now
collapses those to the cheapest and the insert carries `onConflictDoNothing()` for
repeats that land in a later batch.

### Atomic publication, and partial crawls

`runStore()` already wrapped the delete and every insert in one transaction, so a
failed scrape rolls back and yesterday's prices stay. That is unchanged.

What is new is `BaseScraper.crawlComplete`. A scraper that can be deliberately
bounded (Game Locker's `GL_MAX_CARDS`, Magento's `MAGENTO_MAX_PAGES`) sets it false,
and `runStore()` then:

- carries unseen rows forward **with their real `in_stock` and `scraped_at`**, instead
  of marking them out of stock; and
- skips the delisted-listing retention window, because nothing may be inferred.

A complete crawl keeps the old behaviour: disappeared offers are retained as out of
stock for `DELISTED_LISTING_RETENTION_DAYS`. Proven end-to-end against Postgres —
after a bounded run that saw 35 offers, all 4,648 existing rows were still in stock.

### What consumes `store_id`, and what changed

| Consumer | Change |
|---|---|
| `getCardMetadata` | `NOT suppressed`; store count uses `retailer_key`; cheapest store shows the seller |
| `getPrintingsWithPrices` | `NOT suppressed`; carries seller id/name and `is_marketplace` |
| Card page `PricesTable` | rows, filter options and labels use the seller; "via Game Locker" as provenance |
| Search v2 | `NOT suppressed`; tile label is the seller; `+N more` and tie-breaks use `retailer_key` |
| Set catalogues | `NOT suppressed` everywhere; finish/offer minima and `otherStores` use `retailer_key` |
| `/api/optimize` | `NOT suppressed`, so the optimiser never plans a suppressed duplicate |
| `bulk-lookup`, `store-printings` | `NOT suppressed` |
| Landing stats | still counts **sources**; a marketplace is one, so sellers cannot inflate it |
| Wishlist | unchanged: items keep `storeId` = the source, so saved lists and URLs still resolve. Grouping stays per marketplace because postage is a marketplace-level fact until sellers carry their own rate (noted below) |

### Known gaps

- **Per-seller postage.** A marketplace seller has no rate of its own, so offers at
  Game Locker are excluded from Optimise (which requires known postage). Making
  sellers first-class for cost needs `stores`-like postage per seller; not in this
  change.
- **Wish-list grouping** is by marketplace for the same reason.

## The Mana Reserve (WooCommerce)

Registered via `wooCommerce: { categoryId: 17 }`. The correct domain is
`manareserve.com.au` — `themanareserve.com.au` does not resolve.

The Store API is clean: 17,448 singles in 175 requests of 100, `AUD`, `X-WP-Total`,
and a SKU that is a printing identifier (`MTG-TRK-244` = set `trk`, collector 244).

The one wrinkle is that a product is one (card, treatment) and its *variations* are
the condition/finish offers. The listing carries every variation's attributes but a
single price, so a one-variation product is fully priced and a two-variation product
(typically Non-Foil and Foil at different prices) is not. Measured on a 300-product
sample, **88% have one variation**, so the adapter takes the API price for those and
fetches the product page only for the rest (~2,100 requests, not 17,448) to read
`data-product_variations`.

WooCommerce publishes conditions as slugs (`near-mint`, `moderately-played`), which
the shared `normaliseCondition()` does not read. They are mapped in the adapter
rather than by loosening the shared function for every caller.

Bounded live run: 3 pages → 294 offers in 9.4s, every row with a set code and
collector number, correct foil/non-foil split and treatments (`fullart`, `borderless`,
`showcase`).

## NJ Collectables (Magento)

Registered via `magento: { categoryPath: "tcg-singles/magic-singles", productListLimit: 36 }`.

Magento's `/rest/V1/products` needs a bearer token we do not have (401), and the site
runs `Magento_Captcha`, which is what the 429s on search were. The storefront's
category listing is server-rendered and unusually well structured, so the adapter
reads that instead:

```
Adventures in the Forgotten Realms - 1 - +2 Mace - Common
30th Anniversary Play Promos - 12 - Eternal Witness - Rare - Foil
```

That is set + collector + name + rarity + finish in prose, so listings match exactly
without opening a product page. Prices come from `data-price-amount`; availability
from Magento's `unavailable` tile class. Titles that do not split into those fields
(sealed product, accessories) are skipped rather than guessed at, and the parser
splits from the right so a card name containing " - " survives.

`?product_list_limit=36` is the largest the storefront honours — 72/96/120 all revert
to 24. Pagination is `?p=N`, stopped by the toolbar's own next-link.

Bounded live run: 4 pages → 144 offers, every row with set and collector, correct
finishes and prices.

## The Card Garage — not obtainable

`thecardgarage.com.au`, `www.thecardgarage.com.au` and `cardgarage.com.au` all fail
DNS resolution. The storefront is gone or has moved; there is nothing to register and
nothing to scrape. Earlier notes referred to a reachable `/shop` page, which no
longer resolves — so this is reported rather than guessed at a new domain.

## Validation performed

- `tsc --noEmit` clean on both workspaces.
- Full suite: 869 passed, 20 skipped, 1 failure —
  `mapWithConcurrency > pulls the next item as soon as a worker frees up`, the
  pre-existing Windows timer flake (passes on Linux, unrelated to this change).
- `git diff --check` clean.
- Migration 0024 applied to a real Postgres 16 instance and the unique index's
  null-handling proven by attempting each duplicate class above.
- **End-to-end against a loaded database** (155,080 real printings):
  - Game Locker, 1,200 card pages → 5,024 offers, 4,663 matched (92.8%), health `ok`
  - `store_prices`: 4,648 rows across 52 sellers and 1,011 printings
  - `marketplace_sellers`: 54 registered, 20 verified links
  - `card_listings`: 4,648 rows, `retailer_key` distinct = 52
  - A simulated direct scrape of Turn Order Games (a verified link) added 40 rows and
    **suppressed exactly those 40** marketplace copies; one card then reported 5
    retailers across 2 scrape sources, and 4,608 marketplace rows remained published
  - Partial-crawl guard: 4,648 rows in stock before a 5-page bounded run, 35 offers
    seen, **4,648 still in stock** after
- New tests: 15 in `gamelocker.test.ts`, 13 in `woocommerce.test.ts`, 10 in
  `magento.test.ts`, 7 in `marketplace-sellers.test.ts`, 3 in `language.test.ts`,
  1 in `sku-parser.test.ts`. The seller-link tests assert every link resolves to a
  real store, never to another marketplace, and never to `good_games`.


## Validation performed

- `tsc --noEmit` clean on both workspaces.
- Full suite: 843 passed, 20 skipped, 1 failure —
  `mapWithConcurrency > pulls the next item as soon as a worker frees up`. This is a
  pre-existing Windows timer flake (the slow first item finishes last on Linux); it
  is unrelated to this change and reproduces on `main` without it.
- `git diff --check` clean.
- New tests: 15 in `gamelocker.test.ts`, 3 in `language.test.ts`, 1 in
  `sku-parser.test.ts`.
