import { sql } from "../db/client.js";
import { freshListing } from "../db/freshness.js";
import locations from "../retailer-locations.json";
import { marketplaceSellers } from "../retailer-location.js";
import { logger } from "../utils.js";
import { MAX_SEARCH_OFFSET, SEARCH_MIN_QUERY_LENGTH, SEARCH_FUZZY_MIN_SIMILARITY } from "../config.js";
import { DEFAULT_TREATMENT, FACET_KEYS, priceFilterApplies, type FacetKey, type SearchState, type SearchView } from "./params.js";
import { LEGALITY_FORMATS, HIGHLANDER_FORMAT_ID } from "../legality.js";
import { SEARCH_V2_PAGE_SIZE, type FacetCount, type Facets, type SearchTile, type SearchV2Result, type UnlistedCard } from "./types.js";

/**
 * v2 search — listing-grained, with filters, facets and three view modes.
 *
 * Unlike searchCards(), this reads listings live, from card_listings: store_prices
 * in card order (market/card-listings.ts), so one card's listings are a few
 * contiguous pages rather than one seek each on the ~40 IOPS disks. What keeps it
 * bounded is the name query: it is mandatory, and it is resolved against the trigram
 * index on cards.name and capped *before* any join, so the listings read are only
 * those of at most SEARCH_V2_CARD_CAP cards, reached through
 * card_listings_card_printing_idx. Filter-only browsing (no q) would scan the whole
 * table and is deliberately not supported until it has been measured.
 *
 * One statement returns tiles and facets together so that listing set is read once:
 * `listings` is MATERIALIZED and every later CTE — the filtered tiles and each facet
 * group — reads it from memory.
 */

/**
 * Most cards whose listings we consider. Lower than SEARCH_CANDIDATE_CAP because
 * each card here fans out to all its printings' listings, not one row. Ranked like
 * searchCards() so the cap keeps the best name matches.
 */
export const SEARCH_V2_CARD_CAP = 500;

/** A v2 search slower than this logs at warn. */
const SLOW_SEARCH_MS = 2000;

/**
 * listings column each facet filters and groups on, the column that labels it, and a
 * value never offered as an option (the default treatment — see DEFAULT_TREATMENT).
 */
const FACET_COLUMNS: Record<FacetKey, { value: string; label: string; omit?: string }> = {
  store: { value: "store_id", label: "store_name" },
  location: { value: "store_location", label: "store_location" },
  set: { value: "set_code", label: "set_name" },
  condition: { value: "condition_key", label: "condition_key" },
  finish: { value: "finish", label: "finish" },
  language: { value: "language_group", label: "language_group" },
  treatment: { value: "treatment", label: "treatment", omit: DEFAULT_TREATMENT },
};

/** What one tile is, per view. */
const GROUP_KEY: Record<SearchView, string> = {
  card: "card_id",
  printing: "printing_id",
  listings: "listing_id",
};

function emptyFacets(): Facets {
  return Object.fromEntries(FACET_KEYS.map((k) => [k, []])) as unknown as Facets;
}

/**
 * Escape LIKE metacharacters so a query is matched literally. Unescaped, `_` matches
 * any character and `%%%` matches every card — the cap bounds it, but it still costs
 * the full 500-card read for a nonsense query.
 */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => "\\" + c);
}

/**
 * The price range, whatever the view. Every facet count respects it — it isn't a
 * facet, so there is no "all filters except its own" for it.
 */
function priceRange({ price: { min, max } }: SearchState) {
  return sql`${min === null ? sql`TRUE` : sql`price >= ${min}`} AND ${max === null ? sql`TRUE` : sql`price <= ${max}`}`;
}

type FacetException = FacetKey | "legality";

/**
 * Legality values are `${format}:${status}`. Missing Scryfall legality maps to
 * `not_legal`; Australian Highlander derives its status from Vintage legality
 * plus the 7PH points snapshot (`companion` for companion-only point entries).
 */
