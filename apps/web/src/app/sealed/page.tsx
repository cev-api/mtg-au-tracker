import sql from "@/lib/db/client";
import { cookies } from "next/headers";
import { freshSealedListing } from "@/lib/db/freshness";
import { marketplaceSellers, retailerLabel } from "@/lib/retailer-location";
import locations from "@/lib/retailer-locations.json";
import { sealedLabel } from "./labels";
import { SealedProductTile } from "./SealedProductTile";
import { SealedSearchTracker } from "./SealedTracker";
import { SealedBrowser, SealedGrid, SealedPagination } from "./SealedBrowser";
import {
  SEALED_SIDEBAR_COOKIE, hasSealedQuery, parseSealedParams, sealedEditionPattern, sealedLanguagePattern,
  type SealedOptions,
} from "./params";

export const dynamic = "force-dynamic";

export default async function SealedPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const state = parseSealedParams(await searchParams);
  const { q, filters, available, preorder, min: minimum, max: maximum, sort, page: pageNumber } = state;
  const { set, category, subtype, store, state: selectedStates, language, edition } = filters;

  const hasStateFilter = selectedStates.length > 0;
  const stateStores = locations.filter((location) => location.state !== null && selectedStates.includes(location.state)).map((location) => location.id);
  const stateSellers = Object.entries(marketplaceSellers).filter(([, id]) => stateStores.includes(id)).map(([id]) => id);
  const languagePattern = sealedLanguagePattern(language);
  const editionPattern = sealedEditionPattern(edition);

  const rows = await sql`WITH scoped AS MATERIALIZED (
    SELECT p.id, p.name, p.set_name, p.set_code, p.category, p.subtype, p.release_date, p.booster_count,
      l.product_id AS listing_product_id, l.price_aud, l.in_stock, l.image_url, l.preorder,
      COALESCE(ms.linked_store_id, l.seller_id, l.store_id) AS retailer_key,
      (${freshSealedListing("l")}) AS fresh
    FROM sealed_products p
    LEFT JOIN sealed_listings l ON l.product_id = p.id
      AND (cardinality(${store}::text[]) = 0 OR l.store_id = ANY(${store}::text[]) OR EXISTS (SELECT 1 FROM marketplace_sellers m WHERE m.marketplace_store_id = l.store_id AND m.seller_id = l.seller_id AND m.linked_store_id = ANY(${store}::text[])))
      AND (${preorder} <> 'exclude' OR l.preorder IS NOT TRUE)
      AND (NOT ${hasStateFilter} OR (l.store_id NOT IN ('game_locker', 'ebay_au') AND l.store_id = ANY(${stateStores}::text[])) OR (l.store_id = 'game_locker' AND l.seller_id::text = ANY(${stateSellers}::text[])))
    LEFT JOIN marketplace_sellers ms ON ms.marketplace_store_id = l.store_id AND ms.seller_id = l.seller_id
    WHERE p.name ILIKE ${`%${q}%`} AND (cardinality(${category}::text[]) = 0 OR p.category = ANY(${category}::text[]))
      AND (cardinality(${subtype}::text[]) = 0 OR p.subtype = ANY(${subtype}::text[])) AND (cardinality(${set}::text[]) = 0 OR p.set_code = ANY(${set}::text[]))
      AND (${languagePattern} = '' OR p.name ~* ${languagePattern}) AND (${editionPattern} = '' OR p.name ~* ${editionPattern})
  ), resolved AS MATERIALIZED (
    SELECT *, COALESCE(BOOL_OR(fresh) OVER (PARTITION BY id), false) AS has_fresh_row
    FROM scoped
  ), usable AS MATERIALIZED (
    -- Prefer fresh listings whenever the product has any fresh observation. Only a
    -- product with no fresh rows at all falls back to its last-known (stale) offers.
    SELECT * FROM resolved WHERE NOT has_fresh_row OR fresh
  )
  SELECT id, name, set_name, set_code, category, subtype, release_date, booster_count,
    MIN(price_aud) FILTER (WHERE in_stock = true) AS cheapest,
    MIN(price_aud) FILTER (WHERE in_stock = true) AS wishlist_price,
    (array_agg(image_url ORDER BY price_aud) FILTER (WHERE in_stock = true AND image_url IS NOT NULL))[1] AS image_url,
    COUNT(DISTINCT retailer_key) FILTER (WHERE in_stock = true) AS stores,
    bool_or(preorder IS TRUE AND in_stock = true) AS has_preorder,
    (COUNT(listing_product_id) > 0 AND NOT COALESCE(BOOL_OR(fresh), false)) AS stale
  FROM usable
  GROUP BY id, name, set_name, set_code, category, subtype, release_date, booster_count
  HAVING (NOT ${hasStateFilter} OR COUNT(listing_product_id) > 0)
      AND (${available} <> '1' OR COUNT(*) FILTER (WHERE in_stock = true) > 0)
      AND (${minimum}::numeric IS NULL OR MIN(price_aud) FILTER (WHERE in_stock = true) >= ${minimum}::numeric)
      AND (${maximum}::numeric IS NULL OR MIN(price_aud) FILTER (WHERE in_stock = true) <= ${maximum}::numeric)
  ORDER BY CASE WHEN ${sort} = 'highest' THEN MIN(price_aud) FILTER (WHERE in_stock = true) END DESC NULLS LAST,
      CASE WHEN ${sort} = 'per_pack' AND booster_count > 0 THEN MIN(price_aud) FILTER (WHERE in_stock = true) / booster_count END ASC NULLS LAST,
      CASE WHEN ${sort} = 'release' THEN release_date END DESC NULLS LAST,
      CASE WHEN ${sort} = 'offers' THEN COUNT(DISTINCT retailer_key) FILTER (WHERE in_stock = true) END DESC,
      CASE WHEN ${sort} = 'price' THEN MIN(price_aud) FILTER (WHERE in_stock = true) END ASC NULLS LAST,
      name LIMIT 101 OFFSET ${(pageNumber - 1) * 100}`;
  const hasMore = rows.length > 100;
  const pageRows = rows.slice(0, 100);
  const staleRows = pageRows.filter((row) => row.stale === true);
  const allStale = pageRows.length > 0 && staleRows.length === pageRows.length;

  const [categories, subtypes, sets, stores, jar] = await Promise.all([
    sql`SELECT DISTINCT category FROM sealed_products WHERE category IS NOT NULL ORDER BY category`,
    sql`SELECT DISTINCT subtype FROM sealed_products WHERE subtype IS NOT NULL ORDER BY subtype`,
    sql`SELECT DISTINCT set_code, set_name FROM sealed_products WHERE set_code IS NOT NULL ORDER BY set_name`,
    sql`SELECT DISTINCT s.id, s.name FROM stores s JOIN sealed_listings l ON l.store_id = s.id ORDER BY s.name`,
    cookies(),
  ]);
  const options: SealedOptions = {
    sets: sets.map((row) => ({ code: String(row.set_code), name: String(row.set_name) })),
    categories: categories.map((row) => {
      const value = String(row.category);
      return { value, label: sealedLabel(value) ?? value };
    }),
    subtypes: subtypes.map((row) => {
      const value = String(row.subtype);
      return { value, label: sealedLabel(value) ?? value };
    }),
    stores: stores.map((row) => {
      const id = String(row.id);
      const name = String(row.name);
      return { id, name, label: retailerLabel(name, id) };
    }),
  };
  const sidebarHidden = jar.get(SEALED_SIDEBAR_COOKIE)?.value === "hidden";

  const active = hasSealedQuery(state);
  const selectedSetNames = options.sets.filter((option) => set.includes(option.code)).map((option) => option.name);
  const searchPayload = {
    results: pageRows.length,
    ...(hasMore ? { hasMore: true } : {}),
    ...(q ? { query: q } : {}),
    ...(set.length ? { set: set.join(",") } : {}),
    ...(selectedSetNames.length ? { setName: selectedSetNames.join(", ") } : {}),
    ...(category.length ? { category: category.join(",") } : {}),
    ...(subtype.length ? { subtype: subtype.join(",") } : {}),
    ...(store.length ? { store: store.join(",") } : {}),
    ...(selectedStates.length ? { state: selectedStates.join(",") } : {}),
    ...(language.length ? { language: language.join(",") } : {}),
    ...(edition.length ? { edition: edition.join(",") } : {}),
    ...(minimum !== null ? { min: minimum } : {}),
    ...(maximum !== null ? { max: maximum } : {}),
    ...(sort !== "price" ? { sort } : {}),
    ...(pageNumber > 1 ? { page: pageNumber } : {}),
  };

  return <div className="space-y-5">
    <SealedSearchTracker active={active} payload={searchPayload} />
    <h1 className="text-2xl font-bold text-cream">Sealed products</h1>
    <SealedBrowser state={state} options={options} count={pageRows.length} hasMore={hasMore} sidebarHidden={sidebarHidden}>
      {staleRows.length > 0 && (
        <p role="status" className="mb-4 rounded-lg border border-amber-700/40 bg-amber-900/20 px-3 py-2 text-sm text-amber-200">
          {allStale ? "Sealed price feeds haven’t refreshed recently. Showing last-known prices — availability is unconfirmed." : "Some sealed prices are last known rather than freshly confirmed. Check availability with the retailer before buying."}
        </p>
      )}
      {pageRows.length === 0 ? (
        <div className="rounded-lg border border-subtle bg-surface px-6 py-10 text-center">
          <p className="text-cream">No sealed products found.</p>
          {active && (
            <p className="mt-1 text-sm text-cream-dim">
              Try widening your search or <a href="/sealed" className="text-accent transition-colors hover:text-accent-light">start over</a>.
            </p>
          )}
        </div>
      ) : (
        <SealedGrid>
          {pageRows.map((p) => <SealedProductTile key={p.id} product={p as Parameters<typeof SealedProductTile>[0]["product"]} />)}
        </SealedGrid>
      )}
      <SealedPagination page={pageNumber} hasMore={hasMore} />
    </SealedBrowser>
  </div>;
}
