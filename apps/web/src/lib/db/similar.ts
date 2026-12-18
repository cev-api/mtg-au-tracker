import { derivedCache, getMarketGeneration } from "./market-generation";
import {
  audCents,
  extractMechanics,
  scoreMechanics,
  MECHANICS_VERSION,
  type Ability,
  type SimilarityMode,
} from "@mtg-au/shared";
import sql from "./client";
import { freshListing } from "./freshness";
import type { SearchTile } from "../search-v2/types";

export type SimilarFilters = {
  mode: SimilarityMode;
  ability: number | null;
  mechanic: string;
  identity: string[];
  format: string;
  type: string;
  rarity: string;
  maxPrice: number | null;
  maxMana: number | null;
  stock: boolean;
  sort: string;
};
type Candidate = {
  id: string;
  slug: string | null;
  name: string;
  mana_cost: string | null;
  colors: string[] | null;
  oracle_text: string | null;
  image_uri: string | null;
  abilities: Ability[];
  mana_value: number | null;
  price: string | null;
  retailers: number;
};

// A mana symbol's generic number counts its value; hybrid and phyrexian symbols count once.
// This fallback is only used until the next import persists Scryfall's cmc.
export function manaValue(cost: string | null): number {
  return [...(cost ?? "").matchAll(/\{([^}]+)\}/g)].reduce(
    (n, [, symbol]) =>
      n +
      (/^\d+$/.test(symbol)
        ? Number(symbol)
        : /^[XYZ]$/.test(symbol)
          ? 0
          : /^2\//.test(symbol)
            ? 2
            : 1),
    0,
  );
}
// Older imports already have mana symbols, so mana filtering must not wait for another Scryfall import.
const effectiveMana = sql`COALESCE(c.mana_value,
  CASE WHEN c.mana_cost IS NOT NULL AND c.mana_cost NOT LIKE '%∞%' THEN
    (SELECT COALESCE(sum(CASE WHEN part[1] ~ '^[0-9]+$' THEN part[1]::numeric
      WHEN part[1] IN ('X','Y','Z') THEN 0 WHEN part[1] LIKE '2/%' THEN 2
      WHEN part[1] ~ '^H[WUBRG]$' THEN 0.5 ELSE 1 END),0)
      FROM regexp_matches(c.mana_cost,'[{]([^}]+)[}]','g') AS symbols(part)) END)`;

