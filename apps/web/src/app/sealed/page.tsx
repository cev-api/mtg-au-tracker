import sql from "@/lib/db/client";
import { freshSealedListing } from "@/lib/db/freshness";
import { marketplaceSellers, retailerLabel } from "@/lib/retailer-location";
import locations from "@/lib/retailer-locations.json";
import { sealedLabel } from "./labels";
import { SealedProductTile } from "./SealedProductTile";
import { SealedSearchTracker } from "./SealedTracker";
export const dynamic = "force-dynamic";
type Search = { q?: string; category?: string; subtype?: string; set?: string; store?: string; state?: string; available?: string; preorder?: string; language?: string; edition?: string; min?: string; max?: string; sort?: string; page?: string };
export default async function SealedPage({ searchParams }: { searchParams: Promise<Search> }) {
  const params = await searchParams;
  const { q = "", category = "", subtype = "", set = "", store = "", state = "", available = "1", preorder = "include", language = "", edition = "", min = "", max = "", sort = "price" } = params;
  const states = ["ACT", "NSW", "NT", "QLD", "SA", "TAS", "VIC", "WA"];
  const selectedState = states.includes(state) ? state : "";
  const stateStores = locations.filter((location) => location.state === selectedState).map((location) => location.id);
  const stateSellers = Object.entries(marketplaceSellers).filter(([, id]) => stateStores.includes(id)).map(([id]) => id);
  const pageNumber = Math.min(1000, Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1));
  const languagePattern = ["English", "Japanese", "French", "German", "Spanish", "Italian", "Portuguese", "Korean", "Chinese"].includes(language) ? `(^|[^[:alpha:]])${language}([^[:alpha:]]|$)` : "";
  const editionPattern = edition === "collectors" ? "collector.?s? edition" : edition === "gift" ? "gift bundle" : "";
  const minimum = min.trim() && Number.isFinite(Number(min)) && Number(min) >= 0 ? Number(min) : null;
  const maximum = max.trim() && Number.isFinite(Number(max)) && Number(max) >= 0 ? Number(max) : null;
  const rows = await sql`SELECT p.id, p.name, p.set_name, p.set_code, p.category, p.subtype, p.release_date, p.booster_count,
    MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND (${freshSealedListing("l")})) AS cheapest,
    (SELECT MIN(w.price_aud) FROM sealed_listings w WHERE w.product_id = p.id AND w.in_stock = true AND (${freshSealedListing("w")})) AS wishlist_price,
    (array_agg(l.image_url ORDER BY l.price_aud) FILTER (WHERE l.in_stock = true AND l.image_url IS NOT NULL AND (${freshSealedListing("l")})))[1] AS image_url,
    COUNT(DISTINCT COALESCE(ms.linked_store_id, l.seller_id, l.store_id)) FILTER (WHERE l.in_stock = true AND (${freshSealedListing("l")})) AS stores,
    bool_or(l.preorder IS TRUE AND l.in_stock = true AND (${freshSealedListing("l")})) AS has_preorder
    FROM sealed_products p LEFT JOIN sealed_listings l ON l.product_id = p.id
      AND (${store} = '' OR l.store_id = ${store} OR EXISTS (SELECT 1 FROM marketplace_sellers m WHERE m.marketplace_store_id = l.store_id AND m.seller_id = l.seller_id AND m.linked_store_id = ${store}))
      AND (${preorder} <> 'exclude' OR l.preorder IS NOT TRUE)
      AND (${selectedState} = '' OR (l.store_id NOT IN ('game_locker', 'ebay_au') AND l.store_id = ANY(${stateStores}::text[])) OR (l.store_id = 'game_locker' AND l.seller_id::text = ANY(${stateSellers}::text[])))
    LEFT JOIN marketplace_sellers ms ON ms.marketplace_store_id = l.store_id AND ms.seller_id = l.seller_id
    WHERE p.name ILIKE ${`%${q}%`} AND (${category} = '' OR p.category = ${category})
      AND (${subtype} = '' OR p.subtype = ${subtype}) AND (${set} = '' OR p.set_code = ${set})
      AND (${languagePattern} = '' OR p.name ~* ${languagePattern}) AND (${editionPattern} = '' OR p.name ~* ${editionPattern})
    GROUP BY p.id HAVING (${selectedState} = '' OR COUNT(l.product_id) > 0)
      AND (${available} <> '1' OR COUNT(*) FILTER (WHERE l.in_stock = true AND (${freshSealedListing("l")})) > 0)
      AND (${minimum}::numeric IS NULL OR MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND (${freshSealedListing("l")})) >= ${minimum}::numeric)
      AND (${maximum}::numeric IS NULL OR MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND (${freshSealedListing("l")})) <= ${maximum}::numeric)
    ORDER BY CASE WHEN ${sort} = 'highest' THEN MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND (${freshSealedListing("l")})) END DESC NULLS LAST,
      CASE WHEN ${sort} = 'per_pack' AND p.booster_count > 0 THEN MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND (${freshSealedListing("l")})) / p.booster_count END ASC NULLS LAST,
      CASE WHEN ${sort} = 'release' THEN p.release_date END DESC NULLS LAST,
      CASE WHEN ${sort} = 'offers' THEN COUNT(DISTINCT COALESCE(ms.linked_store_id, l.seller_id, l.store_id)) FILTER (WHERE l.in_stock = true AND (${freshSealedListing("l")})) END DESC,
      CASE WHEN ${sort} = 'price' THEN MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND (${freshSealedListing("l")})) END ASC NULLS LAST,
      p.name LIMIT 101 OFFSET ${(pageNumber - 1) * 100}`;
  const hasMore = rows.length > 100;
  const pageRows = rows.slice(0, 100);
  const linkToPage = (page: number) => { const values = new URLSearchParams(); for (const [key, value] of Object.entries({ q, category, subtype, set, store, state: selectedState, available, preorder, language, edition, min, max, sort })) if (value) values.set(key, value); values.set("page", String(page)); return `/sealed?${values.toString()}`; };
  const [categories, subtypes, sets, stores] = await Promise.all([
    sql`SELECT DISTINCT category FROM sealed_products WHERE category IS NOT NULL ORDER BY category`,
    sql`SELECT DISTINCT subtype FROM sealed_products WHERE subtype IS NOT NULL ORDER BY subtype`,
    sql`SELECT DISTINCT set_code, set_name FROM sealed_products WHERE set_code IS NOT NULL ORDER BY set_name`,
    sql`SELECT DISTINCT s.id, s.name FROM stores s JOIN sealed_listings l ON l.store_id = s.id ORDER BY s.name`,
  ]);
  const selectClass = "min-w-0 w-full h-10 rounded-lg border border-subtle bg-muted px-3 text-sm text-cream";
  const selectedSetName = sets.find((x) => x.set_code === set)?.set_name ?? null;
  const hasActiveFilters = Boolean(
    q || set || category || subtype || store || selectedState || language || edition ||
    minimum != null || maximum != null || pageNumber > 1 || available !== "1" ||
    preorder !== "include" || sort !== "price",
  );
  const searchPayload = {
    results: pageRows.length,
    ...(hasMore ? { hasMore: true } : {}),
    ...(q ? { query: q } : {}),
    ...(set ? { set } : {}),
    ...(selectedSetName ? { setName: selectedSetName } : {}),
    ...(category ? { category } : {}),
    ...(subtype ? { subtype } : {}),
    ...(store ? { store } : {}),
    ...(selectedState ? { state: selectedState } : {}),
    ...(language ? { language } : {}),
    ...(edition ? { edition } : {}),
    ...(minimum != null ? { min: minimum } : {}),
    ...(maximum != null ? { max: maximum } : {}),
    ...(sort !== "price" ? { sort } : {}),
    ...(pageNumber > 1 ? { page: pageNumber } : {}),
  };
  return <div className="space-y-5"><SealedSearchTracker active={hasActiveFilters} payload={searchPayload} />
    <div className="flex justify-between items-center"><h1 className="text-2xl font-bold">Sealed products</h1><a href="/sealed/wishlist" className="text-accent">Sealed Want List</a></div>
    <form className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4" action="/sealed"><input className={selectClass} name="q" defaultValue={q} placeholder="Search products" aria-label="Search products"/>
      <select className={selectClass} name="set" defaultValue={set}><option value="">All sets</option>{sets.map((x) => <option key={x.set_code} value={x.set_code}>{x.set_name}</option>)}</select>
      <select className={selectClass} name="category" defaultValue={category}><option value="">All categories</option>{categories.map((c) => <option key={c.category} value={c.category}>{sealedLabel(c.category) ?? c.category}</option>)}</select>
      <select className={selectClass} name="subtype" defaultValue={subtype}><option value="">All subtypes</option>{subtypes.map((x) => <option key={x.subtype} value={x.subtype}>{sealedLabel(x.subtype) ?? x.subtype}</option>)}</select>
      <select className={selectClass} name="store" defaultValue={store}><option value="">All retailers</option>{stores.map((x) => <option key={x.id} value={x.id}>{retailerLabel(x.name, x.id)}</option>)}</select>
      <select className={selectClass} name="state" defaultValue={selectedState} aria-label="Retailer state"><option value="">All states</option>{states.map((value) => <option key={value} value={value}>{value}</option>)}</select>
      <select className={selectClass} name="language" defaultValue={language}><option value="">Any language (including unknown)</option>{["English", "Japanese", "French", "German", "Spanish", "Italian", "Portuguese", "Korean", "Chinese"].map((x) => <option key={x} value={x}>{x} explicitly named</option>)}</select>
      <select className={selectClass} name="edition" defaultValue={edition}><option value="">All editions</option><option value="collectors">Collector&apos;s Edition</option><option value="gift">Gift Bundle</option></select>
      <select className={selectClass} name="available" defaultValue={available}><option value="1">Available</option><option value="0">All products</option></select>
      <select className={selectClass} name="preorder" defaultValue={preorder}><option value="include">Include preorders</option><option value="exclude">Exclude identified preorders</option></select>
      <input className={selectClass} type="number" min="0" step="0.01" name="min" defaultValue={min} placeholder="Min price" aria-label="Minimum price"/><input className={selectClass} type="number" min="0" step="0.01" name="max" defaultValue={max} placeholder="Max price" aria-label="Maximum price"/>
      <select className={selectClass} name="sort" defaultValue={sort}><option value="price">Lowest price</option><option value="highest">Highest price</option><option value="per_pack">Lowest price per booster</option><option value="name">Name</option><option value="release">Release date</option><option value="offers">Most retailers</option></select><button className="h-10 rounded-lg bg-cta px-4 text-sm font-semibold text-white hover:bg-price">Search</button></form>
    {pageRows.length === 0 && <p>No products found.</p>}<div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">{pageRows.map((p) => <SealedProductTile key={p.id} product={p as Parameters<typeof SealedProductTile>[0]["product"]} />)}</div>
    <nav className="flex gap-4 items-center" aria-label="Search pages">{pageNumber > 1 && <a className="text-accent" href={linkToPage(pageNumber - 1)}>← Previous</a>}<span>Page {pageNumber}</span>{hasMore && <a className="text-accent" href={linkToPage(pageNumber + 1)}>Next →</a>}</nav>
  </div>;
}
