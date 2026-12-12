import { SetSymbol } from "@/app/SetSymbol";
import sql from "@/lib/db/client";
import { retailerLabel } from "@/lib/retailer-location";
import { sealedLabel, sealedSubtypeLabel } from "./labels";
import { WishlistButton } from "./Wishlist";
export const dynamic = "force-dynamic";
type Search = { q?: string; category?: string; subtype?: string; set?: string; store?: string; available?: string; preorder?: string; language?: string; edition?: string; min?: string; max?: string; sort?: string; page?: string };
export default async function SealedPage({ searchParams }: { searchParams: Promise<Search> }) {
  const params = await searchParams;
  const { q = "", category = "", subtype = "", set = "", store = "", available = "1", preorder = "include", language = "", edition = "", min = "", max = "", sort = "price" } = params;
  const pageNumber = Math.min(1000, Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1));
  const languagePattern = ["English", "Japanese", "French", "German", "Spanish", "Italian", "Portuguese", "Korean", "Chinese"].includes(language) ? `(^|[^[:alpha:]])${language}([^[:alpha:]]|$)` : "";
  const editionPattern = edition === "collectors" ? "collector.?s? edition" : edition === "gift" ? "gift bundle" : "";
  const minimum = min.trim() && Number.isFinite(Number(min)) && Number(min) >= 0 ? Number(min) : null;
  const maximum = max.trim() && Number.isFinite(Number(max)) && Number(max) >= 0 ? Number(max) : null;
  const rows = await sql`SELECT p.id, p.name, p.set_name, p.set_code, p.category, p.subtype, p.release_date, p.booster_count,
    MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND l.observed_at >= now() - interval '48 hours') AS cheapest,
    (SELECT MIN(w.price_aud) FROM sealed_listings w WHERE w.product_id = p.id AND w.in_stock = true AND w.observed_at >= now() - interval '48 hours') AS wishlist_price,
    (array_agg(l.image_url ORDER BY l.price_aud) FILTER (WHERE l.in_stock = true AND l.image_url IS NOT NULL AND l.observed_at >= now() - interval '48 hours'))[1] AS image_url,
    COUNT(DISTINCT COALESCE(ms.linked_store_id, l.seller_id, l.store_id)) FILTER (WHERE l.in_stock = true AND l.observed_at >= now() - interval '48 hours') AS stores,
    bool_or(l.preorder IS TRUE AND l.in_stock = true AND l.observed_at >= now() - interval '48 hours') AS has_preorder
    FROM sealed_products p LEFT JOIN sealed_listings l ON l.product_id = p.id
      AND (${store} = '' OR l.store_id = ${store} OR EXISTS (SELECT 1 FROM marketplace_sellers m WHERE m.marketplace_store_id = l.store_id AND m.seller_id = l.seller_id AND m.linked_store_id = ${store}))
      AND (${preorder} <> 'exclude' OR l.preorder IS NOT TRUE)
    LEFT JOIN marketplace_sellers ms ON ms.marketplace_store_id = l.store_id AND ms.seller_id = l.seller_id
    WHERE p.name ILIKE ${`%${q}%`} AND (${category} = '' OR p.category = ${category})
      AND (${subtype} = '' OR p.subtype = ${subtype}) AND (${set} = '' OR p.set_code = ${set})
      AND (${languagePattern} = '' OR p.name ~* ${languagePattern}) AND (${editionPattern} = '' OR p.name ~* ${editionPattern})
    GROUP BY p.id HAVING (${available} <> '1' OR COUNT(*) FILTER (WHERE l.in_stock = true AND l.observed_at >= now() - interval '48 hours') > 0)
      AND (${minimum}::numeric IS NULL OR MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND l.observed_at >= now() - interval '48 hours') >= ${minimum}::numeric)
      AND (${maximum}::numeric IS NULL OR MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND l.observed_at >= now() - interval '48 hours') <= ${maximum}::numeric)
    ORDER BY CASE WHEN ${sort} = 'highest' THEN MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND l.observed_at >= now() - interval '48 hours') END DESC NULLS LAST,
      CASE WHEN ${sort} = 'per_pack' AND p.booster_count > 0 THEN MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND l.observed_at >= now() - interval '48 hours') / p.booster_count END ASC NULLS LAST,
      CASE WHEN ${sort} = 'release' THEN p.release_date END DESC NULLS LAST,
      CASE WHEN ${sort} = 'offers' THEN COUNT(DISTINCT COALESCE(ms.linked_store_id, l.seller_id, l.store_id)) FILTER (WHERE l.in_stock = true AND l.observed_at >= now() - interval '48 hours') END DESC,
      CASE WHEN ${sort} = 'price' THEN MIN(l.price_aud) FILTER (WHERE l.in_stock = true AND l.observed_at >= now() - interval '48 hours') END ASC NULLS LAST,
      p.name LIMIT 101 OFFSET ${(pageNumber - 1) * 100}`;
  const hasMore = rows.length > 100;
  const pageRows = rows.slice(0, 100);
  const linkToPage = (page: number) => { const values = new URLSearchParams(); for (const [key, value] of Object.entries({ q, category, subtype, set, store, available, preorder, language, edition, min, max, sort })) if (value) values.set(key, value); values.set("page", String(page)); return `/sealed?${values.toString()}`; };
  const [categories, subtypes, sets, stores] = await Promise.all([
    sql`SELECT DISTINCT category FROM sealed_products WHERE category IS NOT NULL ORDER BY category`,
    sql`SELECT DISTINCT subtype FROM sealed_products WHERE subtype IS NOT NULL ORDER BY subtype`,
    sql`SELECT DISTINCT set_code, set_name FROM sealed_products WHERE set_code IS NOT NULL ORDER BY set_name`,
    sql`SELECT DISTINCT s.id, s.name FROM stores s JOIN sealed_listings l ON l.store_id = s.id ORDER BY s.name`,
  ]);
  const selectClass = "bg-muted p-2 rounded";
  return <div className="space-y-5"><div className="flex justify-between items-center"><h1 className="text-2xl font-bold">Sealed products</h1><a href="/sealed/wishlist" className="text-accent">Sealed wishlist</a></div>
    <form className="flex flex-wrap gap-2" action="/sealed"><input className={selectClass} name="q" defaultValue={q} placeholder="Search products"/>
      <select className={selectClass} name="set" defaultValue={set}><option value="">All sets</option>{sets.map((x) => <option key={x.set_code} value={x.set_code}>{x.set_name}</option>)}</select>
      <select className={selectClass} name="category" defaultValue={category}><option value="">All categories</option>{categories.map((c) => <option key={c.category} value={c.category}>{sealedLabel(c.category) ?? c.category}</option>)}</select>
      <select className={selectClass} name="subtype" defaultValue={subtype}><option value="">All subtypes</option>{subtypes.map((x) => <option key={x.subtype} value={x.subtype}>{sealedLabel(x.subtype) ?? x.subtype}</option>)}</select>
      <select className={selectClass} name="store" defaultValue={store}><option value="">All retailers</option>{stores.map((x) => <option key={x.id} value={x.id}>{retailerLabel(x.name, x.id)}</option>)}</select>
      <select className={selectClass} name="language" defaultValue={language}><option value="">Any language (including unknown)</option>{["English", "Japanese", "French", "German", "Spanish", "Italian", "Portuguese", "Korean", "Chinese"].map((x) => <option key={x} value={x}>{x} explicitly named</option>)}</select>
      <select className={selectClass} name="edition" defaultValue={edition}><option value="">All editions</option><option value="collectors">Collector&apos;s Edition</option><option value="gift">Gift Bundle</option></select>
      <select className={selectClass} name="available" defaultValue={available}><option value="1">Available</option><option value="0">All products</option></select>
      <select className={selectClass} name="preorder" defaultValue={preorder}><option value="include">Include preorders</option><option value="exclude">Exclude identified preorders</option></select>
      <input className={`${selectClass} w-28`} type="number" min="0" step="0.01" name="min" defaultValue={min} placeholder="Min price"/><input className={`${selectClass} w-28`} type="number" min="0" step="0.01" name="max" defaultValue={max} placeholder="Max price"/>
      <select className={selectClass} name="sort" defaultValue={sort}><option value="price">Lowest price</option><option value="highest">Highest price</option><option value="per_pack">Lowest price per booster</option><option value="name">Name</option><option value="release">Release date</option><option value="offers">Most retailers</option></select><button className="bg-muted px-4 rounded">Search</button></form>
    {pageRows.length === 0 && <p>No products found.</p>}<div className="space-y-2">{pageRows.map((p) => {
      const categoryLabel = sealedLabel(p.category);
      const subtypeLabel = sealedSubtypeLabel(p.subtype, p.category, p.set_name);
      return <div key={p.id} className="flex gap-3 items-center border-b border-subtle py-3">
        {p.image_url && <img src={p.image_url} alt="" className="h-20 w-16 shrink-0 object-contain" />}
        <div className="min-w-0 flex-1">
          <a className="font-semibold hover:text-accent" href={`/sealed/${p.id}`}>{p.name}</a>
          <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-cream-dim">
            {p.set_code ? <a className="inline-flex items-center gap-1.5 hover:text-accent" href={`/sets/${p.set_code}`} title={`Browse ${p.set_name ?? p.set_code} on Scrymarket`}><span aria-hidden="true"><SetSymbol setCode={p.set_code} setName={p.set_name ?? p.set_code} rarity="common" size={13} /></span>{p.set_name ?? p.set_code}</a> : p.set_name}
            {categoryLabel && <><span aria-hidden="true">·</span><span>{categoryLabel}</span></>}
            {subtypeLabel && <><span aria-hidden="true">·</span><span>{subtypeLabel}</span></>}
          </p>
        </div>
        <div className="text-right">{p.cheapest == null ? "Unavailable" : `From $${Number(p.cheapest).toFixed(2)}`}<p className="text-xs text-cream-dim">{p.stores} retailers{p.has_preorder ? " · Preorder available" : ""}{Number(p.booster_count) > 1 && p.cheapest != null ? ` · ${p.booster_count} packs · $${(Number(p.cheapest) / p.booster_count).toFixed(2)} / pack` : ""}</p></div>
        <WishlistButton id={p.id} name={p.name} price={p.wishlist_price == null ? null : Number(p.wishlist_price)}/>
      </div>;
    })}</div>
    <nav className="flex gap-4 items-center" aria-label="Search pages">{pageNumber > 1 && <a className="text-accent" href={linkToPage(pageNumber - 1)}>← Previous</a>}<span>Page {pageNumber}</span>{hasMore && <a className="text-accent" href={linkToPage(pageNumber + 1)}>Next →</a>}</nav>
  </div>;
}
