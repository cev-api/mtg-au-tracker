import { describe, expect, it } from "vitest";
import { retailerLabel } from "./retailer-location";

describe("retailer locations", () => {
  it("labels verified direct stores and preserves unknowns", () => {
    expect(retailerLabel("MTG Mate", "mtg_mate")).toBe("MTG Mate [QLD]");
    expect(retailerLabel("ManaCat", "manacat")).toBe("ManaCat [NSW]");
    expect(retailerLabel("CardBot", "cardbot")).toBe("CardBot");
  });
  it("labels only verified marketplace seller identities, not the marketplace's location", () => {
    expect(retailerLabel("Good Games Adelaide (via Game Locker)", "game_locker", "c21f5489-8956-46ab-9c43-2cde301845fe")).toBe("Good Games Adelaide [SA] (via Game Locker)");
    expect(retailerLabel("Good Games Adelaide (via Game Locker)", "game_locker")).toBe("Good Games Adelaide (via Game Locker)");
    expect(retailerLabel("Unknown Seller (via Game Locker)", "game_locker")).toBe("Unknown Seller (via Game Locker)");
    expect(retailerLabel("Good Games Adelaide", "ebay_au")).toBe("Good Games Adelaide");
  });
});
