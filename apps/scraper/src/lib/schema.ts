/**
 * Database schema — defines all tables using Drizzle ORM.
 *
 *   sets            — one row per Scryfall set (set_code PK, set_type, parent_set_code)
 *   cards           — one row per unique MTG game object (oracle_id)
 *   printings       — one row per physical card version (scryfall card id)
 *   stores          — Australian retailers + eBay AU
 *   store_prices    — current prices scraped from each store (refreshed each run)
 *   price_history   — daily price snapshots (append-only)
 *   unmatched_cards — scraped listings that couldn't be matched to a printing
 *   scraper_cache   — probe-cache state for MTG Mate / CrystalCommerce discovery
 *
 * NOTE: price_history must be converted to a monthly partitioned table before
 * data starts accumulating. See memory/MEMORY.md for details.
 *
 * "Lightning Bolt" is one card. "Lightning Bolt from M11 nonfoil" is one printing.
 */

import {
  pgTable,
  text,
  boolean,
  timestamp,
  index,
  uniqueIndex,
  jsonb,
  serial,
  bigint,
  bigserial,
  integer,
  date,
  numeric,
  primaryKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
// Note: price_history is a PARTITIONED table (RANGE by recorded_at, monthly).
// Drizzle does not model the partition structure — it sees the parent table only.
// The id column was dropped as part of partitioning; natural key is
// (printing_id, store_id, price_type, recorded_at).

// ─── Sets ─────────────────────────────────────────────────────────────────────
export const australianHighlanderSnapshot = pgTable("australian_highlander_snapshot", {
  id: integer("id").primaryKey(),
  points: jsonb("points").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  sourceDate: date("source_date").notNull(),
  sourceUrl: text("source_url").notNull(),
  matched: integer("matched").notNull(),
  unmatched: jsonb("unmatched").notNull().default([]),
});

// One row per Scryfall set, populated by the Sets API during bulk import.
// parent_set_code links child releases (Commander decks, Secret Lairs, promos)
// back to their parent expansion. NULL = root set.

export const sets = pgTable("sets", {
  setCode: text("set_code").primaryKey(),                  // e.g. "ecl", "pecl"
  setName: text("set_name").notNull(),
  setType: text("set_type"),                               // nullable until first Scryfall import
  parentSetCode: text("parent_set_code"),                  // NULL = root set
  releasedAt: date("released_at").notNull(),
  cardCount: integer("card_count").notNull().default(0),
  iconSvgUri: text("icon_svg_uri"),
  // ORPHANED — the /sets listing was its only reader and updateSetValues() its only
  // writer; both are gone. Kept until the column is dropped in a later migration.
  setValueAud: numeric("set_value_aud"),
});

// ─── Cards ────────────────────────────────────────────────────────────────────
// One row per unique game object, keyed by Scryfall oracle_id.
// All printings of Lightning Bolt share one row here.

export const cards = pgTable(
  "cards",
  {
    id: text("id").primaryKey(),                           // Scryfall oracle_id
    name: text("name").notNull(),
    slug: text("slug"),                                    // URL-safe slug, e.g. "lightning-bolt"
    manaValue: numeric("mana_value"),
    manaCost: text("mana_cost"),
    typeLine: text("type_line").notNull(),
    oracleText: text("oracle_text"),
    colors: text("colors").array().notNull().default([]),
    colorIdentity: text("color_identity").array().notNull().default([]),
    legalities: jsonb("legalities").notNull().default({}),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    scrymarketPrice: numeric("scrymarket_price"),              // pre-computed nightly: median sell price of cheapest printing
    priceTrend: text("price_trend"),                           // pre-computed nightly: 'up' | 'down' | 'neutral' | null

    // ── Denormalised search columns ──────────────────────────────────────────
    // Everything below is derived data, materialised onto the card row so search
    // never has to reach printings or store_prices before its LIMIT. That is not a
    // micro-optimisation: on storage with limited random I/O, computing "from $X"
    // live costs ~800-1000 random reads per 20-result page, and store_prices is fully rewritten by every scrape so it goes
    // cold every morning. A card row the candidate scan already fetched costs zero
    // extra reads. Rebuildable from printings/store_prices at any time — see
    // refreshCardAggregates().
    cheapestPriceAud: numeric("cheapest_price_aud"),           // refreshCardPrices(): cheapest in-stock sell price, any printing
    // The printing cheapest_price_aud came from, so search can show the art that
    // actually carries the price instead of the newest one. Deliberately not an FK:
    // the Scryfall import rewrites printings nightly, and a constraint here would
    // make that import's job depend on the order these two tables are written in.
    // A dangling id renders as the primary_image_uri fallback, which is harmless.
    cheapestPrintingId: text("cheapest_printing_id"),          // refreshCardPrices(): winner of the MIN above
    inStockStoreCount: integer("in_stock_store_count").notNull().default(0), // refreshCardPrices(): distinct stores holding stock
    printingCount: integer("printing_count").notNull().default(0),           // refreshCardFacets(): also the popularity signal for search ranking
    primaryImageUri: text("primary_image_uri"),                // refreshCardFacets(): newest non-foil art
    // Prefixed tag array — "set:mh3", "rarity:mythic", "ci:u". One GIN-indexed
    // predicate serves every facet (&& for OR-within, @> for AND-across), so new
    // facets need no further migration. Card-grain, so "has a printing that is X".
    facets: text("facets").array().notNull().default([]),
  },
  (table) => [
    index("cards_name_idx").on(table.name),                // fast name lookups
    uniqueIndex("cards_slug_idx").on(table.slug),          // slug lookups for SEO routes
    // Trigram index for the leading-wildcard ILIKE in searchCards();
    // a btree can't serve '%bolt%'. Requires the pg_trgm extension (migration 0013).
    index("cards_name_trgm_idx").using("gin", sql`${table.name} gin_trgm_ops`),
    index("cards_facets_idx").using("gin", table.facets),
    // Partial: rows with no in-stock listing anywhere are the majority and are never
    // what a price filter or price sort wants, so keeping them out keeps it small.
    index("cards_cheapest_price_idx")
      .on(table.cheapestPriceAud)
      .where(sql`${table.cheapestPriceAud} IS NOT NULL`),
  ]
);

// ─── Printings ────────────────────────────────────────────────────────────────
// One row per physical version. Foil and nonfoil are separate rows.
// "Lightning Bolt from M11, nonfoil" is one printing.

export const printings = pgTable(
  "printings",
  {
    id: text("id").primaryKey(),                           // Scryfall card id (+ "_foil" for foils)
    cardId: text("card_id")
      .notNull()
      .references(() => cards.id),                        // FK → cards.id
    language: text("language").notNull().default("en"),
    setCode: text("set_code").notNull(),
    setName: text("set_name").notNull(),
    releasedAt: date("released_at").notNull().default("1993-01-01"),
    collectorNumber: text("collector_number").notNull(),
    // Scryfall's flavor_name: the name printed on a reskin (Star Trek, Godzilla, Secret
    // Lair, ...). Null for a normal printing. Presentation and search only — the card
    // keeps its oracle name for rules, matching and identity.
    flavorName: text("flavor_name"),
    rarity: text("rarity").notNull(),
    isFoil: boolean("is_foil").notNull().default(false),
    finish: text("finish").notNull().default("nonfoil"),           // "nonfoil" | "foil" | "etched"
    borderColor: text("border_color"),                             // Scryfall border_color, nullable
    frameEffects: text("frame_effects").array().notNull().default([]), // e.g. ["showcase"] | ["extendedart"]
    frame: text("frame"),                                          // Scryfall frame: "1997" | "2015" | ...
    fullArt: boolean("full_art").notNull().default(false),
    promoTypes: text("promo_types").array().notNull().default([]), // e.g. ["serialized"]
    // One label for the search treatment filter, derived at import by deriveTreatment()
    // in scryfall/transform.ts. Defaults to "normal" until the next import fills it.
    treatment: text("treatment").notNull().default("normal"),
    imageUri: text("image_uri"),
    imageUriBack: text("image_uri_back"),                    // back face for DFCs; null for normal cards
    scryfallUri: text("scryfall_uri").notNull(),
    usdPrice: text("usd_price"),                          // stored as text to avoid float rounding
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("printings_card_id_idx").on(table.cardId),      // fast "all printings of card X" lookups
    index("printings_set_code_idx").on(table.setCode),
  ]
);

// ─── Stores ───────────────────────────────────────────────────────────────────
// Australian retailers and eBay AU. Seeded manually via seed.ts.

export const stores = pgTable("stores", {
  id: text("id").primaryKey(),                             // slug: "mtg_mate", "ebay_au"
  name: text("name").notNull(),
  baseUrl: text("base_url").notNull(),
  scraperEnabled: boolean("scraper_enabled").notNull().default(false),
  logoUrl: text("logo_url"),                               // custom logo URL; null falls back to favicon service
  flatShippingAud: text("flat_shipping_aud"),              // null = unknown order rate; eBay may supply per-item postage
  // Sealed postage is separate from singles: a booster box ships differently from a card.
  sealedShippingAud: text("sealed_shipping_aud"),          // flat rate from the store's published policy
  sealedFreeShippingThresholdAud: text("sealed_free_shipping_threshold_aud"),
  // A multi-vendor marketplace: one scraping source whose listings belong to
  // many independent sellers, each named on the row by seller_id. The store row
  // is the scrape source (and the fallback postage/affiliate identity); the
  // sellers are the retail identities the site presents. See migration 0024.
  isMarketplace: boolean("is_marketplace").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ─── Store prices ─────────────────────────────────────────────────────────────
// Current prices for a printing at a store. Fully replaced on each scrape run
// (delete all rows for the store, then bulk-insert fresh data).
//
// One row per (printing, store, price_type, condition, seller). `store_id` is
// always the *scrape source*; on a marketplace it is the marketplace itself and
// `seller_id` names the retailer that actually holds the card. For a directly
// scraped retailer both are null, which is what keeps every existing row — and
// every query that filters on store_id — meaning exactly what it meant before.
//
// Uniqueness is enforced by store_prices_offer_key (migration 0024) with
// NULLS NOT DISTINCT, so the null seller/condition of a direct retailer is one
// identity rather than one identity per null. Delete-then-insert still drives
// refresh; the index is what makes a duplicate row a bug rather than a duplicate.

export const storePrices = pgTable(
  "store_prices",
  {
    id: serial("id").primaryKey(),
    printingId: text("printing_id")
      .notNull()
      .references(() => printings.id),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id),
    /** Marketplace seller that holds this offer; null for a directly scraped retailer. */
    sellerId: text("seller_id"),
    /** Seller name as the marketplace publishes it; display only, never a join key. */
    sellerName: text("seller_name"),
    priceAud: text("price_aud").notNull(),                 // stored as text to avoid float rounding
    shippingAud: text("shipping_aud"),                     // AUD shipping cost, null if unknown, "0.00" if free
    priceType: text("price_type").notNull(),               // "sell" | "buylist"
    condition: text("condition"),                          // "NM", "LP", "MP", etc.
    inStock: boolean("in_stock").notNull().default(true),
    url: text("url"),
    variantId: bigint("variant_id", { mode: "number" }),   // Shopify variant id (cart permalinks); null for other platforms
    stockQty: integer("stock_qty"),                        // units in stock where the store exposes it; null = unknown
    scrapedAt: timestamp("scraped_at").notNull().defaultNow(),
    inventoryQuantity: integer("inventory_quantity"),
    originalPrice: numeric("original_price"),
    sourceMetadata: jsonb("source_metadata"),
  },
  (table) => [
    index("store_prices_printing_store_idx").on(table.printingId, table.storeId),
    index("store_prices_store_id_idx").on(table.storeId),
    uniqueIndex("store_prices_offer_key").on(
      table.printingId,
      table.storeId,
      table.priceType,
      sql`COALESCE(${table.condition}, '')`,
      sql`COALESCE(${table.sellerId}, '')`,
    ),
  ]
);

// ─── Marketplace sellers ──────────────────────────────────────────────────────
// Canonical identity for a retailer trading inside a marketplace, and the only
// place a marketplace seller is ever equated with a directly scraped store.
//
// The mapping is curated, not inferred: `linked_store_id` is set only where the
// same physical retailer was verified to trade in both places. Fuzzy name
// matching is deliberately not used — two "Good Games" venues are different
// shops, and merging them would silently delete one retailer's prices.
//
// One row per (marketplace, seller). Sellers are upserted by the scrapers; the
// link column is left alone by them so a re-scrape cannot invent or erase a
// verification.

export const marketplaceSellers = pgTable(
  "marketplace_sellers",
  {
    /** The marketplace store row this seller trades in, e.g. "game_locker". */
    marketplaceStoreId: text("marketplace_store_id")
      .notNull()
      .references(() => stores.id),
    /** The marketplace's own seller identifier, scoped to that marketplace. */
    sellerId: text("seller_id").notNull(),
    sellerName: text("seller_name").notNull(),
    /** The directly scraped store this seller is verified to be, if any. */
    linkedStoreId: text("linked_store_id").references(() => stores.id),
    /** Why the link is believed, so a future reader can re-check rather than trust. */
    linkEvidence: text("link_evidence"),
    firstSeenAt: timestamp("first_seen_at").notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at").notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.marketplaceStoreId, table.sellerId] }),
    index("marketplace_sellers_linked_idx").on(table.linkedStoreId),
  ]
);

// ─── Card listings ────────────────────────────────────────────────────────────
// store_prices, physically ordered by card. The web app reads this, never store_prices.
//
// Why it exists: store_prices is written store by store, so one card's ~36 listings sit on
// ~36 different pages. On the ~40 IOPS disks, a broad search ("dragon": 14k listings across
// 6.8k pages) took seconds; in card order it is ~600 contiguous pages.
//
// A derived copy, rebuilt wholesale and swapped in by rebuildCardListings()
// (market/card-listings.ts) after each scrape lane, run-store.ts and the eBay import, so it is
// as fresh as the last of those. Every row of store_prices, so readers keep their own
// filters (price_type, in_stock, store). No FKs, no PK: nothing writes to it but the rebuild.

export const cardListings = pgTable(
  "card_listings",
  {
    cardId: text("card_id").notNull(),
    id: integer("id").notNull(),                           // store_prices.id
    printingId: text("printing_id").notNull(),
    storeId: text("store_id").notNull(),
    /** Marketplace seller holding the offer; null for a directly scraped retailer. */
    sellerId: text("seller_id"),
    sellerName: text("seller_name"),
    /**
     * The retail identity this row is counted as, so a marketplace seller that is
     * also scraped directly is one retailer rather than two. `store:<id>` for a
     * direct row, `seller:<linked store or marketplace:seller>` otherwise.
     */
    retailerKey: text("retailer_key"),
    /**
     * True when a directly scraped retailer already offers this printing and this
     * row is its linked marketplace seller's copy. Set by the rebuild so every
     * reader can prefer the direct offer with one `WHERE NOT suppressed`, instead
     * of each query re-deriving the precedence rule.
     */
    suppressed: boolean("suppressed").notNull().default(false),
    priceAud: text("price_aud").notNull(),
    shippingAud: text("shipping_aud"),
    priceType: text("price_type").notNull(),
    condition: text("condition"),
    inStock: boolean("in_stock").notNull(),
    url: text("url"),
    variantId: bigint("variant_id", { mode: "number" }),   // as store_prices
    stockQty: integer("stock_qty"),
    scrapedAt: timestamp("scraped_at").notNull(),
  },
  (table) => [
    index("card_listings_card_printing_idx").on(table.cardId, table.printingId),
  ]
);

// ─── Price history ────────────────────────────────────────────────────────────
// One row per printing/store/priceType per day. Append-only — never updated.
// Partitioned by recorded_at (monthly RANGE). See migration 0004.

export const priceHistory = pgTable(
  "price_history",
  {
    printingId: text("printing_id")
      .notNull()
      .references(() => printings.id),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id),
    priceAud: text("price_aud").notNull(),
    priceType: text("price_type").notNull(),               // "sell" | "buylist"
    recordedAt: date("recorded_at").notNull(),             // date only, not timestamp
  },
  (table) => [
    uniqueIndex("price_history_unique_daily_idx").on(
      table.printingId,
      table.storeId,
      table.priceType,
      table.recordedAt,
    ),
    index("price_history_recorded_at_idx").on(table.recordedAt),
    index("price_history_store_id_idx").on(table.storeId),
  ]
);

// ─── Unmatched cards ──────────────────────────────────────────────────────────
// Scraped listings that couldn't be matched to a Scryfall printing.
// Used for debugging the matcher and improving match coverage.

export const unmatchedCards = pgTable(
  "unmatched_cards",
  {
    id: serial("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id),
    rawName: text("raw_name").notNull(),
    rawSetName: text("raw_set_name"),
    rawPrice: text("raw_price"),
    sourceUrl: text("source_url"),
    // Actionable cause, not a synonym for "unmatched". Grouping by this is what
    // separates a parser bug from a genuinely ambiguous promo.
    reason: text("reason"),
    scrapedAt: timestamp("scraped_at").notNull().defaultNow(),
  },
  (table) => [
    index("unmatched_cards_store_id_idx").on(table.storeId),
    index("unmatched_cards_store_reason_idx").on(table.storeId, table.reason),
  ]
);

/** Retained previous unmatched observations for the targeted retailer repairs. */
export const unmatchedCardArchive = pgTable("unmatched_card_archive", {
  id: serial("id").primaryKey(),
  storeId: text("store_id").notNull().references(() => stores.id),
  rawName: text("raw_name").notNull(),
  rawSetName: text("raw_set_name"),
  rawPrice: text("raw_price"),
  sourceUrl: text("source_url"),
  reason: text("reason"),
  scrapedAt: timestamp("scraped_at").notNull(),
  archivedAt: timestamp("archived_at").notNull().defaultNow(),
}, (table) => [index("unmatched_card_archive_store_idx").on(table.storeId, table.scrapedAt)]);

// ─── eBay Search Log ──────────────────────────────────────────────────────────
// Tracks when each unique card name was last searched on eBay and how many raw
// results came back. Drives the tiered scheduler — hot cards searched daily,
// active cards every 3 days, long-tail cards weekly. Zero-result cards are
// backed off automatically to avoid wasting quota.

export const ebaySearchLog = pgTable("ebay_search_log", {
  cardName: text("card_name").primaryKey(),
  lastSearchedAt: date("last_searched_at").notNull(),
  lastResultCount: integer("last_result_count").notNull().default(0),
});

// ─── Card Searches ────────────────────────────────────────────────────────────
// Append-only log of user card searches. One row per search event.
// Powers the "top searched cards" store dashboard and demand analytics.

export const cardSearches = pgTable(
  "card_searches",
  {
    id: serial("id").primaryKey(),
    cardId: text("card_id").references(() => cards.id), // null if query matched no card
    query: text("query").notNull(),                     // raw user query string
    searchedAt: timestamp("searched_at").notNull().defaultNow(),
  },
  (table) => [
    index("card_searches_card_id_idx").on(table.cardId),
    index("card_searches_searched_at_idx").on(table.searchedAt),
  ]
);

// ─── Market Movers ────────────────────────────────────────────────────────────
// Pre-computed top 3 price gainers and losers for 7 / 14 / 30 day windows.
//
// ORPHANED — this fed MarketPulse on the /sets listing. That page and
// computeMarketMovers(), its only writer, are both gone, so the table is frozen at
// whatever it last held. Kept until it is dropped in a later migration.

export const marketMovers = pgTable(
  "market_movers",
  {
    id: serial("id").primaryKey(),
    windowDays: integer("window_days").notNull(),       // 7 | 14 | 30
    direction: text("direction").notNull(),              // 'up' | 'down'
    rank: integer("rank").notNull(),                     // 1 | 2 | 3
    cardId: text("card_id").notNull().references(() => cards.id),
    setCode: text("set_code").notNull(),
    setName: text("set_name").notNull(),
    name: text("name").notNull(),
    slug: text("slug"),
    imageUri: text("image_uri"),
    startPrice: numeric("start_price").notNull(),
    currentPrice: numeric("current_price").notNull(),
    pctChange: numeric("pct_change").notNull(),
    computedAt: timestamp("computed_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("market_movers_unique_idx").on(table.windowDays, table.direction, table.rank),
  ]
);

// ─── Set card daily ───────────────────────────────────────────────────────────
// Pre-aggregated daily price per (set, card) — the cheapest non-foil sell price
// seen that day across every printing of the card in that set.
//
// Why this exists: the set pages used to aggregate price_history live on every
// request. price_history is ~18GB across seven monthly partitions and carries no
// set_code, so filtering to one set meant scanning the lot — minutes per request
// on spinning disks, and requests arrived faster than they drained. This table is
// the same aggregate keyed by set_code, so a set page reads only its own rows.
//
// Basic lands and foils are excluded at build time to match the set-page queries.
// Append-only in practice: filled one recorded_at at a time by the nightly market
// stats task, which also backfills any dates it finds missing.

export const setCardDaily = pgTable(
  "set_card_daily",
  {
    setCode: text("set_code").notNull(),
    cardId: text("card_id").notNull().references(() => cards.id),
    recordedAt: date("recorded_at").notNull(),
    minPrice: numeric("min_price").notNull(),
  },
  (table) => [
    // Leading set_code + recorded_at serves the set-page lookups directly.
    uniqueIndex("set_card_daily_unique_idx").on(
      table.setCode,
      table.recordedAt,
      table.cardId,
    ),
    // The card price chart looks up by card, which the index above can't serve —
    // its leading column is set_code. Without this the chart falls back to reading
    // price_history directly, which cost 126,262 physical reads / 109s for a
    // 100-printing card on the production disks.
    index("set_card_daily_card_id_idx").on(table.cardId, table.recordedAt),
  ]
);

// Exact-printing chart data. The scraper aggregates daily sell prices once;
// the web app reads this bounded table and never scans raw price_history.
export const printingPriceDaily = pgTable("printing_price_daily", {
  printingId: text("printing_id").notNull().references(() => printings.id),
  recordedAt: date("recorded_at").notNull(),
  minPrice: numeric("min_price").notNull(),
}, (table) => [
  uniqueIndex("printing_price_daily_unique_idx").on(table.printingId, table.recordedAt),
  index("printing_price_daily_date_idx").on(table.recordedAt),
]);

// Probe-cache state for scrapers that discover a large candidate key set and must
// HTTP-probe each one (MTG Mate set codes, CrystalCommerce category slugs). One row
// per cache key; valid_keys holds the hits from the last full scan.
//
// This lived in JSON files under apps/scraper/data until the scraper's local disk
// became a liability: it was the only state keeping the container from being fully
// ephemeral, and losing it forces a full CrystalCommerce category sweep — 1.5-4h.
// The DB is already a hard dependency of every scrape, so it is the cheaper home.

export const scraperCache = pgTable("scraper_cache", {
  key: text("key").primaryKey(),
  lastFullScanAt: timestamp("last_full_scan_at").notNull(),
  validKeys: jsonb("valid_keys").$type<string[]>().notNull(),
});

// ─── Incremental refresh state ────────────────────────────────────────────────
// Per-target crawl state for sources that can be refreshed incrementally.
//
// Game Locker is the reason this exists: its ~100k card pages are the only
// complete source of marketplace offers, and refetching all of them nightly takes
// 4-10 hours. A page that has not changed is not evidence that nothing changed,
// so `next_due_at` is bounded: every page is re-verified within the source's
// maximum verification age regardless of how stable it looks.
//
// Rows are written inside the same transaction that commits the scrape's offers,
// so a crash can never advance the cursor past observations that were rolled
// back. `page_key` is the canonical URL (query string stripped) so tracking
// parameters cannot create duplicate targets.

export const sourcePageState = pgTable(
  "source_page_state",
  {
    storeId: text("store_id").notNull().references(() => stores.id),
    pageKey: text("page_key").notNull(),
    pageUrl: text("page_url").notNull(),
    // new | active | volatile | stable | empty | failed — scheduling class, not correctness.
    classification: text("classification").notNull().default("new"),
    firstSeenAt: timestamp("first_seen_at").notNull().defaultNow(),
    lastAttemptedAt: timestamp("last_attempted_at"),
    lastVerifiedAt: timestamp("last_verified_at"),
    lastChangedAt: timestamp("last_changed_at"),
    offerCount: integer("offer_count").notNull().default(0),
    consecutiveUnchanged: integer("consecutive_unchanged").notNull().default(0),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    nextDueAt: timestamp("next_due_at").notNull().defaultNow(),
    contentFingerprint: text("content_fingerprint"),
    // Separate price and stock digests, so a page that only reprices is measured
    // as volatile without being confused with a page whose stock keeps moving.
    priceFingerprint: text("price_fingerprint"),
    stockFingerprint: text("stock_fingerprint"),
    // Measured history. Rates come from these counters over `verifications`, not
    // from a guess about how the shop usually behaves.
    verifications: integer("verifications").notNull().default(0),
    priceChanges: integer("price_changes").notNull().default(0),
    stockChanges: integer("stock_changes").notNull().default(0),
    restocks: integer("restocks").notNull().default(0),
    lastStockChangeAt: timestamp("last_stock_change_at"),
    // 1+ when recent demand (card searches) names this page's card. Shortens the
    // interval only; a page is never considered stable because it has no demand.
    priority: integer("priority").notNull().default(0),
    // Absent from the current sitemap. Absence is only a hint to re-verify the
    // page, never evidence its offers disappeared. Cleared when it reappears.
    sitemapAbsent: boolean("sitemap_absent").notNull().default(false),
    sitemapLastmod: timestamp("sitemap_lastmod"),
    lastError: text("last_error"),
  },
  (t) => [
    primaryKey({ columns: [t.storeId, t.pageKey] }),
    index("source_page_state_due_idx").on(t.storeId, t.nextDueAt),
  ],
);

// Persistent reuse of a verified source-product → Scryfall printing mapping.
//
// Re-running the matcher for 2.2M unchanged offers every night is pure CPU:
// the identification fields (name, set, number, finish, language) did not move.
// Only mappings the matcher resolved unambiguously are reusable; a name-only or
// fuzzy result is deliberately never cached as verified.
//
// `identity_fingerprint` covers every field that affects matching, so a title or
// finish change invalidates the entry even when the product id is unchanged.
// `matcher_revision` is bumped whenever matching logic changes; entries from an
// older revision are ignored. There is no FK to printings on purpose — a Scryfall
// re-import must not block publication, and stale printing ids are filtered out
// when the cache is loaded.

export const sourceMatchCache = pgTable(
  "source_match_cache",
  {
    storeId: text("store_id").notNull().references(() => stores.id),
    sourceKey: text("source_key").notNull(),
    identityFingerprint: text("identity_fingerprint").notNull(),
    printingId: text("printing_id"),
    matchType: text("match_type").notNull(),
    confidence: numeric("confidence").notNull(),
    unmatchedReason: text("unmatched_reason"),
    matcherRevision: integer("matcher_revision").notNull(),
    // Adapter/parser revision for this source. A title-parser change can alter the
    // result without changing any field the fingerprint covers, so it is stored
    // and compared explicitly (see SOURCE_PARSER_REVISIONS).
    parserRevision: integer("parser_revision").notNull().default(1),
    firstSeenAt: timestamp("first_seen_at").notNull().defaultNow(),
    lastVerifiedAt: timestamp("last_verified_at").notNull().defaultNow(),
    expiresAt: timestamp("expires_at"),
  },
  (t) => [
    primaryKey({ columns: [t.storeId, t.sourceKey] }),
    index("source_match_cache_expiry_idx").on(t.expiresAt),
    index("source_match_cache_verified_idx").on(t.storeId, t.lastVerifiedAt),
  ],
);

// Durable per-source refresh schedule. The daily store cron used to run every
// source every night, so a Game Locker crawl still running at 5 AM made the whole
// next run a no-op — fast retailers went two days without a refresh because one
// slow one had not finished. `next_due_at` lets each source be considered on its
// own cadence, and the per-source advisory lock (lib/db.ts) means two invocations
// can run different sources concurrently without racing the same rows.

// ─── Durable scrape staging ──────────────────────────────────────────────────
// Network retrieval and publication are deliberately separate.
//
// The crawl used to run inside one publication transaction, so a four-hour Game
// Locker crawl held a transaction (and its locks and WAL) open for four hours and
// any failure discarded every page it had fetched. Offers are now staged in
// bounded, committed batches as they are matched; `store_prices` is only touched
// by a short reconciliation transaction that reads a whole run's stage.
//
// Consequences that are load-bearing:
//   * Staged rows are invisible to the web app. A partial crawl cannot look like
//     published inventory.
//   * A page is only marked verified (source_page_state) in the same short
//     transaction that stages its offers, so a retrieval checkpoint never runs
//     ahead of the data it describes.
//   * Publication is idempotent: the stage is cleared in the same transaction that
//     publishes it, and `offer_events` has a (run_id, offer_key, event_type) key.
//   * A run left unpublished by a crash is recovered on the next invocation, in
//     start order, before new work begins.

export const scrapeStageOffers = pgTable(
  "scrape_stage_offers",
  {
    runId: text("run_id").notNull(),
    storeId: text("store_id").notNull().references(() => stores.id),
    printingId: text("printing_id").notNull(),
    sellerId: text("seller_id"),
    sellerName: text("seller_name"),
    priceAud: text("price_aud").notNull(),
    shippingAud: text("shipping_aud"),
    priceType: text("price_type").notNull(),
    condition: text("condition"),
    inStock: boolean("in_stock").notNull(),
    url: text("url"),
    inventoryQuantity: integer("inventory_quantity"),
    variantId: bigint("variant_id", { mode: "number" }),
    stockQty: integer("stock_qty"),
    originalPrice: numeric("original_price"),
    sourceMetadata: jsonb("source_metadata"),
    // The source's own offer identity (variant id / product id / URL). Part of the
    // stage key so two variants of one product stay two offers.
    offerIdentity: text("offer_identity").notNull(),
    stagedAt: timestamp("staged_at").notNull().defaultNow(),
  },
  (t) => [
    // The unique key is also the run prefix for publication, so no separate
    // (run_id) index is needed — a second one would double the index maintenance
    // on every staged row for no query benefit.
    uniqueIndex("scrape_stage_offers_key").on(
      t.runId, t.printingId, t.priceType,
      sql`COALESCE(${t.condition}, '')`, sql`COALESCE(${t.sellerId}, '')`, t.offerIdentity,
    ),
  ],
);

export const scrapeStagePages = pgTable(
  "scrape_stage_pages",
  {
    runId: text("run_id").notNull(),
    storeId: text("store_id").notNull().references(() => stores.id),
    pageKey: text("page_key").notNull(),
    pageUrl: text("page_url").notNull(),
    verified: boolean("verified").notNull(),
    retired: boolean("retired").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.runId, t.pageKey] })],
);

