import { describe, expect, it } from "vitest";
import { compareListings, initialListingStock, preferFresh } from "./listing-stock";

describe("listing stock selection", () => {
  it("shows every offer once a printing is selected", () => {
    expect(initialListingStock(true)).toBe("all");
  });

  it("leaves the card-wide view on its remembered/default filter", () => {
    expect(initialListingStock(false)).toBeNull();
  });

  it("puts in-stock offers first without changing the price order inside a group", () => {
    const rows = [
      { name: "cheap-out", inStock: false, price: 10 },
      { name: "dear-in", inStock: true, price: 20 },
      { name: "cheap-in", inStock: true, price: 15 },
      { name: "dear-out", inStock: false, price: 30 },
    ];
    rows.sort((a, b) => compareListings(a, b, (x, y) => x.price - y.price));
    expect(rows.map((row) => row.name)).toEqual(["cheap-in", "dear-in", "cheap-out", "dear-out"]);
  });

  it("ranks unverified offers between current stock and delisted offers", () => {
    const rows = [
      { name: "out", inStock: false, stale: false, price: 1 },
      { name: "unverified-dear", inStock: true, stale: true, price: 90 },
      { name: "current-dear", inStock: true, stale: false, price: 80 },
      { name: "unverified-cheap", inStock: true, stale: true, price: 2 },
    ];
    rows.sort((a, b) => compareListings(a, b, (x, y) => x.price - y.price));
    expect(rows.map((row) => row.name)).toEqual(["current-dear", "unverified-cheap", "unverified-dear", "out"]);
  });
});

describe("freshness fallback", () => {
  it("uses only fresh observations when any exist", () => {
    const rows = [
      { id: "fresh", fresh: true },
      { id: "stale", fresh: false },
    ];
    expect(preferFresh(rows)).toEqual({ rows: [rows[0]], stale: false });
  });

  it("falls back to last-known observations and flags them stale when none are fresh", () => {
    const rows = [{ id: "stale", fresh: false }];
    expect(preferFresh(rows)).toEqual({ rows, stale: true });
  });

  it("does not flag stale for an empty result", () => {
    expect(preferFresh([])).toEqual({ rows: [], stale: false });
  });
});
