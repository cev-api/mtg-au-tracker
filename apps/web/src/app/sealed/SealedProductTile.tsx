import { SetSymbol } from "@/app/SetSymbol";
import { sealedLabel, sealedSubtypeLabel } from "./labels";
import { WishlistButton } from "./Wishlist";

type Product = { id: string; name: string; set_code: string | null; set_name: string | null; category: string | null; subtype: string | null; image_url: string | null; cheapest: string | null; wishlist_price: string | null; stores: number | string; has_preorder: boolean | null; booster_count: number | null; stale?: boolean | null };

export function SealedProductTile({ product: p }: { product: Product }) {
  const category = sealedLabel(p.category);
  const subtype = sealedSubtypeLabel(p.subtype, p.category, p.set_name);
  return <article className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-subtle bg-surface transition-colors hover:border-accent">
    <a href={`/sealed/${encodeURIComponent(p.id)}`} className="flex h-44 items-center justify-center bg-muted/30 p-3 sm:h-52" aria-label={`View ${p.name}`}>
      {p.image_url ? <img src={p.image_url} alt="" loading="lazy" className="h-full w-full object-contain" /> : <span className="text-xs text-cream-dim">No image available</span>}
    </a>
    <div className="flex flex-1 flex-col gap-2 p-3">
      <a href={`/sealed/${encodeURIComponent(p.id)}`} className="font-semibold leading-snug hover:text-accent-light">{p.name}</a>
      <p className="text-xs text-cream-dim">{p.set_code && <SetSymbol setCode={p.set_code} setName={p.set_name ?? p.set_code} rarity="common" size={12} />} {p.set_name}{category && ` · ${category}`}{subtype && ` · ${subtype}`}</p>
      <div className="mt-auto flex items-end justify-between gap-2"><div><p className="font-semibold text-price">{p.cheapest == null ? "Unavailable" : `${p.stale ? "Last known from" : "From"} $${Number(p.cheapest).toFixed(2)}`}</p><p className="text-xs text-cream-dim">{p.stale ? <span className="mr-1 rounded bg-amber-900/40 px-1.5 py-px text-amber-300">Unconfirmed</span> : null}{p.stores} retailers{p.has_preorder ? " · Preorder available" : ""}{Number(p.booster_count) > 1 && p.cheapest != null ? ` · $${(Number(p.cheapest) / Number(p.booster_count)).toFixed(2)} / pack` : ""}</p></div><WishlistButton id={p.id} name={p.name} price={p.cheapest != null ? Number(p.cheapest) : (p.wishlist_price != null ? Number(p.wishlist_price) : null)} /></div>
    </div>
  </article>;
}
