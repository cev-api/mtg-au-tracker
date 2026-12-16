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
  const { sort = "lowest" } = await searchParams;
  const [product] = await sql`SELECT * FROM sealed_products WHERE id = ${id}`;
  if (!product) notFound();
  const related = product.set_code ? await sql`SELECT p.id, p.name, p.set_name, p.set_code, p.category, p.subtype, p.booster_count,
    MIN(l.price_aud) AS cheapest, MIN(l.price_aud) AS wishlist_price,
    (array_agg(l.image_url ORDER BY l.price_aud) FILTER (WHERE l.image_url IS NOT NULL))[1] AS image_url,
    COUNT(DISTINCT COALESCE(ms.linked_store_id, l.seller_id, l.store_id)) AS stores,
    bool_or(l.preorder IS TRUE) AS has_preorder
    FROM sealed_products p JOIN sealed_listings l ON l.product_id = p.id AND l.in_stock = true AND (${freshSealedListing("l")})
    LEFT JOIN marketplace_sellers ms ON ms.marketplace_store_id = l.store_id AND ms.seller_id = l.seller_id
    WHERE p.set_code = ${product.set_code} AND p.id <> ${id}
    GROUP BY p.id ORDER BY MIN(l.price_aud), p.name LIMIT 12` : [];
  const offers = await sql`SELECT l.*, s.name AS store_name, s.sealed_shipping_aud, s.sealed_free_shipping_threshold_aud FROM sealed_listings l JOIN stores s ON s.id = l.store_id WHERE l.product_id = ${id} ORDER BY l.in_stock DESC NULLS LAST, CASE WHEN ${sort} = 'highest' THEN l.price_aud END DESC NULLS LAST, CASE WHEN ${sort} <> 'highest' THEN l.price_aud END ASC NULLS LAST`;
  const contents = contentsLines(product.contents);
  const image = offers.find((offer) => offer.image_url)?.image_url ?? null;
  // One window for the whole page, from the server's clock and configuration.
  const freshCutoff = Date.now() - SEALED_FRESHNESS_HOURS * 3_600_000;
  const isFresh = (offer: unknown) =>
    new Date(String((offer as { observed_at?: unknown }).observed_at)).getTime() >= freshCutoff;
  const fresh = offers.filter((offer) => offer.in_stock === true && offer.price_aud != null && isFresh(offer));
  const cheapest = fresh.reduce<typeof offers[number] | undefined>((best, offer) => !best || Number(offer.price_aud) < Number(best.price_aud) ? offer : best, undefined);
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
  }} /><a href="/sealed" className="inline-block text-accent">← Sealed products</a>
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
        {cheapest ? <p className="font-semibold">Cheapest ${Number(cheapest.price_aud).toFixed(2)} · {new Set(fresh.map((offer) => offer.store_id)).size} {fresh.length === 1 ? "retailer" : "retailers"}{Number(product.booster_count) > 1 ? ` · $${(Number(cheapest.price_aud) / product.booster_count).toFixed(2)} per booster` : ""}</p> : <p className="text-cream-dim">No current in-stock offer recorded.</p>}
        {contents.length > 0 && <section><h2 className="font-semibold">Product contents</h2><ul className="list-disc pl-5 text-sm text-cream-dim">{contents.map((line, index) => <li key={`${line}-${index}`}>{line}</li>)}</ul></section>}
      </div>
    </div>
    <div className="flex justify-between items-center gap-2"><h2 className="text-xl font-semibold">Retailer offers</h2><form><label className="text-sm">Sort by <select name="sort" defaultValue={sort} className="bg-muted p-2 rounded"><option value="lowest">Lowest price</option><option value="highest">Highest price</option></select></label> <button className="bg-muted p-2 rounded">Apply</button></form></div>{offers.length === 0 && <p>No matched retailer offers yet.</p>}<div>{offers.map((o) => <div className="flex flex-wrap items-center gap-3 py-3 border-b border-subtle" key={`${o.store_id}:${o.source_key}`}><StoreIcon storeId={o.store_id} name={o.store_name} /><div className="min-w-0 flex-1"><p>{o.seller_name ? <>{<RetailerName label={retailerLabel(o.seller_name, o.store_id, o.seller_id)} />} · {o.store_name}</> : <RetailerName label={retailerLabel(o.store_name, o.store_id)} />}</p><p className="text-sm text-cream-dim" title={`Checked ${checkedAt(o.observed_at)}`}><span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium ${isFresh(o) && o.in_stock === true ? "bg-green-900/50 text-green-400" : isFresh(o) && o.in_stock === false ? "bg-red-900/50 text-red-400" : "bg-muted text-cream-dim"}`}><span aria-hidden="true">●</span>{!isFresh(o) ? "Availability unconfirmed" : o.in_stock === true ? "In stock" : o.in_stock === false ? "Out of stock" : "Availability unknown"}</span>{o.preorder ? " · Preorder" : ""} · {shippingLabel(o)}</p></div>{o.original_price_aud != null && Number(o.original_price_aud) > Number(o.price_aud) && <del className="text-sm text-cream-dim">${Number(o.original_price_aud).toFixed(2)}</del>}<strong>${Number(o.price_aud).toFixed(2)}{Number(product.booster_count) > 1 ? ` · $${(Number(o.price_aud) / product.booster_count).toFixed(2)} / pack` : ""}</strong>{o.url && <SealedStoreLink className="text-accent" href={o.url} storeId={String(o.store_id)} product={String(product.name)} productId={String(product.id)} price={Number(o.price_aud)} />}</div>)}</div>
    {related.length > 0 && <section className="space-y-3"><h2 className="text-xl font-semibold">More sealed products from {setName ?? "this set"}</h2><div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">{related.map((item) => <SealedProductTile key={item.id} product={item as Parameters<typeof SealedProductTile>[0]["product"]} />)}</div><a href={`/sealed?set=${encodeURIComponent(product.set_code)}`} className="inline-block text-sm text-accent hover:underline">View all products from this set →</a></section>}
  </div>;
}