export const findSimilar = derivedCache(
  "similar",
  async (sourceId: string, filters: SimilarFilters) => {
    const [source] = await sql<
      {
        id: string;
        name: string;
        slug: string | null;
        oracle_text: string | null;
      }[]
    >`
    SELECT id, name, slug, oracle_text FROM cards WHERE id = ${sourceId} OR slug = ${sourceId} LIMIT 1`;
    if (!source) return null;
    const ready = Boolean(await getMarketGeneration("mechanics"));
    const mechanics = extractMechanics(source.oracle_text, source.name);
    const selected =
      filters.ability === null
        ? mechanics.abilities
        : mechanics.abilities.slice(filters.ability, filters.ability + 1);
    const tags = [
      ...new Set(
        selected.flatMap((a) => [
          ...a.effects.map((e) => `effect:${e}`),
          ...a.triggers.map((t) => `trigger:${t}`),
        ]),
      ),
    ];
    if (tags.some((t) => t.includes("life loss"))) tags.push("effect:damage");
    const candidateTags =
      filters.mode === "triggers"
        ? tags.filter((t) => t.startsWith("trigger:"))
        : filters.mode === "effects"
          ? tags.filter((t) => t.startsWith("effect:"))
          : filters.mode === "tokens"
            ? tags.filter(
                (t) => t.startsWith("effect:") && t.endsWith("tokens"),
              )
            : tags;
    const candidates = candidateTags.length
      ? await sql<Candidate[]>`
    SELECT c.id, c.slug, c.name, c.mana_cost, c.colors, c.oracle_text, c.primary_image_uri AS image_uri, m.abilities,
      (${effectiveMana})::float8 AS mana_value, priced.min_price AS price, COALESCE(priced.retailers, 0)::int AS retailers
    FROM card_mechanics m JOIN cards c ON c.id = m.card_id
    LEFT JOIN discovery_prices priced ON priced.card_id=c.id AND priced.updated_at >= now() - INTERVAL '1 day'
    WHERE m.version = ${MECHANICS_VERSION} AND m.tags && ${candidateTags}::text[] AND c.id <> ${source.id}
      AND (${filters.mode !== "recurring"} OR m.tags @> ARRAY['attribute:recurring']::text[])
      AND (${filters.mechanic} = '' OR m.tags @> ARRAY[${filters.mechanic}]::text[])
      AND (${filters.identity.join("")} = '*' OR c.color_identity <@ ${filters.identity}::text[])
      AND (${filters.format} = '' OR c.legalities ->> ${filters.format} = 'legal')
      AND (${filters.type} = '' OR c.type_line ILIKE ${"%" + filters.type + "%"})
      AND (${filters.rarity} = '' OR c.facets @> ARRAY[${"rarity:" + filters.rarity}]::text[])
      AND (${filters.maxPrice}::numeric IS NULL OR priced.min_price <= ${filters.maxPrice}::numeric)
      AND (${!filters.stock} OR priced.min_price IS NOT NULL)
      AND (${filters.maxMana}::numeric IS NULL OR ${effectiveMana} <= ${filters.maxMana}::numeric)
    ORDER BY (SELECT count(*) FROM unnest(m.tags) t WHERE t = ANY(${candidateTags}::text[]) AND t LIKE 'effect:%') DESC,
      (SELECT count(*) FROM unnest(m.tags) t WHERE t = ANY(${candidateTags}::text[])) DESC, c.id LIMIT 600
  `
      : [];
    let results = [...candidates]
      .map((c) => ({
        ...c,
        ...scoreMechanics(selected, c.abilities, filters.mode),
      }))
      .filter(
        (c) =>
          c.score >=
          (filters.mode === "closest"
            ? 18
            : filters.mode === "triggers"
              ? 0.5
              : 1.5),
      );
    results.sort((a, b) =>
      filters.sort === "price"
        ? (a.price == null
            ? b.price == null
              ? 0
              : 1
            : b.price == null
              ? -1
              : audCents(a.price) < audCents(b.price)
                ? -1
                : audCents(a.price) > audCents(b.price)
                  ? 1
                  : 0) || b.score - a.score
        : filters.sort === "mana"
          ? (a.mana_value ??
              (a.mana_cost ? manaValue(a.mana_cost) : Infinity)) -
              (b.mana_value ??
                (b.mana_cost ? manaValue(b.mana_cost) : Infinity)) ||
            b.score - a.score
          : filters.sort === "retailers"
            ? b.retailers - a.retailers || b.score - a.score
            : b.score - a.score,
    );
    results = results.slice(0, 48);
    // Only enrich the final bounded results with listing/tile information.
    const offerIds = results.map((c) => c.id);
    const offers = results.length
      ? await sql<(SearchTile & { card_id: string })[]>`
    WITH eligible_sources AS MATERIALIZED (
      SELECT store_id FROM (SELECT DISTINCT ON(store_id) * FROM scrape_runs ORDER BY store_id,started_at DESC) runs
      WHERE reliable AND published AND crawl_complete AND status='success' AND completed_at >= now()-INTERVAL '3 days'
      UNION SELECT s.id FROM stores s WHERE s.id <> 'ebay_au' AND NOT EXISTS(SELECT 1 FROM scrape_runs r WHERE r.store_id=s.id)
    ), all_offers AS MATERIALIZED (
      SELECT
        c.id AS card_id, c.slug, c.name, p.id AS printing_id, p.flavor_name,
        p.set_code, p.set_name, p.collector_number, p.rarity, p.language, p.is_foil, p.finish, p.treatment,
        p.border_color, p.frame_effects, p.promo_types, p.image_uri, cl.price_aud::numeric AS price, cl.shipping_aud,
        cl.condition, cl.url, cl.store_id, cl.seller_id, cl.retailer_key, cl.id AS listing_id,
        COALESCE(cl.seller_name, s.name) AS store_name,
        (${freshListing("cl")}) AS fresh,
        NULL::int AS other_stores, NULL::numeric AS other_min
      FROM cards c JOIN printings p ON p.card_id = c.id
      JOIN card_listings cl ON cl.card_id = c.id AND cl.printing_id = p.id JOIN stores s ON s.id = cl.store_id
      WHERE c.id = ANY(${offerIds}::text[]) AND cl.in_stock
        AND cl.price_type = 'sell' AND cl.condition = 'NM' AND p.language = 'en' AND NOT cl.suppressed
        -- Keep the existing reliable-source filter while any eligible source has a
        -- fresh offer; if none does, fall back to every source's last-known rows.
        AND (
          EXISTS (SELECT 1 FROM eligible_sources h WHERE h.store_id = cl.store_id)
          OR NOT EXISTS (
            SELECT 1 FROM eligible_sources h
            JOIN card_listings cf ON cf.store_id = h.store_id AND cf.in_stock
              AND cf.price_type = 'sell' AND cf.condition = 'NM' AND NOT cf.suppressed
              AND ${freshListing("cf")}
            JOIN printings cfp ON cfp.id = cf.printing_id AND cfp.language = 'en'
            WHERE cf.card_id = ANY(${offerIds}::text[])
          )
        )
    ), fresh_cards AS MATERIALIZED (
      SELECT DISTINCT card_id FROM all_offers WHERE fresh
    ), usable AS MATERIALIZED (
      SELECT * FROM all_offers o
      WHERE o.fresh OR NOT EXISTS (SELECT 1 FROM fresh_cards f WHERE f.card_id = o.card_id)
    ), retailer_offers AS (
      SELECT DISTINCT ON(card_id, printing_id, retailer_key) *
      FROM usable
      ORDER BY card_id, printing_id, retailer_key, fresh DESC, price, (seller_id IS NULL) DESC, listing_id
    ) SELECT DISTINCT ON(card_id) * FROM retailer_offers ORDER BY card_id, fresh DESC, price, printing_id, store_id
  `
      : [];
    return {
      source,
      ready,
      mechanics,
      capped: candidates.length === 600,
      results: results.map((c) => ({
        ...c,
        tile: offers.find((o) => o.card_id === c.id) ?? null,
      })),
    };
  },
  "similar-v2",
  3600,
);
