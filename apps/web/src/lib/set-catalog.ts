import { unstable_cache } from "next/cache";
import { CACHE_REVALIDATE_HOUR, CACHE_STALE_WHILE_REVALIDATE_DAY, SCRYFALL_USER_AGENT } from "./config";
import { sql } from "./db/client";
import { freshListing } from "./db/freshness.js";
import { cardHref, logger } from "./utils";
import type { HighlanderPoints } from "./legality";

export type CatalogSet = {
  code: string;
  name: string;
  type: string | null;
  parentCode: string | null;
  releasedAt: string;
  cardCount: number;
  iconUri: string | null;
};

export type SetCard = {
  /** Scryfall oracle id (cards.id), used to attach the 7PH points snapshot. */
  cardId: string | null;
  collectorNumber: string;
  name: string;
  /** The name printed on this entry, when it is a reskin (Scryfall's `flavor_name`). */
  flavorName: string | null;
  rarity: string;
  colours: string[];
  manaCost?: string | null;
  typeLine: string;
  imageUri: string | null;
  legalities: Record<string, string>;
  highlanderPoints: HighlanderPoints | null;
};

export type SetStoreCoverage = { id: string; name: string; inStock: number };
export type SetMarketOffer = { price: number; sellerCount: number; href?: string; stale?: boolean };

export const getSetCatalog = unstable_cache(async (): Promise<CatalogSet[]> => {
  return sql<CatalogSet[]>`
    SELECT set_code AS code, set_name AS name, set_type AS type, parent_set_code AS "parentCode",
           released_at::text AS "releasedAt", card_count AS "cardCount", icon_svg_uri AS "iconUri"
    FROM sets
    ORDER BY released_at DESC, set_name, set_code
  `;
}, ["set-catalog"], { revalidate: CACHE_REVALIDATE_HOUR });

type ScryfallChecklistPage = {
  data: {
    id: string;
    oracle_id?: string;
    collector_number: string;
    name: string;
    flavor_name?: string;
    legalities?: Record<string, string>;
    rarity: string;
    colors?: string[];
    mana_cost?: string;
    type_line: string;
    image_uris?: { normal?: string };
    card_faces?: { colors?: string[]; mana_cost?: string; image_uris?: { normal?: string } }[];
  }[];
  has_more: boolean;
  total_cards: number;
};

// Share Scryfall's request spacing across checklist loads in this server process.
let nextScryfallRequest = 0;

