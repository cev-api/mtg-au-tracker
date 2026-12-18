"use client";
import { useEffect, useState } from "react";
import { HeartIcon } from "@/app/HeartIcon";

const KEY = "scrymarket-sealed-wishlist-v1";
type Item = { id: string; name: string; quantity: number; savedPrice?: number | null };
type Price = { id: string; cheapest: string | null; image_url: string | null; stale?: boolean | null };
function read(): Item[] {
  try { const value = JSON.parse(localStorage.getItem(KEY) ?? "[]"); return Array.isArray(value) ? value.filter((x) => typeof x.id === "string" && typeof x.name === "string" && Number.isInteger(x.quantity) && x.quantity > 0) : []; } catch { return []; }
}
function save(items: Item[]) { localStorage.setItem(KEY, JSON.stringify(items)); window.dispatchEvent(new Event("sealed-wishlist-change")); }
function useItems() {
  const [items, setItems] = useState<Item[]>([]);
  useEffect(() => { const update = () => setItems(read()); update(); window.addEventListener("sealed-wishlist-change", update); window.addEventListener("storage", update); return () => { window.removeEventListener("sealed-wishlist-change", update); window.removeEventListener("storage", update); }; }, []);
  return items;
}
export function WishlistButton({ id, name, price, detail = false }: { id: string; name: string; price?: number | null; detail?: boolean }) {
  const items = useItems();
  const selected = items.some((x) => x.id === id);
  const label = `${selected ? "Remove from" : "Add to"} Sealed Want List`;
  return <button type="button" aria-label={label} title={label} aria-pressed={selected} className={detail ? "w-11 h-11 shrink-0 rounded-full border border-subtle bg-surface text-cream shadow-lg flex items-center justify-center hover:text-price focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent" : "rounded border border-subtle px-2 py-1"} onClick={() => { const current = read(); save(current.some((x) => x.id === id) ? current.filter((x) => x.id !== id) : [...current, { id, name, quantity: 1, savedPrice: price ?? null }]); }}><HeartIcon filled={selected} size={detail ? 24 : 18} /></button>;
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
  return <div className="space-y-3">{items.length === 0 ? <p>Your Sealed Want List is empty.</p> : items.map((item) => {
    const row = prices[item.id];
    const current = row?.cheapest == null ? null : Number(row.cheapest);
    const baseline = typeof item.savedPrice === "number" && Number.isFinite(item.savedPrice) ? item.savedPrice : null;
    const delta = current != null && baseline != null ? Math.round((current - baseline) * 100) : null;
    return <div key={item.id} className="flex items-center gap-3 border-b border-subtle py-3">
      <a href={`/sealed/${encodeURIComponent(item.id)}`} className="flex h-20 w-16 shrink-0 items-center justify-center rounded bg-muted">{row?.image_url ? <img src={row.image_url} alt="" className="h-full w-full object-contain" /> : <span className="text-xs text-cream-dim">No image</span>}</a>
      <div className="min-w-0 flex-1"><a className="font-semibold hover:text-accent" href={`/sealed/${encodeURIComponent(item.id)}`}>{item.name}</a>
        <p className="text-sm text-cream-dim">{current != null ? (row?.stale ? `Last known from $${current.toFixed(2)}` : `Current from $${current.toFixed(2)}`) : "No current in-stock price"}{row?.stale && current != null && <span className="ml-1.5 rounded bg-amber-900/40 px-1.5 py-px text-[10px] text-amber-300">Unconfirmed</span>}</p>
        <p className="text-sm text-cream-dim">{baseline != null ? `When added: $${baseline.toFixed(2)}` : "No price recorded when added"}{delta != null && <span className={delta < 0 ? " ml-2 text-green-400" : delta > 0 ? " ml-2 text-red-400" : " ml-2"}>{delta === 0 ? "Unchanged" : `${delta < 0 ? "↓" : "↑"} $${(Math.abs(delta) / 100).toFixed(2)}`}</span>}</p>
      </div>
      <label className="text-sm">Qty <input aria-label={`Quantity for ${item.name}`} className="w-16 bg-muted p-1" type="number" min="1" value={item.quantity} onChange={(e) => { const quantity = Number(e.target.value); if (Number.isInteger(quantity) && quantity > 0) save(read().map((x) => x.id === item.id ? { ...x, quantity } : x)); }} /></label><WishlistButton id={item.id} name={item.name} />
    </div>;
  })}{items.length > 0 && <p>Estimated subtotal for available items: ${subtotal.toFixed(2)}. Stock quantities and shipping are not confirmed.{items.some((item) => prices[item.id]?.stale) ? " Some prices are last known and unconfirmed." : ""}</p>}</div>;
}
