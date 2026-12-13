import { describe, expect, it } from "vitest";
import { parseCatalogueTitle } from "./catalogue.js";
import type { ShopifyProduct } from "../shopify-types.js";

const listing = (title: string, tags = ["English", "Near Mint"]): ShopifyProduct => ({
  id: 1, title, handle: "example", product_type: "Magic: The Gathering Singles", tags, options: [],
  variants: [{ id: 1, title: "Default Title", sku: "9415553", price: "81.50", available: true,
    option1: "Default Title", option2: null, option3: null, inventory_quantity: 0 }],
});
describe("Crystal Collectables singles titles", () => {
  it("reads the source printing and treatment", () => {
    expect(parseCatalogueTitle(listing("Orcish Bowmasters (Borderless) [HOC/19] 2026 Magic: The Gathering"), "crystal-collectables"))
      .toMatchObject({ cardName: "Orcish Bowmasters", setCode: "hoc", collectorNumber: "19", finishFromExactPrinting: true });
    expect(parseCatalogueTitle(listing("Sol Ring (Surge Foil) [TMC/59] 2026 Magic: The Gathering"), "crystal-collectables"))
      .toMatchObject({ cardName: "Sol Ring", setCode: "tmc", collectorNumber: "59", titleFinish: "foil" });
  });
  it("does not assume near mint or English from a default variant", () => {
    const title = "Lord of Extinction [2X2/244] 2022 Magic: The Gathering";
    expect(parseCatalogueTitle(listing(title, ["Japanese", "Near Mint"]), "crystal-collectables")).toBeNull();
    expect(parseCatalogueTitle(listing(title, ["English", "Lightly Played"]), "crystal-collectables")).toBeNull();
    expect(parseCatalogueTitle(listing(title, ["English", "Near Mint", "Lightly Played"]), "crystal-collectables")).toBeNull();
  });
});