function formatStatusSql(format: string) {
  return sql`(CASE WHEN legalities->>${format} IN ('legal','banned','restricted','not_legal')
    THEN legalities->>${format} ELSE 'not_legal' END)`;
}

function highlanderStatusSql() {
  return sql`(CASE
    WHEN COALESCE(legalities->>'vintage','not_legal') = 'banned' THEN 'banned'
    WHEN COALESCE(legalities->>'vintage','not_legal') NOT IN ('legal','restricted') THEN 'not_legal'
    WHEN highlander_points IS NOT NULL AND highlander_points->>'companionOnly' = 'true' THEN 'companion'
    ELSE COALESCE(highlander_points->>'points','0')
  END)`;
}

function legalityPredicate(state: SearchState) {
  const byFormat = new Map<string, string[]>();
  for (const value of state.legality) {
    const colon = value.indexOf(":");
    if (colon <= 0) continue;
    const format = value.slice(0, colon);
    const status = value.slice(colon + 1);
    const statuses = byFormat.get(format);
    if (statuses) statuses.push(status);
    else byFormat.set(format, [status]);
  }
  return [...byFormat].reduce(
    (acc, [format, statuses]) => sql`${acc} AND ${format === HIGHLANDER_FORMAT_ID
      ? highlanderStatusSql()
      : formatStatusSql(format)} = ANY(${statuses})`,
    sql`TRUE`,
  );
}

/** AND of every facet filter, optionally leaving one facet's own filter out. Price is separate. */
function facetPredicate(state: SearchState, except?: FacetException) {
  let predicate = state.stock === "all" ? sql`TRUE` : sql`in_stock = ${state.stock !== "out"}`;
  for (const k of FACET_KEYS) {
    if (k === except || state.filters[k].length === 0) continue;
    predicate = sql`${predicate} AND ${sql(FACET_COLUMNS[k].value)} = ANY(${state.filters[k]})`;
  }
  if (except !== "legality") predicate = sql`${predicate} AND ${legalityPredicate(state)}`;
  return predicate;
}

/** Every active filter, price included — what a tile has to pass. */
function filterPredicate(state: SearchState, except?: FacetException) {
  return sql`${facetPredicate(state, except)} AND ${priceFilterApplies(state) ? priceRange(state) : sql`TRUE`}`;
}

/**
 * Tile order. Every variant ends on the group key so ties can't reorder between
 * page requests; before that, price → store → condition as the spec'd tiebreaks.
 */
function orderBy(state: SearchState) {
  const tail = sql`retailer_key, condition_rank, group_key`;
  switch (state.sort) {
    // Name-match rank first, so an exact card name always leads its own search
    // instead of being buried behind cheaper substring matches.
    case "relevance":  return sql`card_rank, price, ${tail}`;
    case "price_desc": return sql`price DESC, ${tail}`;
    case "name":       return sql`name, price, ${tail}`;
    case "set":        return sql`released_at DESC, set_code, collector_number, price, ${tail}`;
    default:           return sql`price, ${tail}`;
  }
}