export const sourceSchedule = pgTable("source_schedule", {
  storeId: text("store_id").primaryKey().references(() => stores.id),
  intervalMinutes: integer("interval_minutes").notNull().default(1440),
  nextDueAt: timestamp("next_due_at").notNull().defaultNow(),
  lastStartedAt: timestamp("last_started_at"),
  lastCompletedAt: timestamp("last_completed_at"),
  lastStatus: text("last_status"),
  cooldownUntil: timestamp("cooldown_until"),
  consecutiveRateLimits: integer("consecutive_rate_limits").notNull().default(0),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Prospective market infrastructure. No legacy history is inferred into these tables.
export const scrapeRuns = pgTable("scrape_runs", {
  id: text("id").primaryKey(), storeId: text("store_id").notNull().references(() => stores.id),
  startedAt: timestamp("started_at").notNull().defaultNow(), completedAt: timestamp("completed_at"),
  status: text("status").notNull().default("running"), crawlComplete: boolean("crawl_complete").notNull().default(false),
  total: integer("total").notNull().default(0), matched: integer("matched").notNull().default(0), unmatched: integer("unmatched").notNull().default(0),
  matchingRate: numeric("matching_rate"), durationMs: bigint("duration_ms", { mode: "number" }),
  sourceDiagnostics: jsonb("source_diagnostics"),
  published: boolean("published").notNull().default(false), reliable: boolean("reliable").notNull().default(false),
  // Health/shrink sanity for the pages this run actually verified, independent of
  // whether the whole crawl reached every due page. Lets a verified page retire its
  // own missing offers on a partial incremental run.
  pagesReliable: boolean("pages_reliable").notNull().default(false),
  // "full" reconciles the whole catalogue; "incremental" re-verifies the targets
  // whose refresh is due. Reported separately so an incremental run is never
  // presented as having checked the entire catalogue.
  mode: text("mode").notNull().default("full"),
  httpRequests: integer("http_requests"), httpRequestsSkipped: integer("http_requests_skipped"),
  targetsDiscovered: integer("targets_discovered"), targetsVerified: integer("targets_verified"),
  targetsSkipped: integer("targets_skipped"), targetsOverdue: integer("targets_overdue"),
  matchCacheHits: integer("match_cache_hits"), matchCacheMisses: integer("match_cache_misses"),
  offersInserted: integer("offers_inserted"), offersUpdated: integer("offers_updated"),
  offersUnchanged: integer("offers_unchanged"), offersRemoved: integer("offers_removed"),
  unmatchedReasons: jsonb("unmatched_reasons").$type<Record<string, number>>(),
  // Latest verification time covered by this run's reconciled scope. NULL when the
  // run verified nothing (failed or empty), never a fabricated "now".
  verifiedUntil: timestamp("verified_until"),
  // Retrieval and publication are separate checkpoints. `status` is 'staging' while
  // the crawl is running, 'staged' once retrieval finished and its offers are
  // durable, then 'success'/'partial' once they are published. A run left in the
  // first two states by a crash is published (and only then cleared) on the next
  // invocation, so fetched work is not thrown away.
  stageComplete: boolean("stage_complete").notNull().default(true),
  stageCompletedAt: timestamp("stage_completed_at"),
  stagedOffers: integer("staged_offers"),
  /**
   * The source positively verified that its catalogue is empty (no products at all),
   * as opposed to retrieving nothing. Only the former may delist the store's stock;
   * treating "fetched nothing" as "stocked nothing" would wipe a catalogue on any
   * outage, so the two are separate states.
   */
  verifiedEmpty: boolean("verified_empty").notNull().default(false),
  budgetExhausted: boolean("budget_exhausted").notNull().default(false),
  cacheLoadMs: integer("cache_load_ms"),
  cachePersistMs: integer("cache_persist_ms"),
}, (t) => [index("scrape_runs_source_date_idx").on(t.storeId, t.startedAt.desc())]);
export const offerState = pgTable("offer_state", {
  offerKey: text("offer_key").primaryKey(), storeId: text("store_id").notNull(), printingId: text("printing_id").notNull(),
  sellerId: text("seller_id"), condition: text("condition"), priceType: text("price_type").notNull(),
  price: numeric("price").notNull(), inStock: boolean("in_stock").notNull(), availability: text("availability").notNull(),
  inventoryQuantity: integer("inventory_quantity"), shipping: numeric("shipping"), originalPrice: numeric("original_price"),
  url: text("url"), sourceMetadata: jsonb("source_metadata"), firstSeenAt: timestamp("first_seen_at").notNull(),
  lastSeenAt: timestamp("last_seen_at").notNull(), priceChangedAt: timestamp("price_changed_at"),
  availabilityChangedAt: timestamp("availability_changed_at"), runId: text("run_id").notNull(), retailerKey: text("retailer_key").notNull(),
}, (t) => [index("offer_state_source_idx").on(t.storeId), index("offer_state_printing_idx").on(t.printingId)]);
export const offerEvents = pgTable("offer_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(), runId: text("run_id").notNull(), offerKey: text("offer_key").notNull(),
  storeId: text("store_id").notNull(), printingId: text("printing_id").notNull(), sellerId: text("seller_id"),
  retailerKey: text("retailer_key").notNull(), condition: text("condition"), priceType: text("price_type").notNull(), eventType: text("event_type").notNull(),
  oldValue: jsonb("old_value"), newValue: jsonb("new_value"), observedAt: timestamp("observed_at").notNull().default(sql`statement_timestamp()`),
}, (t) => [uniqueIndex("offer_events_run_id_offer_key_event_type_key").on(t.runId, t.offerKey, t.eventType),
  index("offer_events_date_idx").on(t.observedAt), index("offer_events_printing_date_idx").on(t.printingId, t.observedAt)]);
export const marketDaily = pgTable("market_daily", {
  printingId: text("printing_id").notNull(), condition: text("condition").notNull(), priceType: text("price_type").notNull(),
  recordedAt: date("recorded_at").notNull(), minPrice: numeric("min_price"), medianPrice: numeric("median_price"), maxPrice: numeric("max_price"),
  retailers: integer("retailers").notNull(), cohort: text("cohort").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.recordedAt, t.printingId, t.condition, t.priceType] }),
  index("market_daily_printing_idx").on(t.printingId, t.condition, t.priceType, t.recordedAt)]);
