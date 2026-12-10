import { describe, expect, it } from "vitest";
import { compareListings, initialListingStock } from "./listing-stock";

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
});