const getScryfallChecklist = unstable_cache(async (code: string): Promise<SetCard[]> => {
  const url = new URL("https://api.scryfall.com/cards/search");
  url.search = new URLSearchParams({
    q: `e:${code}`,
    unique: "prints",
    include_extras: "true",
    include_variations: "true",
    order: "set",
  }).toString();
  const cards = new Map<string, SetCard>();
  const deadline = Date.now() + 15_000;
  let received = 0;
  for (let page = 1; page <= 50; page++) {
    url.searchParams.set("page", String(page));
    const now = Date.now();
    const scheduled = Math.max(now, nextScryfallRequest);
    if (scheduled >= deadline) throw new Error("Scryfall checklist timed out");
    nextScryfallRequest = scheduled + 100;
    if (scheduled > now) await new Promise((resolve) => setTimeout(resolve, scheduled - now));
    const response = await fetch(url, {
      headers: { "User-Agent": SCRYFALL_USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now()))),
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Scryfall checklist returned ${response.status}`);
    const result: ScryfallChecklistPage = await response.json();
    if (result.data.length === 0) throw new Error("Scryfall returned an empty checklist page");
    received += result.data.length;
    for (const card of result.data) {
      cards.set(card.collector_number, {
        cardId: card.oracle_id ?? null,
        collectorNumber: card.collector_number,
        name: card.name,
        flavorName: card.flavor_name ?? null,
        rarity: card.rarity,
        colours: card.colors ?? card.card_faces?.[0]?.colors ?? [],
        manaCost: card.mana_cost || card.card_faces?.[0]?.mana_cost || null,
        typeLine: card.type_line,
        imageUri: card.image_uris?.normal ?? card.card_faces?.[0]?.image_uris?.normal ?? null,
        legalities: card.legalities ?? {},
        highlanderPoints: null,
      });
    }
    if (!result.has_more) {
      if (received !== result.total_cards) throw new Error("Scryfall checklist returned an inconsistent page count");
      return [...cards.values()];
    }
  }
  throw new Error("Scryfall checklist exceeded the page limit");
}, ["scryfall-set-checklist-legality"], { revalidate: CACHE_STALE_WHILE_REVALIDATE_DAY });

/** Attach the current 7PH points entry (if any) for each card's oracle id. */
async function attachHighlanderPoints(cards: SetCard[]): Promise<SetCard[]> {
  const ids = [...new Set(cards.flatMap((card) => card.cardId ? [card.cardId] : []))];
  if (ids.length === 0) return cards;
  const rows = await sql<{ id: string; points: HighlanderPoints | null }[]>`
    SELECT ids.id, h.points -> ids.id AS points
    FROM unnest(${ids}::text[]) AS ids(id)
    LEFT JOIN australian_highlander_snapshot h ON h.id = 1
  `;
  const points = new Map(rows.map((row) => [row.id, row.points]));
  return cards.map((card) => ({ ...card, highlanderPoints: card.cardId ? points.get(card.cardId) ?? null : null }));
}

export async function getSetChecklist(set: CatalogSet) {
  if (set.cardCount === 0) return { cards: [], verified: true };
  try {
    return { cards: await attachHighlanderPoints(await getScryfallChecklist(set.code)), verified: true };
  } catch (error) {
    logger.warn({ set: set.code, err: error }, "Set checklist unavailable from Scryfall");
    const cards = await sql<SetCard[]>`
      SELECT DISTINCT ON (p.collector_number) p.collector_number AS "collectorNumber",
        c.id AS "cardId", c.name, p.flavor_name AS "flavorName", p.rarity, c.colors AS colours,
        c.mana_cost AS "manaCost", c.type_line AS "typeLine", p.image_uri AS "imageUri", c.legalities
      FROM printings p JOIN cards c ON c.id = p.card_id
      WHERE p.set_code = ${set.code}
      ORDER BY p.collector_number, (p.language = 'en') DESC, p.id
    `;
    const withPoints = await attachHighlanderPoints(cards);
    const collator = new Intl.Collator("en", { numeric: true });
    withPoints.sort((a, b) => collator.compare(a.collectorNumber, b.collectorNumber));
    return { cards: withPoints, verified: false };
  }
}

/** Aggregate by store for coverage and by collector number for the set-wide market. */
export async function getSetMarket(code: string, collectorNumbers: string[]) {
  const stores: SetStoreCoverage[] = [];
  const offers = new Map<string, SetMarketOffer>();
  if (!collectorNumbers.length) return { stores, offers };
  const [rows, links] = await Promise.all([sql<{
    id: string | null; name: string | null; inStock: number;
    collectorNumber: string | null; price: string; sellerCount: number; stale: boolean;
  }[]>`
    WITH candidates AS MATERIALIZED (
      SELECT l.store_id, l.retailer_key, p.collector_number, l.price_aud::numeric AS price,
        (${freshListing("l")}) AS fresh
      FROM printings p
      JOIN card_listings l ON (l.card_id, l.printing_id) = (p.card_id, p.id)
        AND l.in_stock AND l.price_type = 'sell' AND NOT l.suppressed
      WHERE p.set_code = ${code} AND p.collector_number = ANY(${collectorNumbers}::text[])
    ), usable AS MATERIALIZED (
      -- Keep fresh offers where a collector number has any; otherwise fall back to
      -- its last-known offers rather than dropping the card from market stats.
      SELECT * FROM (
        SELECT *, COALESCE(BOOL_OR(fresh) OVER (PARTITION BY collector_number), false) AS has_fresh
        FROM candidates
      ) c
      WHERE fresh OR NOT has_fresh
    )
    SELECT s.id, s.name, coverage."inStock", coverage.collector_number AS "collectorNumber",
      coverage.price, coverage."sellerCount", coverage.stale
    FROM (
      SELECT store_id, collector_number, COUNT(DISTINCT collector_number)::int AS "inStock",
        MIN(price) AS price,
        -- Retailers, not scrape sources: a marketplace seller linked to a store it is
        -- also scraped from is one shop, and must not be counted twice.
        COUNT(DISTINCT retailer_key)::int AS "sellerCount",
        NOT COALESCE(BOOL_OR(fresh), false) AS stale
      FROM usable
      GROUP BY GROUPING SETS ((store_id), (collector_number))
    ) coverage
    LEFT JOIN stores s ON s.id = coverage.store_id
    WHERE coverage.store_id IS NULL OR s.id IS NOT NULL
    ORDER BY "inStock" DESC, s.name, s.id
  `,
  sql<{ collectorNumber: string; cardId: string; slug: string | null; printingId: string }[]>`
    SELECT DISTINCT ON (p.collector_number) p.collector_number AS "collectorNumber",
      p.card_id AS "cardId", c.slug, p.id AS "printingId"
    FROM printings p
    JOIN cards c ON c.id = p.card_id
    -- The printing behind the cheapest in-stock offer, so a set's market card links to
    -- the version in this set rather than whatever printing the card page opens on.
    LEFT JOIN LATERAL (
      SELECT l.price_aud
      FROM card_listings l
      WHERE (l.card_id, l.printing_id) = (p.card_id, p.id) AND l.in_stock AND l.price_type = 'sell' AND NOT l.suppressed
      ORDER BY (${freshListing("l")}) DESC, l.price_aud::numeric, l.store_id, l.id
      LIMIT 1
    ) offer ON TRUE
    WHERE p.set_code = ${code} AND p.collector_number = ANY(${collectorNumbers}::text[])
    ORDER BY p.collector_number, offer.price_aud::numeric NULLS LAST, (p.language = 'en') DESC,
             (p.finish = 'nonfoil') DESC, p.id
  `,
  ]);
  const hrefs = new Map<string, string>();
  for (const { collectorNumber, cardId, slug, printingId } of links) {
    hrefs.set(collectorNumber, cardHref(slug, cardId, { printing: printingId }));
  }
  for (const { id, name, inStock, collectorNumber, price, sellerCount, stale } of rows) {
    if (collectorNumber !== null) {
      const href = hrefs.get(collectorNumber);
      offers.set(collectorNumber, { price: Number(price), sellerCount, stale, ...(href ? { href } : {}) });
    } else if (id !== null && name !== null) stores.push({ id, name, inStock });
  }
  return { stores, offers };
}

export type SetCardOffer = {
  collectorNumber: string;
  cardId: string;
  slug: string | null;
  printingId: string;
  imageUri: string | null;
  rarity: string;
  isFoil: boolean;
  finish: "nonfoil" | "foil" | "etched";
  borderColor: string | null;
  frameEffects: string[];
  promoTypes?: string[];
  condition: string | null;
  shippingAud: string | null;
  storeId: string | null;
  storeName: string | null;
  price: string | null;
  /** The offer shown is a last-known fallback because no fresh offer exists for this printing. */
  stale: boolean;
  url: string | null;
  /** Other tracked stores with this printing in stock, and their cheapest price. */
  otherStores: number;
  otherMin: string | null;
};

export type SetCatalogueFinish = {
  collectorNumber: string;
  finish: "nonfoil" | "foil" | "etched";
  price: string | null;
};

/** Cheap finish-level minima for sorting the complete catalogue before pagination. */
export async function getSetCatalogueFinishes(code: string, collectorNumbers: string[], storeId: string | null) {
  if (!collectorNumbers.length) return [];
  return sql<SetCatalogueFinish[]>`
    SELECT p.collector_number AS "collectorNumber", p.finish,
      COALESCE(
        MIN(l.price_aud::numeric) FILTER (WHERE ${freshListing("l")}),
        MIN(l.price_aud::numeric)
      )::text AS price
    FROM printings p
    LEFT JOIN card_listings l ON (l.card_id, l.printing_id) = (p.card_id, p.id) AND NOT l.suppressed
      AND l.in_stock AND l.price_type = 'sell'
      ${storeId ? sql`AND l.store_id = ${storeId}` : sql``}
    WHERE p.set_code = ${code} AND p.collector_number = ANY(${collectorNumbers}::text[])
    GROUP BY p.collector_number, p.finish
  `;
}

/** Pick the cheapest offer per collector number and finish, combining equivalent language versions. */
export async function getSetCardOffers(code: string, collectorNumbers: string[], storeId: string | null): Promise<SetCardOffer[]> {
  if (!collectorNumbers.length) return [];
  return sql<SetCardOffer[]>`
    SELECT DISTINCT ON (p.collector_number, p.finish) p.collector_number AS "collectorNumber",
      c.id AS "cardId", c.slug, p.id AS "printingId", p.image_uri AS "imageUri", offer.store_id AS "storeId",
      CASE WHEN offer.seller_name IS NOT NULL
        THEN offer.seller_name || ' (via ' || s.name || ')'
        ELSE s.name END AS "storeName", offer.price_aud AS price, COALESCE(NOT offer.fresh, false) AS stale, offer.url,
      p.rarity, p.is_foil AS "isFoil", p.finish, p.border_color AS "borderColor", p.frame_effects AS "frameEffects", p.promo_types AS "promoTypes",
      offer.condition, offer.shipping_aud AS "shippingAud",
      -- Same "+N more stores" the search tiles show, for the printing this row displays.
      (SELECT count(DISTINCT l2.retailer_key)::int FROM card_listings l2
        WHERE l2.card_id = p.card_id AND l2.printing_id = p.id AND l2.in_stock AND l2.price_type = 'sell'
          AND NOT l2.suppressed AND (${freshListing("l2")} OR offer.fresh IS NOT TRUE)
          ${storeId ? sql`AND l2.store_id = ${storeId}` : sql``}
          AND l2.retailer_key IS DISTINCT FROM offer.retailer_key) AS "otherStores",
      (SELECT MIN(l2.price_aud::numeric) FROM card_listings l2
        WHERE l2.card_id = p.card_id AND l2.printing_id = p.id AND l2.in_stock AND l2.price_type = 'sell'
          AND NOT l2.suppressed AND (${freshListing("l2")} OR offer.fresh IS NOT TRUE)
          ${storeId ? sql`AND l2.store_id = ${storeId}` : sql``}
          AND l2.retailer_key IS DISTINCT FROM offer.retailer_key) AS "otherMin"
    FROM printings p
    JOIN cards c ON c.id = p.card_id
    LEFT JOIN LATERAL (
      SELECT l.id, l.store_id, l.retailer_key, l.seller_name, l.price_aud, l.url, l.condition, l.shipping_aud,
        (${freshListing("l")}) AS fresh
      FROM card_listings l
      WHERE (l.card_id, l.printing_id) = (p.card_id, p.id) AND l.in_stock AND l.price_type = 'sell' AND NOT l.suppressed
        ${storeId ? sql`AND l.store_id = ${storeId}` : sql``}
      ORDER BY (${freshListing("l")}) DESC, l.price_aud::numeric, l.store_id, l.id
      LIMIT 1
    ) offer ON TRUE
    LEFT JOIN stores s ON s.id = offer.store_id
    WHERE p.set_code = ${code} AND p.collector_number = ANY(${collectorNumbers}::text[])
    ORDER BY p.collector_number, p.finish, offer.price_aud::numeric NULLS LAST, (p.language = 'en') DESC,
             (p.finish = 'nonfoil') DESC, p.id
  `;
}