export const marketCurrent = pgTable("market_current", {
  printingId: text("printing_id").notNull(), condition: text("condition").notNull(), priceType: text("price_type").notNull(),
  minPrice: numeric("min_price"), medianPrice: numeric("median_price"), maxPrice: numeric("max_price"), retailers: integer("retailers").notNull(),
  originalPrice: numeric("original_price"), shipping: numeric("shipping"), metrics: jsonb("metrics").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.printingId, t.condition, t.priceType] }), index("market_current_min_idx").on(t.minPrice)]);
export const cardMechanics = pgTable("card_mechanics", {
  cardId: text("card_id").primaryKey().references(() => cards.id), version: integer("version").notNull(),
  sourceText: text("source_text").notNull(), tags: text("tags").array().notNull(), abilities: jsonb("abilities").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [index("card_mechanics_tags_idx").using("gin", t.tags)]);

export const marketReports = pgTable("market_reports", {
  kind: text("kind").notNull(), key: text("key").notNull(), payload: jsonb("payload").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.kind, t.key] })]);

export const marketIndexBasket = pgTable("market_index_basket", {
  printingId: text("printing_id").primaryKey(), basePrice: numeric("base_price").notNull(), cohort: text("cohort").notNull(),
  baseDate: date("base_date").notNull(), segments: text("segments").array().notNull(), retailerKeys: text("retailer_keys").array().notNull(),
});
export const marketIndexDaily = pgTable("market_index_daily", {
  segment: text("segment").notNull(), recordedAt: date("recorded_at").notNull(), value: numeric("value").notNull(), members: integer("members").notNull(),
}, (t) => [primaryKey({ columns: [t.segment, t.recordedAt] })]);

