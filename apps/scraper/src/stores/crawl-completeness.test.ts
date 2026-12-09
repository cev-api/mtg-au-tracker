import { describe, expect, it, vi } from "vitest";
import { MtgMateScraper } from "./mtgmate.js";
import { CrystalCommerceScraper } from "./crystalcommerce.js";
import { CardtasticScraper } from "./cardtastic.js";
import { GrandJGamesScraper } from "./grandjgames.js";

vi.mock("../lib/probe-cache.js", () => ({
  ProbeCache: class {
    async load() {}
    needsFullScan() {
      return true;
    }
    async save() {}
  },
}));
describe("adapter crawl-completeness signals", () => {
  it("marks a failed MTG Mate set incomplete", async () => {
    const scraper = new MtgMateScraper();
    Object.assign(scraper, {
      fetchPage: async () => "magic_sets/m11",
      fetchJson: async () => {
        throw new Error("offline");
      },
    });
    for await (const _ of scraper.scrapeAll()) {
      /* exhaust without network */
    }
    expect(scraper.crawlComplete).toBe(false);
  });
  it("marks failed and capped CrystalCommerce categories incomplete", async () => {
    const make = () =>
      new CrystalCommerceScraper({
        id: "test",
        baseUrl: "https://example.test",
        categoryPrefix: "magic_singles",
        maxPagesPerCategory: 1,
      });
    const failed = make();
    Object.assign(failed, { fetchWithRetry: async () => null });
    await (
      failed as unknown as {
        scrapeCategory: (c: { id: string; slug: string }) => Promise<unknown>;
      }
    ).scrapeCategory({ id: "1", slug: "magic_singles-test" });
    expect(failed.crawlComplete).toBe(false);
    const capped = make();
    Object.assign(capped, {
      fetchWithRetry: async () =>
        `<li class="product"><h4 class="name">Test</h4><div class="variants"><div class="variant-row"><span class="variant-description">NM-Mint, English</span><form class="add-to-cart-form" data-price="2.00"></form></div></div></li><a class="next_page">Next</a>`,
    });
    await (
      capped as unknown as {
        scrapeCategory: (c: { id: string; slug: string }) => Promise<unknown>;
      }
    ).scrapeCategory({ id: "1", slug: "magic_singles-test" });
    expect(capped.crawlComplete).toBe(false);
  });
  it("marks failed Cardtastic and Grand J pages incomplete", async () => {
    const cardtastic = new CardtasticScraper();
    Object.assign(cardtastic, {
      fetchHtml: async () => {
        throw new Error("offline");
      },
    });
    await (
      cardtastic as unknown as {
        scrapeSet: (s: { name: string; path: string }) => Promise<unknown>;
      }
    ).scrapeSet({ name: "Test", path: "test" });
    expect(cardtastic.crawlComplete).toBe(false);
    const grand = new GrandJGamesScraper();
    Object.assign(grand, {
      fetchHtml: async () => {
        throw new Error("offline");
      },
    });
    await (
      grand as unknown as { loadPage: (url: string) => Promise<unknown> }
    ).loadPage("https://example.test");
    expect(grand.crawlComplete).toBe(false);
  });
});
