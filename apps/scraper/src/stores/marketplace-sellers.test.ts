import { describe, expect, it } from "vitest";
import { STORE_REGISTRY } from "./stores.config.js";
import { VERIFIED_SELLER_LINKS, sellerLinksFor } from "./marketplace-sellers.config.js";

const byId = new Map(STORE_REGISTRY.map((s) => [s.id, s]));

describe("verified marketplace seller links", () => {
  it("points every link at stores that exist", () => {
    // A typo here is a foreign-key failure at scrape time, after the crawl has
    // already run. Catch it in CI instead.
    for (const link of VERIFIED_SELLER_LINKS) {
      expect(byId.has(link.marketplaceStoreId), `${link.marketplaceStoreId} is not a registered store`).toBe(true);
      expect(byId.has(link.linkedStoreId), `${link.linkedStoreId} is not a registered store`).toBe(true);
    }
  });

  it("never links a marketplace to itself, or to another marketplace", () => {
    for (const link of VERIFIED_SELLER_LINKS) {
      expect(link.linkedStoreId).not.toBe(link.marketplaceStoreId);
      expect(byId.get(link.linkedStoreId)?.marketplace).toBeFalsy();
    }
  });

  it("names the marketplace it belongs to as a marketplace", () => {
    for (const link of VERIFIED_SELLER_LINKS) {
      const store = byId.get(link.marketplaceStoreId);
      expect(store?.marketplace, `${link.marketplaceStoreId} must declare marketplace: true`).toBeTruthy();
    }
  });

  it("records two verification factors for every entry", () => {
    // The rule is name match *and* domain corroboration. An entry that cannot
    // name both is a guess and does not belong in this file.
    for (const link of VERIFIED_SELLER_LINKS) {
      expect(link.evidence).toMatch(/name match/i);
      expect(link.evidence).toMatch(/\.(com\.au|co\.nz|co|au|com|cc)/i);
    }
  });

  it("has one link per seller and no duplicate seller ids", () => {
    const keys = VERIFIED_SELLER_LINKS.map((l) => `${l.marketplaceStoreId}:${l.sellerId}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("does not equate a venue store with the national Good Games web store", () => {
    // They hold different stock and ship from different places, so a venue's
    // marketplace seller must never be suppressed by the national store.
    for (const link of VERIFIED_SELLER_LINKS) {
      if (/^Good Games /.test(link.sellerName)) {
        expect(link.linkedStoreId).not.toBe("good_games");
      }
    }
  });
});

describe("sellerLinksFor", () => {
  it("indexes only the requested marketplace", () => {
    const links = sellerLinksFor("game_locker");
    expect(links.size).toBeGreaterThan(0);
    expect(links.get("71310668-8be5-4bb0-972e-62146c51ecf8")?.linkedStoreId).toBe("turn_order_games");
    expect(sellerLinksFor("somewhere_else").size).toBe(0);
  });
});
