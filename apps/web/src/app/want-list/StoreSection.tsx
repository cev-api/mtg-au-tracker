"use client";
import { RetailerName } from "@/app/RetailerName";

import { useState } from "react";
import { BuyLink, BUY_BUTTON_CLASS } from "@/app/BuyLink";
import { useWantList, type WantListItem } from "@/app/WantListContext";
import { cardHref, fmtAUD, fmtCents, plural } from "@/lib/utils";
import { cardNames } from "@/lib/card-names";
import { CardThumb } from "@/app/CardThumb";
import { track } from "@/lib/analytics";
import { variantBadgeWithFoil } from "@/lib/variant-utils";
import { MAX_CARD_QTY } from "@/lib/config";
import { itemQty, totalQty, type PlannedFlags, type StoreGroup } from "@/lib/optimiser/want-list";
import { EditablePostageRow } from "./EditablePostageRow";
import { useCardHover } from "@/app/CardPreview";
import { PrintingPicker } from "./PrintingPicker";
import { CardMana } from "@/app/CardMana";
import type { PrintingDetail } from "./usePrintingNames";
import { retailerLabel } from "@/lib/retailer-location";
import { addedPrice } from "@/lib/want-list-item";

/** What the last optimise changed about a card, as small warning chips. */
function Flags({ item, planned }: { item: WantListItem; planned: PlannedFlags }) {
  const chips: string[] = [];
  const f = planned.flags;
  if (f.printingChanged) chips.push("different printing");
  if (f.conditionChanged && !f.conditionUnknown) chips.push(`${planned.prevCondition ?? "?"} → ${item.condition}`);
  if (f.conditionUnknown) chips.push("condition not stated");
  if (f.stockUnconfirmed) chips.push(`stock for ${itemQty(item)} not confirmed`);
  return chips.map((c) => (
    <span key={c} className="rounded border border-amber-500/40 px-1.5 py-px text-[11px] text-amber-300">{c}</span>
  ));
}

/**
 * One card on the list, at the listing it's bought from. The controls edit what
 * the user wants (qty, printing mode); Optimise then finds where to buy it.
 */
function CardRow({ item, planned, printedName, detail, currentPrice }: { item: WantListItem; planned?: PlannedFlags; printedName?: string; detail?: PrintingDetail; currentPrice?: number | null }) {
  const { updateItem, removeItem } = useWantList();
  const hover = useCardHover()(item.imageUri, item.isFoil);
  const qty = itemQty(item);
  const badge = variantBadgeWithFoil(item);
  const href = cardHref(item.cardSlug, item.cardId, { printing: item.printingId });
  const names = cardNames(item.cardName, printedName);
  const baseline = addedPrice(item);
  const shown = currentPrice ?? item.priceAud;
  const deltaCents = currentPrice != null && baseline != null ? Math.round((currentPrice - baseline) * 100) : null;

  function remove() {
    removeItem(item.id);
    track("want-list-edit", { action: "remove", source: "want-list" });
  }

  return (
    <li className="flex gap-3 border-b border-subtle/60 px-3 py-2.5 last:border-0">
      <a href={href} aria-label={`View ${item.cardName} printing`} className="shrink-0" {...hover}><CardThumb uri={item.imageUri} foil={item.isFoil} className="w-9 object-cover" /></a>

      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <a href={href} className="font-medium text-cream hover:text-accent" {...hover}>
              {names.primary}
            </a>
            {detail && <> <CardMana manaCost={detail.manaCost} /></>}
            {names.secondary && <span className="block text-xs text-cream-dim">{names.secondary}</span>}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-cream-dim">
              <span className="sm:hidden">{item.setName}</span>
              {badge && <span className="text-accent-light">{badge}</span>}
              {item.condition && <span>{item.condition}</span>}
              {planned && <Flags item={item} planned={planned} />}
            </div>
          </div>
          <div className="shrink-0 text-right">
            <div className={`text-sm font-semibold whitespace-nowrap ${currentPrice === null ? "text-cream-dim" : "text-price"}`}>
              {!item.storeId ? "Unpriced" : currentPrice === null ? `Last seen ${fmtAUD(item.priceAud * qty)}` : fmtAUD(shown * qty)}
            </div>
            {qty > 1 && item.storeId && <div className="text-[11px] text-cream-dim whitespace-nowrap">{fmtAUD(shown)} each</div>}
            {item.storeId && baseline != null && (
              <div className="text-[11px] text-cream-dim whitespace-nowrap">
                Added {fmtAUD(baseline)}
                {currentPrice === null ? " · no current price" : deltaCents != null && deltaCents !== 0 ? (
                  <span className={deltaCents < 0 ? " text-green-400" : " text-red-400"}>{` · ${deltaCents < 0 ? "↓" : "↑"} ${fmtAUD(Math.abs(deltaCents) / 100)}`}</span>
                ) : currentPrice != null ? " · unchanged" : null}
              </div>
            )}
          </div>
        </div>

        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <PrintingPicker item={item} />

          <div className="flex items-center rounded-lg border border-subtle text-sm" role="group" aria-label={`Quantity of ${item.cardName}`}>
            <button
              onClick={() => qty > 1 ? updateItem(item.id, { qty: qty - 1 }) : remove()}
              aria-label={qty > 1 ? `One fewer ${item.cardName}` : `Remove ${item.cardName}`}
              className="px-3 py-2 sm:px-2.5 sm:py-0.5 text-cream-dim hover:text-cream"
            >
              −
            </button>
            <span className="w-6 text-center text-cream">{qty}</span>
            <button
              onClick={() => updateItem(item.id, { qty: Math.min(qty + 1, MAX_CARD_QTY) })}
              disabled={qty >= MAX_CARD_QTY}
              aria-label={`One more ${item.cardName}`}
              className="px-3 py-2 sm:px-2.5 sm:py-0.5 text-cream-dim hover:text-cream disabled:opacity-40"
            >
              +
            </button>
          </div>

          <span className="flex-1" />
          {item.url && (
            <BuyLink
              href={item.url}
              storeId={item.storeId}
              card={item.cardName}
              price={currentPrice ?? item.priceAud}
              source="want-list"
              printingId={item.printingId}
              className={BUY_BUTTON_CLASS}
            />
          )}
          <button
            onClick={remove}
            aria-label={`Remove ${item.cardName}`}
            title={`Remove ${item.cardName}`}
            className="flex h-8 w-8 items-center justify-center rounded-md border border-subtle bg-muted text-cream-dim transition-colors hover:border-red-400/50 hover:bg-red-900/20 hover:text-red-400 focus-visible:outline-2 focus-visible:outline-accent"
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3" /></svg>
          </button>
        </div>
      </div>
    </li>
  );
}

