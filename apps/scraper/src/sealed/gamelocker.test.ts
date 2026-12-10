import { describe, expect, it } from "vitest";
import { marketplaceOffers } from "./gamelocker.js";
import type { GameLockerItem } from "../stores/gamelocker.js";
const item = { catalogueId: "product", itemName: "Example Box", productType: "SEALED", isSingle: false, language: "English", isFoil: false, variant: "Normal", listings: [{ locationId: "seller", cardId: "offer", condition: "FS", isGraded: false, sellPrice: 100, available: 2, currency: "AUD" }] } as GameLockerItem;
const names = new Map([["seller", "Example retailer"]]);
describe("sealed marketplace attribution", () => {
  it("retains the seller identity and observed quantity", () => expect(marketplaceOffers(item, "https://example.com", [{id:"canonical",name:"Example Box"}], names)[0]).toMatchObject({ sellerId:"seller", sellerName:"Example retailer", inventoryQuantity:2, productId:"canonical" }));
  it("rejects opened, graded, foreign language, and unattributed offers", () => {
    for (const patch of [{ condition:"NM" }, { isGraded:true }, { currency:"USD" }]) expect(marketplaceOffers({ ...item, listings: [{ ...item.listings![0], ...patch }] }, "https://example.com", [{id:"canonical",name:"Example Box"}], names)).toEqual([]);
    expect(marketplaceOffers({ ...item, language:"Japanese" }, "https://example.com", [{id:"canonical",name:"Example Box"}], names)).toEqual([]);
    expect(marketplaceOffers(item, "https://example.com", [{id:"canonical",name:"Example Box"}], new Map())).toEqual([]);
  });
});
