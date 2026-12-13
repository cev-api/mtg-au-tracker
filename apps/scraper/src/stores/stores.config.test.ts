import { describe, it, expect } from "vitest";
import { STORE_REGISTRY, shopifyStores, crystalCommerceStores, wooCommerceStores, sealedStores, storeBaseUrl } from "./stores.config.js";

describe("stores.config", () => {
  it("has unique store ids", () => {
    const ids = STORE_REGISTRY.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // run-store.ts builds its scraper from these lists without re-checking the DB gate,
  // so a disabled store leaking through here is a store scraped without permission.
  it("excludes disabled stores from the Shopify scraper list", () => {
    const disabled = new Set(STORE_REGISTRY.filter((s) => !s.scraperEnabled).map((s) => s.id));
    expect(disabled.size).toBeGreaterThan(0);
    for (const store of shopifyStores()) expect(disabled.has(store.id)).toBe(false);
  });

  it("excludes disabled stores from the CrystalCommerce scraper list", () => {
    const disabled = new Set(STORE_REGISTRY.filter((s) => !s.scraperEnabled).map((s) => s.id));
    for (const store of crystalCommerceStores()) expect(disabled.has(store.id)).toBe(false);
  });

  it("keeps every enabled platform store in its scraper list", () => {
    const listed = new Set([...shopifyStores(), ...crystalCommerceStores()].map((s) => s.id));
    const expected = STORE_REGISTRY.filter((s) => s.scraperEnabled && !s.singlesScrapingDisabled && (s.shopify ?? s.crystalCommerce));
    for (const store of expected) expect(listed.has(store.id)).toBe(true);
  });

  it("pauses Mayhem singles without disabling its store identity", () => {
    expect(STORE_REGISTRY.find((s) => s.id === "mayhem_collectables")).toMatchObject({ scraperEnabled: true, singlesScrapingDisabled: true });
    expect(shopifyStores().some((s) => s.id === "mayhem_collectables")).toBe(false);
  });

  it("schedules configured sealed sources independently of the singles gate", () => {
    expect(STORE_REGISTRY.find((s) => s.id === "vault_games")?.sealedShopify).toBeDefined();
    expect(sealedStores().some((s) => s.id === "vault_games")).toBe(true);
    expect(STORE_REGISTRY.find((s) => s.id === "mana_reserve")).toMatchObject({ scraperEnabled: true });
    expect(wooCommerceStores().some((s) => s.id === "mana_reserve")).toBe(true);
  });

});

describe("storeBaseUrl", () => {
  it("reads the registry, without a trailing slash", () => {
    expect(storeBaseUrl("grand_j_games")).toBe("https://grandjgames.com");
    expect(storeBaseUrl("cherry_collectables")).toBe("https://www.cherrycollectables.com.au");
  });

  it("throws for an unregistered store rather than building relative URLs", () => {
    expect(() => storeBaseUrl("no_such_store")).toThrow("no_such_store");
  });
});
