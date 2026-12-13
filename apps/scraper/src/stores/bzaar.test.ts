import { describe, expect, it } from "vitest";
import { parseBzaarListing, type BzaarCard, type BzaarListing } from "./bzaar.js";
import { CardMatcher } from "../matching/card-matcher.js";

const card: BzaarCard = { bzaar_id: "5c208fd5-ee2e-4257-96f6-faa71171d229", scryfall_id: "06be8262-4636-4a2c-a0c8-de741cf45aed",
  name: "Sol Ring", set_name: "Doctor Who", set_code: "who", collector_number: "836", finish: "surge_foil" };
const listing: BzaarListing = { listing_id: "f2a1ab2e-155d-424c-a16d-138f323451ea", seller_id: "a839f8a0-0d75-4447-a7b5-293f15fd13ed",
  seller_name: "bootydoo", seller_state: "NSW", condition: "NM", finish: "surge_foil", language: "en", quantity: 1, price_cents: 2239, shipping_cents: 700 };
describe("Bzaar listings", () => {
  it("preserves printing, seller, variant, finish and actual listing shipping", () => {
    const offer = parseBzaarListing(card, listing);
    expect(offer).toMatchObject({ rawName: "Sol Ring", scryfallId: card.scryfall_id, sellerId: listing.seller_id, sellerName: "bootydoo",
      sourceVariantId: listing.listing_id, price: "22.39", shippingCost: "7.00", condition: "NM", finish: "foil", language: "en", requireExactLanguage: true });
    expect(offer?.sourceUrl).toContain("scryfall_id=06be8262-4636-4a2c-a0c8-de741cf45aed");
  });
  it("rejects uncertain origin, language, finish, condition and currency amounts", () => {
    for (const change of [{ seller_state: "NZ" }, { seller_state: "" }, { language: "" }, { finish: "foil" },
      { condition: "graded" }, { quantity: 0 }, { price_cents: 0 }, { shipping_cents: -1 }, { seller_id: "" }]) {
      expect(parseBzaarListing(card, { ...listing, ...change })).toBeNull();
    }
  });
  it("requires the confirmed Scryfall promo type for special finishes", () => {
    const c = { ...card, finish: "chocobo_track_foil" };
    expect(parseBzaarListing(c, { ...listing, finish: "chocobo_track_foil" })).toMatchObject({ finish: "foil", requiredPromoType: "chocobotrackfoil" });
    expect(parseBzaarListing({ ...card, finish: "unknown_foil" }, { ...listing, finish: "unknown_foil" })).toBeNull();
  });
  it("matches the observed chocobo foil only to the exact printing and treatment", () => {
    const c = { ...card, bzaar_id: "8742d16d-0bad-4ccc-9fd6-29946f529f28", scryfall_id: "af4481b1-43b0-43e6-a9ea-f4ec0a551e61",
      name: "Locke, Treasure Hunter", set_code: "fic", set_name: "Final Fantasy Commander", collector_number: "475", finish: "chocobo_track_foil" };
    const offer = parseBzaarListing(c, { ...listing, finish: c.finish })!;
    const matcher = new CardMatcher();
    matcher.buildForTesting([{ id: `${c.scryfall_id}_foil`, cardName: c.name, setCode: "fic", setName: c.set_name,
      collectorNumber: "475", language: "en", isFoil: true, finish: "foil", promoTypes: ["chocobotrackfoil"] }]);
    expect(matcher.match(offer, true).printingId).toBe(`${c.scryfall_id}_foil`);
    expect(matcher.match({ ...offer, requiredPromoType: "rainbowfoil" }, true).printingId).toBeNull();
  });
});
