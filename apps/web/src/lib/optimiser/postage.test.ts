import { describe, expect, it } from "vitest";
import { buildProblem } from "./problem";
import { assemblePlan, buildResponse } from "./plan";
import { solve } from "./search";
import { line, offer, prefs, store } from "./test-fixtures";
import { listStores, listTotals } from "./want-list";
import { toWantListItem } from "../want-list-item";

const options = { maxOpen: Infinity, deadline: Infinity, exactMaxStores: 18 };
describe("unknown postage", () => {
  it("does not select unknown postage over a real delivered price", () => {
    const p = buildProblem([line("c")], new Map([["c", [offer("unknown", 1), offer("known", 300)]]]),
      [store("unknown", null), store("known", 200)], prefs());
    expect(solve(p, options).best.cents).toBe(500);
    expect(p.offers.map((o) => o.storeId)).toEqual(["known"]);
  });
  it("explains why offers with only unknown postage cannot be placed", () => {
    const p = buildProblem([line("c")], new Map([["c", [offer("unknown", 1)]]]), [store("unknown", null)], prefs());
    expect(p.unavailable[0].reason).toBe("unknown-postage");
  });
  it.each([0, 650])("honours an order override of %i cents at an unknown-rate store", (postage) => {
    const pp = prefs({ postageOverrides: { unknown: postage } });
    const stores = [store("unknown", null)];
    const listing = offer("unknown", 100);
    const p = buildProblem([line("c", { qty: 2 })], new Map([["c", [listing]]]), stores, pp);
    expect(solve(p, options).best.cents).toBe(200 + postage);
    expect(assemblePlan([{ line: line("c"), offer: listing, qty: 2 }], stores, pp, 2).totals.totalCents).toBe(200 + postage);
  });
  it("keeps explicitly free per-item postage eligible", () => {
    const p = buildProblem([line("c")], new Map([["c", [offer("ebay_au", 100, { shippingCents: 0 })]]]), [store("ebay_au", null)], prefs());
    expect(solve(p, options).best.cents).toBe(100);
    expect(p.unavailable).toEqual([]);
  });
  it("does not turn separate eBay deliveries into one flat order", () => {
    const p = buildProblem([line("c", { qty: 2 })], new Map([["c", [offer("ebay_au", 100, { shippingCents: 200 })]]]),
      [store("ebay_au", null)], prefs({ postageOverrides: { ebay_au: 0 } }));
    expect(solve(p, options).best.cents).toBe(600);
  });
  it("does not claim savings against an incomplete current total", () => {
    const listing = offer("unknown", 100);
    const lines = [line("c", { current: { ...listing, seenCents: 100 } })];
    const offers = new Map([["c", [listing, offer("known", 200)]]]);
    const p = buildProblem(lines, offers, [store("unknown", null), store("known", 0)], prefs());
    const res = buildResponse({ lines, offersByCard: offers, prefs: prefs(), problem: p, result: solve(p, options), alternatives: [] });
    expect(res.current.totals.postageUnknown).toBe(true);
    expect(res.savingsCents).toBeNull();
  });
  it("marks saved-list totals as incomplete until a rate is entered", () => {
    const item = toWantListItem({ ...offer("unknown", 100), priceAud: 1, shippingAud: null }, { cardId: "c", cardSlug: null, cardName: "C" }, { printingMode: "any" });
    expect(listTotals(listStores([item], () => null)).postageUnknown).toBe(true);
    expect(listTotals(listStores([item], () => 0)).postageUnknown).toBeUndefined();
  });
});