async function runSearch(state: SearchState, allowStale: boolean): Promise<{ result: SearchV2Result; candCount: number }> {
  const empty: SearchV2Result = {
    tiles: [], counts: { card: 0, printing: 0, listings: 0 }, legality: [],
    capped: false, fuzzy: false, stale: false, topCardId: null, facets: emptyFacets(),
    unlisted: [], unlistedCount: 0,
  };
  if (state.q.length < SEARCH_MIN_QUERY_LENGTH) return { result: empty, candCount: 0 };

  const offset = Math.min((state.page - 1) * SEARCH_V2_PAGE_SIZE, MAX_SEARCH_OFFSET);
  const groupKey = sql(GROUP_KEY[state.view]);
  const q = state.q;

  // Same ranking as searchCards(), so the cap keeps the best name matches. A reskinned
  // printing's own name matching the query outranks a weak oracle-name match, so
  // "empress sato" finds Empress Galina's Stardates printing.
  const nameRank = sql`
    CASE
      WHEN lower(c.name) = lower(${q})                          THEN 0
      WHEN EXISTS (SELECT 1 FROM printings fp
                    WHERE fp.card_id = c.id AND lower(fp.flavor_name) = lower(${q})) THEN 1
      WHEN lower(c.name) LIKE lower(${escapeLike(q)}) || '%'    THEN 2
      WHEN strpos(' ' || lower(c.name), ' ' || lower(${q})) > 0 THEN 3
      ELSE 4
    END,
    greatest(word_similarity(${q}, c.name),
      COALESCE((SELECT max(word_similarity(${q}, fp.flavor_name)) FROM printings fp
                 WHERE fp.card_id = c.id AND fp.flavor_name IS NOT NULL), 0)) DESC,
    length(c.name), c.name, c.id`;

  // count(*) in listings view: each listing is its own tile, so DISTINCT is wasted work.
  const tileCount = state.view === "listings" ? sql`count(*)` : sql`count(DISTINCT ${groupKey})`;

  const stateConditions = ["ACT", "NSW", "NT", "QLD", "SA", "TAS", "VIC", "WA"].map((state) => {
    const ids = locations.filter((location) => location.state === state).map((location) => location.id);
    const sellers = Object.entries(marketplaceSellers).filter(([, id]) => ids.includes(id)).map(([id]) => id);
    return sql`WHEN (sp.store_id <> 'game_locker' AND sp.store_id <> 'ebay_au' AND sp.store_id = ANY(${ids}))
      OR (sp.store_id = 'game_locker' AND sp.seller_id::text = ANY(${sellers})) THEN ${state}`;
  });
  const stateCase = stateConditions.reduce((acc, item) => sql`${acc} ${item}`, sql``);

  const facetQueries = FACET_KEYS.map((k) => sql`
    SELECT ${k}::text AS facet, ${sql(FACET_COLUMNS[k].value)}::text AS value,
           max(${sql(FACET_COLUMNS[k].label)})::text AS label, ${tileCount}::int AS count
    FROM listings
    WHERE ${filterPredicate(state, k)}
      ${k === "location" ? sql`AND store_location IS NOT NULL` : sql``}
      ${FACET_COLUMNS[k].omit ? sql`AND ${sql(FACET_COLUMNS[k].value)} <> ${FACET_COLUMNS[k].omit}` : sql``}
    GROUP BY 2
  `);
  // Legality facets are ${format}:${status} keys. The format query expands each
  // listing once per format; count(DISTINCT group key) keeps listing view from
  // counting those expanded rows more than once.
  const distinctTileCount = sql`count(DISTINCT ${groupKey})`;
  const formatIds = LEGALITY_FORMATS.filter((format) => format.id !== HIGHLANDER_FORMAT_ID).map((format) => format.id);
  const legalityFacetQueries = [
    sql`
      SELECT 'legality'::text AS facet,
        f.format_id || ':' || CASE WHEN legalities->>f.format_id IN ('legal','banned','restricted','not_legal')
          THEN legalities->>f.format_id ELSE 'not_legal' END AS value,
        ''::text AS label, ${distinctTileCount}::int AS count
      FROM listings
      CROSS JOIN unnest(${formatIds}::text[]) AS f(format_id)
      WHERE ${filterPredicate(state, "legality")}
      GROUP BY 2
    `,
    sql`
      SELECT 'legality'::text AS facet,
        'highlander:' || ${highlanderStatusSql()} AS value,
        ''::text AS label, ${distinctTileCount}::int AS count
      FROM listings
      WHERE ${filterPredicate(state, "legality")}
      GROUP BY 2
    `,
  ];
  const facetUnion = [...facetQueries, ...legalityFacetQueries]
    .slice(1)
    .reduce((acc, f) => sql`${acc} UNION ALL ${f}`, facetQueries[0]);

  // "+N more stores from $X" only means something when a tile groups several listings.
  const others = state.view === "listings"
    ? sql`NULL::int AS other_stores, NULL::numeric AS other_min`
    : sql`
        (SELECT count(DISTINCT f.retailer_key) FROM filtered f
          WHERE f.${groupKey} = pg.group_key AND f.retailer_key <> pg.retailer_key)::int AS other_stores,
        (SELECT min(f.price) FROM filtered f
          WHERE f.${groupKey} = pg.group_key AND f.retailer_key <> pg.retailer_key) AS other_min`;

  const listingRows = sql`
    SELECT
      sp.id::text AS listing_id,
      c.rnk AS card_rank,
      c.id AS card_id, c.slug, c.name, c.mana_cost, c.colors, c.legalities, c.highlander_points,
      p.id AS printing_id, p.set_code, p.set_name, p.collector_number, p.flavor_name, p.rarity,
      p.language, CASE WHEN p.language = 'en' THEN 'en' ELSE 'nonenglish' END AS language_group,
      p.is_foil, p.finish, p.treatment, p.border_color, p.frame_effects, p.promo_types, p.image_uri, p.released_at,
      sp.in_stock, sp.scraped_at, sp.price_aud::numeric AS price, sp.shipping_aud, sp.condition, sp.url,
      sp.store_id, sp.seller_id, sp.seller_name, sp.retailer_key,
      (${freshListing("sp")}) AS fresh,
      CASE ${stateCase} ELSE NULL END AS store_location,
      -- A marketplace seller is the shop a buyer deals with, so it is the label;
      -- the marketplace is named as provenance rather than as the retailer.
      CASE WHEN sp.seller_name IS NOT NULL
           THEN sp.seller_name || ' (via ' || s.name || ')'
           ELSE s.name END AS store_name,
      -- Unnormalised and missing conditions share one bucket, so the facet has a
      -- value to filter on instead of NULL (which = ANY can never match).
      CASE WHEN sp.condition IN ('NM','LP','MP','HP','DMG') THEN sp.condition ELSE 'unknown' END AS condition_key,
      CASE sp.condition WHEN 'NM' THEN 0 WHEN 'LP' THEN 1 WHEN 'MP' THEN 2 WHEN 'HP' THEN 3 WHEN 'DMG' THEN 4 ELSE 5 END AS condition_rank
    FROM cand c
    JOIN printings p ON p.card_id = c.id
    JOIN card_listings sp ON sp.card_id = p.card_id AND sp.printing_id = p.id AND sp.price_type = 'sell' AND NOT sp.suppressed
      ${allowStale ? sql`` : sql`AND ${freshListing("sp")}`}
    JOIN stores s ON s.id = sp.store_id
    WHERE c.rnk <= ${SEARCH_V2_CARD_CAP}
  `;
  const listingCtes = allowStale
    ? sql`all_listings AS MATERIALIZED (${listingRows}),
      fresh_cards AS MATERIALIZED (SELECT DISTINCT card_id FROM all_listings WHERE fresh),
      listings AS MATERIALIZED (
        SELECT a.* FROM all_listings a
        WHERE a.fresh OR NOT EXISTS (SELECT 1 FROM fresh_cards fc WHERE fc.card_id = a.card_id)
      )`
    : sql`listings AS MATERIALIZED (${listingRows})`;

  const started = performance.now();
  const [row] = await sql<{
    tiles: SearchTile[] | null;
    facets: { facet: FacetKey | "legality"; value: string; label: string; count: number }[] | null;
    counts: SearchV2Result["counts"];
    unlisted: UnlistedCard[] | null;
    unlisted_count: number;
    cand_count: number;
    fuzzy: boolean;
    top_card_id: string | null;
  }[]>`
    -- Two candidate passes, as in searchCards(): a literal substring match, and a
    -- trigram fuzzy match that only runs when the literal pass found no card at all.
    -- The NOT EXISTS is uncorrelated, so Postgres evaluates it once as a one-time
    -- filter and skips the fuzzy scan entirely whenever lit has rows. Deciding on
    -- *cards* rather than on this page's tiles keeps every page and every filter
    -- combination of one query in the same mode.
    WITH lit AS MATERIALIZED (
      SELECT c.id, c.slug, c.name, c.mana_cost, c.colors, c.legalities,
        h.points -> c.id AS highlander_points,
        row_number() OVER (ORDER BY ${nameRank}) AS rnk
      FROM cards c
      LEFT JOIN australian_highlander_snapshot h ON h.id = 1
      WHERE c.name ILIKE ${"%" + escapeLike(q) + "%"}
         OR EXISTS (SELECT 1 FROM printings fp
                     WHERE fp.card_id = c.id AND fp.flavor_name ILIKE ${"%" + escapeLike(q) + "%"})
      ORDER BY ${nameRank}
      LIMIT ${SEARCH_V2_CARD_CAP + 1}
    ),
    fz AS MATERIALIZED (
      SELECT c.id, c.slug, c.name, c.mana_cost, c.colors, c.legalities,
        h.points -> c.id AS highlander_points,
        row_number() OVER (ORDER BY ${nameRank}) AS rnk
      FROM cards c
      LEFT JOIN australian_highlander_snapshot h ON h.id = 1
      WHERE NOT EXISTS (SELECT 1 FROM lit)
        AND ${q} <% c.name AND word_similarity(${q}, c.name) >= ${SEARCH_FUZZY_MIN_SIMILARITY}
      ORDER BY ${nameRank}
      LIMIT ${SEARCH_V2_CARD_CAP + 1}
    ),
    cand AS (
      SELECT * FROM lit UNION ALL SELECT * FROM fz
    ),
    ${listingCtes},
    filtered AS (
      SELECT *, ${groupKey} AS group_key FROM listings WHERE ${filterPredicate(state)}
    ),
    winners AS (
      SELECT DISTINCT ON (group_key) *
      FROM filtered
      ORDER BY group_key, in_stock DESC, price, retailer_key, condition_rank, listing_id
    ),
    pg AS (
      SELECT *, row_number() OVER (ORDER BY ${orderBy(state)}) AS ord
      FROM winners
      ORDER BY ord
      LIMIT ${SEARCH_V2_PAGE_SIZE} OFFSET ${offset}
    ),
    tiles AS (
      SELECT pg.*, ${others} FROM pg
    ),
    -- Matched cards with nothing in stock — mostly sets still in preview, which are in
    -- the DB weeks before any store lists them. Filters don't apply: they describe
    -- listings, and these have none.
    unlisted AS MATERIALIZED (
      SELECT c.id, c.slug, c.name, c.mana_cost, c.colors, c.rnk
      FROM cand c
      WHERE c.rnk <= ${SEARCH_V2_CARD_CAP}
        AND NOT EXISTS (SELECT 1 FROM listings l WHERE l.card_id = c.id)
    ),
    unlisted_page AS (
      SELECT u.*, np.set_code, np.set_name, np.rarity, np.image_uri, np.released_at, np.flavor_name
      FROM (SELECT * FROM unlisted ORDER BY rnk LIMIT ${SEARCH_V2_PAGE_SIZE}) u
      -- Newest printing: for an upcoming card, the set it's about to release in.
      LEFT JOIN LATERAL (
        SELECT p.set_code, p.set_name, p.rarity, p.image_uri, p.released_at, p.flavor_name
        FROM printings p
        WHERE p.card_id = u.id
        ORDER BY p.released_at DESC, p.is_foil, p.id
        LIMIT 1
      ) np ON TRUE
    )
    SELECT
      (SELECT json_agg(json_build_object(
          'key', group_key, 'card_id', card_id, 'slug', slug, 'name', name, 'mana_cost', mana_cost, 'colors', colors, 'flavor_name', flavor_name,
          'printing_id', printing_id, 'set_code', set_code, 'set_name', set_name,
          'collector_number', collector_number, 'rarity', rarity, 'is_foil', is_foil,
          'in_stock', in_stock, 'scraped_at', scraped_at, 'fresh', fresh, 'language', language, 'finish', finish, 'treatment', treatment, 'border_color', border_color,
          'frame_effects', frame_effects, 'promo_types', promo_types, 'image_uri', image_uri, 'price', price,
          'shipping_aud', shipping_aud, 'condition', condition,
          'url', url, 'store_id', store_id, 'seller_id', seller_id, 'store_name', store_name,
          'other_stores', other_stores, 'other_min', other_min
        ) ORDER BY ord) FROM tiles) AS tiles,
      (SELECT json_agg(f ORDER BY f.facet, f.count DESC, f.label) FROM (${facetUnion}) f) AS facets,
      -- Tile counts for every view, so the view tabs can show what each would give.
      -- One pass: price only applies outside card view, so it's a FILTER on the others.
      (SELECT json_build_object(
          'card', count(DISTINCT card_id),
          'printing', count(DISTINCT printing_id) FILTER (WHERE ${priceRange(state)}),
          'listings', count(*) FILTER (WHERE ${priceRange(state)})
        ) FROM listings WHERE ${facetPredicate(state)}) AS counts,
      (SELECT json_agg(json_build_object(
          'card_id', id, 'slug', slug, 'name', name, 'mana_cost', mana_cost, 'colors', colors, 'flavor_name', flavor_name, 'set_code', set_code, 'set_name', set_name,
          'rarity', rarity, 'image_uri', image_uri, 'released_at', released_at,
          -- Sydney's date, not the server's: a set releases on the AU calendar day.
          'upcoming', released_at > (now() AT TIME ZONE 'Australia/Sydney')::date
        ) ORDER BY rnk) FROM unlisted_page) AS unlisted,
      (SELECT count(*)::int FROM unlisted) AS unlisted_count,
      (SELECT count(*)::int FROM cand) AS cand_count,
      EXISTS (SELECT 1 FROM fz) AS fuzzy,
      (SELECT id FROM cand ORDER BY rnk LIMIT 1) AS top_card_id
  `;

  // Latency per query — v2 reads listings live (card_listings),
  // which the old search's denormalised columns avoid. Grafana: component="search-v2".
  const ms = Math.round(performance.now() - started);
  const log = { component: "search-v2", q: state.q, view: state.view, page: state.page, ms, cards: row?.cand_count ?? 0, fuzzy: row?.fuzzy ?? false, staleFallback: allowStale };
  if (ms > SLOW_SEARCH_MS) logger.warn(log, "slow v2 search");
  else logger.info(log, "v2 search");

  const facets = emptyFacets();
  const legality: FacetCount[] = [];
  for (const f of row?.facets ?? []) {
    const facet: FacetCount = { value: f.value, label: f.label, count: f.count };
    if (f.facet === "legality") legality.push(facet);
    else facets[f.facet].push(facet);
  }

  // json numerics arrive as JS numbers already; Number() covers a driver that sends strings.
  const tiles = (row?.tiles ?? []).map((t) => ({
    ...t,
    price: Number(t.price),
    other_min: t.other_min === null ? null : Number(t.other_min),
  }));
  return {
    result: {
      tiles,
      counts: row?.counts ?? empty.counts,
      legality,
      capped: (row?.cand_count ?? 0) > SEARCH_V2_CARD_CAP,
      fuzzy: row?.fuzzy ?? false,
      stale: tiles.some((t) => t.fresh === false),
      topCardId: row?.top_card_id ?? null,
      facets,
      unlisted: row?.unlisted ?? [],
      unlistedCount: row?.unlisted_count ?? 0,
    },
    candCount: row?.cand_count ?? 0,
  };
}

/**
 * Search listings live. Prefer fresh observations; only when the query matched cards
 * but no fresh listing matched (for example every scraper has been down past the
 * freshness window) retry without the freshness join and label those tiles stale.
 */
export async function searchListings(state: SearchState): Promise<SearchV2Result> {
  const fresh = await runSearch(state, false);
  if (fresh.result.tiles.length > 0 || fresh.candCount === 0) return fresh.result;
  const fallback = await runSearch(state, true);
  return fallback.result;
}
