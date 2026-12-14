import { describe, expect, it } from "vitest";
import { addedPrice, findWantedItem, toWantListItem } from "./want-list-item.js";

function saved(printingMode: "any" | "exact") {
  return toWantListItem({ printingId: "foil-alt", storeId: "old-store", storeName: "Old store", priceAud: 5,
    url: "https://old.example/card", setName: "Set", setCode: "set", rarity: "rare", isFoil: true,
    shippingAud: null, condition: "NM", imageUri: null },
    { cardId: "card", cardSlug: "card", cardName: "Card" }, { printingMode });
}

describe("want-list add price", () => {
  it("records the price when added and keeps it when the listing moves", () => {
    const item = saved("any");
    expect(item.addedPriceAud).toBe(5);
    const moved = toWantListItem({
      printingId: "foil-alt", storeId: "new-store", storeName: "New store", priceAud: 3,
      url: "https://new.example/card", setName: "Set", setCode: "set", rarity: "rare", isFoil: true,
      shippingAud: null, condition: "NM", imageUri: null,
    }, item, { printingMode: "any", addedPriceAud: item.addedPriceAud });
    expect(moved.priceAud).toBe(3);
    expect(moved.addedPriceAud).toBe(5);
  });

  it("falls back to the saved listing price on legacy items", () => {
    const legacy = { ...saved("any"), addedPriceAud: undefined };
    expect(addedPrice(legacy)).toBe(legacy.priceAud);
  });
});

describe("want-list indicators", () => {
  it("recognizes an exact printing across stores and on the general card page", () => {
    const item = saved("exact");
    expect(findWantedItem([item], "card", "foil-alt")).toBe(item);
    expect(findWantedItem([item], "card")).toBe(item);
    expect(findWantedItem([item], "card", "standard")).toBeUndefined();
    expect(findWantedItem([item], "other-card", "foil-alt")).toBeUndefined();
  });
  it("recognizes any-printing wants on all variants, including legacy saved items", () => {
    const item = saved("any");
    expect(findWantedItem([item], "card", "standard")).toBe(item);
    const legacy = { ...item, printingMode: undefined };
    expect(findWantedItem([legacy], "card", "standard")).toBe(legacy);
  });
});
