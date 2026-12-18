"use client";
import { useEffect, useState } from "react";
import { HeartIcon } from "@/app/HeartIcon";

const KEY = "scrymarket-sealed-wishlist-v1";
type Item = { id: string; name: string; quantity: number; savedPrice?: number | null };
type Price = { id: string; cheapest: string | null; image_url: string | null; stale?: boolean | null };
function read(): Item[] {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter((x) => typeof x.id === "string" && typeof x.name === "string" && Number.isInteger(x.quantity) && x.quantity > 0)
      : [];
  } catch {
    return [];
  }
}
function save(items: Item[]) { localStorage.setItem(KEY, JSON.stringify(items)); window.dispatchEvent(new Event("sealed-wishlist-change")); }
function useItems() {
  const [items, setItems] = useState<Item[]>([]);
  useEffect(() => {
    const update = () => setItems(read());
    update();
    window.addEventListener("sealed-wishlist-change", update);
    window.addEventListener("storage", update);
    return () => { window.removeEventListener("sealed-wishlist-change", update); window.removeEventListener("storage", update); };
  }, []);
  return items;
}

export function WishlistButton({ id, name, price, detail = false }: { id: string; name: string; price?: number | null; detail?: boolean }) {
  const items = useItems();
  const selected = items.some((x) => x.id === id);
  const label = `${selected ? "Remove from" : "Add to"} Sealed Want List`;
  const shape = detail
    ? "flex h-11 w-11 shrink-0 items-center justify-center rounded-full border shadow-lg transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
    : "flex h-9 w-9 shrink-0 items-center justify-center rounded-full border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
  const tone = selected
    ? "border-accent/60 bg-accent/10 text-price"
    : detail ? "border-subtle bg-surface text-cream hover:text-price" : "border-subtle bg-muted/40 text-cream-dim hover:border-accent hover:text-price";
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={selected}
      className={`${shape} ${tone}`}
      onClick={() => {
        const current = read();
        save(current.some((x) => x.id === id) ? current.filter((x) => x.id !== id) : [...current, { id, name, quantity: 1, savedPrice: price ?? null }]);
      }}
    >
      <HeartIcon filled={selected} size={detail ? 24 : 18} />
    </button>
  );
}

export function WishlistView() {
  const items = useItems();
  const [prices, setPrices] = useState<Record<string, Price>>({});
  const ids = items.map((item) => item.id).join(",");
  useEffect(() => {
    if (!ids) { setPrices({}); return; }
    const controller = new AbortController();
    const chunks = ids.split(",").reduce<string[][]>((groups, id, index) => { if (index % 100 === 0) groups.push([]); groups[groups.length - 1].push(id); return groups; }, []);
    Promise.all(chunks.map((group) => fetch(`/api/sealed/wishlist?ids=${encodeURIComponent(group.join(","))}`, { signal: controller.signal }).then((r) => { if (!r.ok) throw new Error("Price lookup failed"); return r.json() as Promise<Price[]>; })))
      .then((groups) => setPrices(Object.fromEntries(groups.flat().map((row) => [row.id, row]))))
      .catch(() => { if (!controller.signal.aborted) setPrices({}); });
    return () => controller.abort();
  }, [ids]);
  const subtotal = items.reduce((sum, item) => sum + (Number(prices[item.id]?.cheapest) || 0) * item.quantity, 0);

  if (items.length === 0) {
    return (
      <div className="rounded-lg border border-subtle bg-surface px-6 py-10 text-center">
        <p className="text-cream">Your Sealed Want List is empty.</p>
        <p className="mt-1 text-sm text-cream-dim">
          <a href="/sealed" className="text-accent transition-colors hover:text-accent-light">Browse sealed products</a> and tap the heart to save something.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-subtle bg-surface px-3 py-2.5 text-sm text-cream-dim">
        Estimated subtotal for available items: <span className="font-semibold tabular-nums text-cream">${subtotal.toFixed(2)}</span>.
        Stock quantities and shipping are not confirmed.{items.some((item) => prices[item.id]?.stale) ? " Some prices are last known and unconfirmed." : ""}
      </div>
      <div className="overflow-hidden rounded-lg border border-subtle bg-surface">
        {items.map((item, index) => {
          const row = prices[item.id];
          const current = row?.cheapest == null ? null : Number(row.cheapest);
          const baseline = typeof item.savedPrice === "number" && Number.isFinite(item.savedPrice) ? item.savedPrice : null;
          const delta = current != null && baseline != null ? Math.round((current - baseline) * 100) : null;
          const href = `/sealed/${encodeURIComponent(item.id)}`;
          return (
            <div key={item.id} className={`flex gap-3 p-3 ${index > 0 ? "border-t border-subtle/60" : ""}`}>
              <a href={href} className="flex h-24 w-20 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-subtle bg-muted/40">
                {row?.image_url ? <img src={row.image_url} alt="" className="h-full w-full object-contain" /> : <span className="text-xs text-cream-dim">No image</span>}
              </a>
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <a className="font-semibold leading-snug text-cream transition-colors hover:text-accent-light" href={href}>{item.name}</a>
                    <p className="mt-0.5 text-sm text-cream-dim">
                      {current != null ? (row?.stale ? `Last known from $${current.toFixed(2)}` : `Current from $${current.toFixed(2)}`) : "No current in-stock price"}
                      {row?.stale && current != null && <span className="ml-1.5 rounded bg-amber-900/40 px-1.5 py-px text-[10px] text-amber-300">Unconfirmed</span>}
                    </p>
                    <p className="text-sm text-cream-dim">
                      {baseline != null ? `When added: $${baseline.toFixed(2)}` : "No price recorded when added"}
                      {delta != null && <span className={delta < 0 ? " ml-2 text-green-400" : delta > 0 ? " ml-2 text-red-400" : " ml-2"}>{delta === 0 ? "Unchanged" : `${delta < 0 ? "↓" : "↑"} $${(Math.abs(delta) / 100).toFixed(2)}`}</span>}
                    </p>
                  </div>
                  <WishlistButton id={item.id} name={item.name} />
                </div>
                <label className="flex w-fit items-center gap-2 text-xs text-cream-dim">
                  Quantity
                  <input
                    aria-label={`Quantity for ${item.name}`}
                    className="h-9 w-16 rounded-lg border border-subtle bg-muted px-2 text-sm text-cream focus:border-accent focus:outline-none"
                    type="number"
                    min="1"
                    inputMode="numeric"
                    value={item.quantity}
                    onChange={(e) => { const quantity = Number(e.target.value); if (Number.isInteger(quantity) && quantity > 0) save(read().map((x) => x.id === item.id ? { ...x, quantity } : x)); }}
                  />
                </label>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