export const discoveryPrices = pgTable("discovery_prices", {
  cardId: text("card_id").primaryKey(), minPrice: numeric("min_price"), retailers: integer("retailers").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Sealed catalogue and observations are independent of singles prices.
export const sealedProducts = pgTable("sealed_products", {
  id: text("id").primaryKey(), game: text("game").notNull(), source: text("source").notNull(),
  name: text("name").notNull(), setCode: text("set_code"), setName: text("set_name"),
  category: text("category"), subtype: text("subtype"), releaseDate: date("release_date"),
  cardCount: integer("card_count"), productSize: integer("product_size"), boosterCount: integer("booster_count"),
  identifiers: jsonb("identifiers").notNull(), contents: jsonb("contents"), sourceData: jsonb("source_data").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [index("sealed_products_set_idx").on(t.setCode), index("sealed_products_category_idx").on(t.category, t.subtype)]);

export const sealedListings = pgTable("sealed_listings", {
  storeId: text("store_id").notNull().references(() => stores.id), sourceKey: text("source_key").notNull(),
  productId: text("product_id").references(() => sealedProducts.id), sellerId: text("seller_id"), sellerName: text("seller_name"),
  title: text("title").notNull(), variantTitle: text("variant_title"), url: text("url"), imageUrl: text("image_url"),
  priceAud: numeric("price_aud"), originalPriceAud: numeric("original_price_aud"), inStock: boolean("in_stock"),
  inventoryQuantity: integer("inventory_quantity"), preorder: boolean("preorder"), shippingAud: numeric("shipping_aud"),
  sourceData: jsonb("source_data").notNull(), observedAt: timestamp("observed_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.storeId, t.sourceKey] }), index("sealed_listing_product_idx").on(t.productId, t.inStock, t.priceAud), index("sealed_listing_store_idx").on(t.storeId)]);

/**
 * Stored landing-page totals from the last completed scan (single row, id = 1).
 * Written by refreshInventorySnapshot() after a scrape pass finishes, never while
 * a source is mid-crawl, and read by the web app instead of live aggregate queries.
 * The numbers hold until the next completed scan replaces them: they do not decay
 * as listings age past the freshness window, and they can rise or fall only when
 * a completed scan sees more or less stock or a source is added or removed.
 */
export const inventorySnapshot = pgTable("inventory_snapshot", {
  id: integer("id").primaryKey().default(1),
  offerCount: integer("offer_count").notNull().default(0),
  retailerCount: integer("retailer_count").notNull().default(0),
  sealedOfferCount: integer("sealed_offer_count").notNull().default(0),
  sealedRetailerCount: integer("sealed_retailer_count").notNull().default(0),
  currentOfferCount: integer("current_offer_count").notNull().default(0),
  currentRetailerCount: integer("current_retailer_count").notNull().default(0),
  uniqueCardCount: integer("unique_card_count").notNull().default(0),
  computedAt: timestamp("computed_at").notNull().defaultNow(),
});
