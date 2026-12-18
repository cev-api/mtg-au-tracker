import { RetailerName } from "@/app/RetailerName";
import sql from "@/lib/db/client";
import { retailerLabel } from "@/lib/retailer-location";
import { notFound } from "next/navigation";
import { SetSymbol } from "@/app/SetSymbol";
import { SealedImage } from "../SealedImage";
import { StoreIcon } from "../StoreIcon";
import { sealedLabel, sealedSubtypeLabel } from "../labels";
import { WishlistButton } from "../Wishlist";
import { SEALED_FRESHNESS_HOURS } from "@/lib/config";
import { freshSealedListing } from "@/lib/db/freshness";
import { SealedProductTile } from "../SealedProductTile";
import { SealedProductViewTracker, SealedStoreLink } from "../SealedTracker";
export const dynamic = "force-dynamic";
function contentsLines(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const lines: string[] = [];
  for (const entries of Object.values(value)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || typeof entry.name !== "string") continue;
      lines.push(`${typeof entry.count === "number" ? `${entry.count} × ` : ""}${entry.name}`);
    }
  }
  return lines;
}
/** Published flat rates only; a threshold can make the rate free without a base rate known. */
function shippingLabel(offer: Record<string, unknown>): string {
  const source = offer.source_data;
  if (source && typeof source === "object" && !Array.isArray(source) && "fulfillment" in source && source.fulfillment === "pickup_only") {
    return "Pickup only when last checked";
  }
  const price = Number(offer.price_aud);
  const flat = offer.sealed_shipping_aud == null ? null : Number(offer.sealed_shipping_aud);
  const threshold = offer.sealed_free_shipping_threshold_aud == null ? null : Number(offer.sealed_free_shipping_threshold_aud);
  const shipping = threshold != null && price >= threshold ? 0 : flat;
  if (shipping === 0) return "Free shipping";
  if (shipping == null) return "Shipping calculated at checkout";
  return `Shipping $${shipping.toFixed(2)} · $${(price + shipping).toFixed(2)} delivered`;
}
function checkedAt(value: Date | string): string {
  return new Date(value).toLocaleString("en-AU", { timeZone: "Australia/Brisbane" });
}
export default async function SealedProductPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ sort?: string }> }) {
  const { id } = await params;
  const { sort: rawSort = "lowest" } = await searchParams;
  const sort = rawSort === "highest" ? "highest" : "lowest";
  const [product] = await sql`SELECT * FROM sealed_products WHERE id = ${id}`;
  if (!product) notFound();
  type RelatedRow = {
    id: string; name: string; set_name: string | null; set_code: string | null; category: string | null;
    subtype: string | null; booster_count: number | null; price_aud: string | null; in_stock: boolean | null;
    image_url: string | null; preorder: boolean | null; retailer_key: string; fresh: boolean | null;
  };
  const relatedRows = product.set_code ? await sql<RelatedRow[]>`
    SELECT p.id, p.name, p.set_name, p.set_code, p.category, p.subtype, p.booster_count,
      l.price_aud, l.in_stock, l.image_url, l.preorder,
      COALESCE(ms.linked_store_id, l.seller_id, l.store_id) AS retailer_key,
      (${freshSealedListing("l")}) AS fresh
    FROM sealed_products p JOIN sealed_listings l ON l.product_id = p.id
    LEFT JOIN marketplace_sellers ms ON ms.marketplace_store_id = l.store_id AND ms.seller_id = l.seller_id
    WHERE p.set_code = ${product.set_code} AND p.id <> ${id}
  ` : [];
  const relatedGroups = new Map<string, RelatedRow[]>();
  for (const row of relatedRows) relatedGroups.set(row.id, [...(relatedGroups.get(row.id) ?? []), row]);
  const related = [...relatedGroups.values()].flatMap((rows) => {
    const hasFresh = rows.some((row) => row.fresh === true);
    const usable = rows.filter((row) => row.in_stock === true && (hasFresh ? row.fresh === true : row.fresh !== true));
    if (usable.length === 0) return [];
    const prices = usable.map((row) => Number(row.price_aud)).filter(Number.isFinite);
    if (prices.length === 0) return [];
    const first = rows[0];
    const image = [...usable].filter((row) => row.image_url).sort((a, b) => Number(a.price_aud) - Number(b.price_aud))[0]?.image_url ?? null;
    return [{
      id: first.id, name: first.name, set_name: first.set_name, set_code: first.set_code,
      category: first.category, subtype: first.subtype, booster_count: first.booster_count,
      cheapest: String(Math.min(...prices)), wishlist_price: String(Math.min(...prices)), image_url: image,
      stores: new Set(usable.map((row) => row.retailer_key)).size,
      has_preorder: usable.some((row) => row.preorder === true),
      stale: !hasFresh,
    }];
  }).sort((a, b) => Number(a.cheapest) - Number(b.cheapest) || a.name.localeCompare(b.name)).slice(0, 12);
  const offers = await sql`SELECT l.*, s.name AS store_name, s.sealed_shipping_aud, s.sealed_free_shipping_threshold_aud FROM sealed_listings l JOIN stores s ON s.id = l.store_id WHERE l.product_id = ${id} ORDER BY l.in_stock DESC NULLS LAST, CASE WHEN ${sort} = 'highest' THEN l.price_aud END DESC NULLS LAST, CASE WHEN ${sort} <> 'highest' THEN l.price_aud END ASC NULLS LAST`;
  const contents = contentsLines(product.contents);
  const image = offers.find((offer) => offer.image_url)?.image_url ?? null;
  // One window for the whole page, from the server's clock and configuration.
  const freshCutoff = Date.now() - SEALED_FRESHNESS_HOURS * 3_600_000;
  const isFresh = (offer: unknown) =>
    new Date(String((offer as { observed_at?: unknown }).observed_at)).getTime() >= freshCutoff;
  const hasFreshOffers = offers.some((offer) => isFresh(offer));
  const usableOffers = hasFreshOffers ? offers.filter((offer) => isFresh(offer)) : offers;
  const fresh = usableOffers.filter((offer) => offer.in_stock === true && offer.price_aud != null);
  const cheapest = fresh.reduce<typeof offers[number] | undefined>((best, offer) => !best || Number(offer.price_aud) < Number(best.price_aud) ? offer : best, undefined);
  const stale = offers.length > 0 && !hasFreshOffers;
  const category = sealedLabel(product.category);
  const subtype = sealedSubtypeLabel(product.subtype, product.category, product.set_name);
  const setName = product.set_name as string | null;
  return <div className="space-y-6"><SealedProductViewTracker payload={{
    productId: String(product.id),
    product: String(product.name),
    ...(product.set_code ? { set: String(product.set_code) } : {}),
    ...(setName ? { setName } : {}),
    ...(category ? { category } : {}),
    ...(subtype ? { subtype } : {}),
  }} /><a href="/sealed" className="inline-flex w-fit items-center text-sm text-accent transition-colors hover:text-accent-light">← Sealed products</a>
    <div className="flex flex-col gap-6 rounded-xl border border-subtle bg-surface/40 p-4 sm:flex-row sm:items-start sm:p-5">
      {image && <SealedImage src={image} alt={product.name} />}
      <div className="min-w-0 flex-1 space-y-3">
        <div className="flex items-start gap-3"><h1 className="flex-1 text-2xl font-bold">{product.name}</h1><WishlistButton id={product.id} name={product.name} price={cheapest ? Number(cheapest.price_aud) : null} detail /></div>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-cream-dim">
          {product.set_code ? <a href={`/sets/${product.set_code}`} className="inline-flex items-center gap-2 hover:text-accent" title={`Browse ${setName ?? "this set"} on MTGMarket`}><span aria-hidden="true"><SetSymbol setCode={product.set_code} setName={setName ?? String(product.set_code)} rarity="common" size={16} /></span><span>{setName ?? product.set_code}</span></a> : setName ? <span>{setName}</span> : null}
          {category && <><span aria-hidden="true">·</span><span>{category}</span></>}
          {subtype && <><span aria-hidden="true">·</span><span>{subtype}</span></>}
        </p>
        {product.booster_count ? <p className="text-sm text-cream-dim">{product.booster_count} booster packs</p> : null}
        {stale && <p role="status" className="rounded-lg border border-amber-700/40 bg-amber-900/20 px-3 py-2 text-sm text-amber-200">Price data for this product hasn&rsquo;t refreshed recently. Showing the last-known offers; availability is unconfirmed.</p>}
        {cheapest ? <p className="font-semibold">{stale ? "Last known cheapest" : "Cheapest"} ${Number(cheapest.price_aud).toFixed(2)} · {new Set(fresh.map((offer) => offer.store_id)).size} {fresh.length === 1 ? "retailer" : "retailers"}{Number(product.booster_count) > 1 ? ` · $${(Number(cheapest.price_aud) / product.booster_count).toFixed(2)} per booster` : ""}</p> : <p className="text-cream-dim">No current in-stock offer recorded.</p>}
        {contents.length > 0 && <section><h2 className="font-semibold">Product contents</h2><ul className="list-disc pl-5 text-sm text-cream-dim">{contents.map((line, index) => <li key={`${line}-${index}`}>{line}</li>)}</ul></section>}
      </div>
    </div>
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-semibold">Retailer offers</h2>
        <div className="flex items-center gap-0.5 rounded-lg border border-subtle bg-muted p-0.5" role="group" aria-label="Sort offers">
          {[{ value: "lowest", label: "Lowest price" }, { value: "highest", label: "Highest price" }].map((option) => (
            <a
              key={option.value}
              href={option.value === "highest" ? `/sealed/${encodeURIComponent(id)}?sort=highest` : `/sealed/${encodeURIComponent(id)}`}
              aria-current={sort === option.value ? "true" : undefined}
              className={`rounded px-2.5 py-1.5 text-xs transition-colors ${sort === option.value ? "bg-surface text-cream shadow-sm" : "text-cream-dim/70 hover:text-cream-dim"}`}
            >
              {option.label}
            </a>
          ))}
        </div>
      </div>
      {offers.length === 0 && <p className="text-cream-dim">No matched retailer offers yet.</p>}
      <div>
        {offers.map((o) => (
          <div className="flex items-start gap-3 border-b border-subtle py-3.5" key={`${o.store_id}:${o.source_key}`}>
            <span className="mt-0.5 shrink-0"><StoreIcon storeId={o.store_id} name={o.store_name} /></span>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <p className="min-w-0 break-words text-cream">
                  {o.seller_name ? <>{<RetailerName label={retailerLabel(o.seller_name, o.store_id, o.seller_id)} />} · {o.store_name}</> : <RetailerName label={retailerLabel(o.store_name, o.store_id)} />}
                </p>
                <div className="flex shrink-0 items-baseline gap-2">
                  {o.original_price_aud != null && Number(o.original_price_aud) > Number(o.price_aud) && <del className="text-sm text-cream-dim">${Number(o.original_price_aud).toFixed(2)}</del>}
                  <strong className="tabular-nums">${Number(o.price_aud).toFixed(2)}{Number(product.booster_count) > 1 ? ` · $${(Number(o.price_aud) / product.booster_count).toFixed(2)} / pack` : ""}</strong>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                <p className="text-sm text-cream-dim" title={`Checked ${checkedAt(o.observed_at)}`}>
                  <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 font-medium ${isFresh(o) && o.in_stock === true ? "bg-green-900/50 text-green-400" : isFresh(o) && o.in_stock === false ? "bg-red-900/50 text-red-400" : "bg-muted text-cream-dim"}`}>
                    <span aria-hidden="true">●</span>{!isFresh(o) ? "Availability unconfirmed" : o.in_stock === true ? "In stock" : o.in_stock === false ? "Out of stock" : "Availability unknown"}
                  </span>
                  {o.preorder ? " · Preorder" : ""} · {shippingLabel(o)}
                </p>
                {o.url && <SealedStoreLink className="shrink-0 text-sm text-accent transition-colors hover:text-accent-light" href={o.url} storeId={String(o.store_id)} product={String(product.name)} productId={String(product.id)} price={Number(o.price_aud)} />}
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
    {related.length > 0 && <section className="space-y-3"><h2 className="text-xl font-semibold">More sealed products from {setName ?? "this set"}</h2><div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">{related.map((item) => <SealedProductTile key={item.id} product={item as Parameters<typeof SealedProductTile>[0]["product"]} />)}</div><a href={`/sealed?set=${encodeURIComponent(product.set_code)}`} className="inline-block text-sm text-accent hover:underline">View all products from this set →</a></section>}
  </div>;
}