/**
 * A store on the list: what's bought there, its postage, and a way to drop it.
 * `planned` holds what the last optimise changed, by item id. The total carries
 * `~` while the store's postage is an estimate rather than the plan's.
 */
export function StoreSection({
  store,
  planned,
  onExclude,
  printingNames,
  printingDetails,
  currentPrices,
}: {
  store: StoreGroup;
  planned: Map<string, PlannedFlags> | null;
  onExclude: () => void;
  /** Printed names for reskinned printings, keyed by printing id. */
  printingNames: Record<string, string>;
  printingDetails: Record<string, PrintingDetail>;
  currentPrices: Record<string, number | null>;
}) {
  const { storeShippingOverrides, setStoreShipping } = useWantList();
  const [collapsed, setCollapsed] = useState(false);
  const copies = totalQty(store.items);

  return (
    <section className="rounded-lg border border-subtle bg-surface" aria-label={store.storeName}>
      <button
        onClick={() => setCollapsed((c) => !c)}
        aria-expanded={!collapsed}
        className={`flex w-full items-baseline justify-between gap-2 bg-cream-muted px-3 py-2.5 text-left hover:bg-muted transition-colors ${
          collapsed ? "rounded-lg" : "rounded-t-lg border-b border-subtle"
        }`}
      >
        <h3 className="font-semibold text-cream">{<RetailerName label={retailerLabel(store.storeName, store.storeId)} />}</h3>
        <span className="shrink-0 text-sm text-cream-dim">
          {plural(copies, "card")}
          {" · "}<span className="font-semibold text-price">{store.postageUnknown ? "≥" : store.estimated ? "~" : ""}{store.storeId ? fmtCents(store.subtotalCents + store.postageCents) : "Unpriced"}</span>
          <span className="ml-2 text-xs opacity-60" aria-hidden>{collapsed ? "▶" : "▼"}</span>
        </span>
      </button>

      {!collapsed && (
        <>
          <ul>
            {store.items.map((item) => <CardRow key={item.id} item={item} planned={planned?.get(item.id)}
              printedName={printingNames[item.printingId]} detail={printingDetails[item.printingId]}
              currentPrice={currentPrices[item.id]} />)}
          </ul>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-subtle bg-cream-muted/50 px-3 py-2 rounded-b-lg text-xs">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-cream-dim">
              {!store.storeId ? <span>Find an available offer with Optimise</span> : store.postageUnknown ? (
                store.kind === "per-item" ? <span>Postage unknown — check each seller</span> :
                  <EditablePostageRow amount={null} isOverride={false} onSave={(amt) => setStoreShipping(store.storeId, amt)} />
              ) : store.kind === "per-item" ? (
                <span>Postage {fmtCents(store.postageCents)} (each listing ships separately)</span>
              ) : store.postageWaived ? (
                <span className="text-green-400">Free postage at this order size</span>
              ) : (
                <EditablePostageRow
                  amount={store.postageCents / 100}
                  isOverride={store.storeId in storeShippingOverrides}
                  onSave={(amt) => setStoreShipping(store.storeId, amt)}
                />
              )}
              {store.freeShippingGapCents !== null && (
                <span>Spend {fmtCents(store.freeShippingGapCents)} more here for free postage</span>
              )}
            </div>
            <button onClick={onExclude} className="text-cream-dim hover:text-red-400 transition-colors">
              {store.kind === "per-item" ? `Don’t use ${store.storeName}` : "Don’t use this store"}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
