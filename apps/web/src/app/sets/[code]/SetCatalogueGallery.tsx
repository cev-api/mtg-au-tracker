import { CardImage } from "@/app/CardImage";
import { SetSymbol } from "@/app/SetSymbol";
import type { CardNames } from "@/lib/card-names";
import type { SetCard } from "@/lib/set-catalog";
import type { WantListItem } from "@/lib/want-list-item";
import type { GalleryDensity } from "@/lib/set-catalogue-view";
import { fmtAUD } from "@/lib/utils";
import { variantBadgeWithFoil } from "@/lib/variant-utils";
import { CatalogueWishlistButton } from "./CatalogueWishlistButton";

type GalleryEntry = {
  card: SetCard;
  /** The entry's shown name and, for a reskin, the oracle name beneath it. */
  names: CardNames;
  href: string;
  imageUri: string | null;
  price: number | null;
  storeName: string | null;
  wishlistItem: WantListItem | null;
};

export function SetCatalogueGallery({ entries, filtered, density, setName, setCode }: {
  entries: GalleryEntry[]; filtered: boolean; density: GalleryDensity; setName: string; setCode: string;
}) {
  return (
    <ul aria-label="Set catalogue gallery" className={`grid ${density.grid} gap-x-2 gap-y-4 sm:gap-x-3 sm:gap-y-6`}>
      {entries.map(({ card, names, href, imageUri, price, storeName, wishlistItem }) => {
        const badge = wishlistItem && variantBadgeWithFoil(wishlistItem);
        return (
          <li key={card.collectorNumber} className="group flex min-w-0 flex-col rounded-lg border border-subtle bg-surface p-2 hover:border-accent-border">
            <a href={href} className="relative block overflow-hidden rounded-lg bg-muted focus-visible:outline-2 focus-visible:outline-accent">
              <CardImage uri={imageUri} alt={names.primary} foil={wishlistItem?.isFoil} sizes={density.sizes} className="block w-full" />
              {!imageUri && <span className="absolute inset-0 grid place-items-center px-1 text-center text-xs text-cream-dim">Artwork unavailable</span>}
            </a>
            <a href={href} className="mt-1.5 break-words text-xs font-medium leading-tight text-cream hover:text-accent-light sm:text-sm">
              {names.primary}
            </a>
            {names.secondary && (
              <span className="break-words text-[11px] leading-tight text-cream-dim">{names.secondary}</span>
            )}
            <div className="mt-1 flex min-w-0 items-center gap-1 text-[11px] text-cream-dim">
              <SetSymbol setCode={setCode} setName={setName} rarity={card.rarity} size={12} />
              <span className="truncate" title={setName}>{setName}</span><span className="shrink-0">#{card.collectorNumber}</span>
            </div>
            {badge && <span className="mt-1 w-fit rounded bg-muted px-1.5 py-px text-[10px] text-cream-dim">{badge}</span>}
            {/* Price and heart share a fixed row so a wrapping store name can't move the heart:
                the name wraps underneath instead of stretching the row it sits in. */}
            <div className="mt-auto pt-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-price tabular-nums">
                  {price !== null ? fmtAUD(price) : null}
                </span>
                <CatalogueWishlistButton item={wishlistItem} />
              </div>
              <a href={href} className="mt-0.5 block break-words text-xs leading-tight text-cream-dim [overflow-wrap:anywhere] hover:text-accent-light">
                {price !== null && storeName ? storeName : filtered ? "Unavailable here" : "No in-stock listing"}
              </a>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
