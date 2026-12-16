import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({ queries: [] as { query: string; values: unknown[] }[], active: 0, peak: 0 }));
const catalogue = ["Teferi, Hero of Dominaria", "Lim-Dûl's Vault", "Fire // Ice", "Sol Ring"];
vi.mock("@/lib/db", () => ({ default: async (parts: TemplateStringsArray, ...values: unknown[]) => {
  const query = parts.join("?");
  state.queries.push({ query, values });
  if (query.includes("lower(name)")) {
    const names = values[0] as string[];
    return catalogue.filter((name) => names.includes(name.toLowerCase())).map((name, i) => ({ id: name, name }));
  }
  state.active++; state.peak = Math.max(state.peak, state.active);
  await new Promise((resolve) => setTimeout(resolve, 1));
  state.active--;
  const name = catalogue.find((name) => values.includes(name)) ?? "Sol Ring";
  return [{ card_id: name, card_name: name, card_slug: "card", image_uri: null, printing_id: "printing", set_name: "Set", set_code: "set", rarity: "rare", is_foil: false, store_id: "store", store_name: "Store", price_aud: "5.00", shipping_aud: null, condition: "NM", url: "https://shop.example/product" }];
} }));
vi.mock("@/lib/api-helpers", () => ({ withApiGuard: (req: unknown, _limit: unknown, _context: unknown, run: (r: unknown) => unknown) => run(req) }));
vi.mock("@/lib/db/freshness", () => ({ freshListing: () => "fresh" }));
import { POST } from "./route";

const post = (body: unknown) => POST(new NextRequest("https://mtgmarket.net/api/cards/bulk-lookup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
beforeEach(() => { state.queries.length = 0; state.active = 0; state.peak = 0; });
afterEach(() => vi.restoreAllMocks());

describe("bounded literal bulk lookup", () => {
  it("resolves wildcard-only input against the catalogue without querying listings", async () => {
    const response = await post({ names: ["%", "_"] });
    expect(response.status).toBe(200);
    expect((await response.json()).results.every((r: { cardId: string | null }) => r.cardId === null)).toBe(true);
    expect(state.queries).toHaveLength(1);
    expect(state.queries[0].query).not.toContain("ILIKE");
  });
  it("preserves punctuation, accents, split names and case-insensitive imports", async () => {
    const names = catalogue.slice(0, 3);
    const response = await post({ names });
    expect((await response.json()).results.map((r: { cardName: string }) => r.cardName)).toEqual(names);
  });
  it("shares repeated lookups while preserving each line's name and quantity", async () => {
    const response = await post({ cards: [{ name: "Sol Ring", qty: 2 }, { name: "sol ring", qty: 3 }] });
    expect((await response.json()).results.map((r: { qty: number }) => r.qty)).toEqual([2, 3]);
    expect(state.queries.filter((q) => q.query.includes("card_listings"))).toHaveLength(1);
  });
  it("bounds listing query concurrency", async () => {
    await post({ names: catalogue });
    expect(state.peak).toBeLessThanOrEqual(2);
  });
  it.each([null, { cards: [null] }, { cards: [{ name: 123 }] }, { cards: [{ name: "a\u0000b" }] }, { cards: [{ name: "a".repeat(301) }] }, { names: Array(201).fill("Sol Ring") }])("rejects malformed or oversized input", async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(state.queries).toHaveLength(0);
  });
});
