import { describe, expect, it, vi } from "vitest";
import * as cheerio from "cheerio";
import { parseMagentoTitle, parseMagentoTile, MagentoScraper } from "./magento.js";

describe("Magento title parsing", () => {
  it("reads set, collector, name, rarity and finish from the title", () => {
    expect(parseMagentoTitle("Adventures in the Forgotten Realms - 1 - +2 Mace - Common")).toEqual({
      cardName: "+2 Mace", setName: "Adventures in the Forgotten Realms",
      collectorNumber: "1", finish: "nonfoil", rarity: "common",
    });
    expect(parseMagentoTitle("30th Anniversary Play Promos - 12 - Eternal Witness - Rare - Foil")).toEqual({
      cardName: "Eternal Witness", setName: "30th Anniversary Play Promos",
      collectorNumber: "12", finish: "foil", rarity: "rare",
    });
  });

  it("keeps a card name that contains a dash", () => {
    // Splitting from the right is what makes this work: the set is fixed at the
    // front and the collector is fixed at position 1.
    const parsed = parseMagentoTile;
    expect(parseMagentoTitle("Some Set - 42 - Fire - Ice - Rare")).toEqual({
      cardName: "Fire - Ice", setName: "Some Set", collectorNumber: "42", finish: "nonfoil", rarity: "rare",
    });
    expect(parsed).toBeTypeOf("function");
  });

  it("treats an explicit Non-Foil suffix as non-foil", () => {
    const parsed = parseMagentoTitle("Some Set - 7 - Card - Common - Non-Foil");
    expect(parsed?.finish).toBe("nonfoil");
    expect(parsed?.cardName).toBe("Card");
  });

  it("recognises etched as its own finish", () => {
    expect(parseMagentoTitle("Some Set - 7 - Card - Rare - Etched")?.finish).toBe("etched");
    expect(parseMagentoTitle("Some Set - 7 - Card - Rare - Etched Foil")?.finish).toBe("etched");
  });

  it("unpads collector numbers and keeps letter suffixes", () => {
    expect(parseMagentoTitle("Set - 007 - Card - Common")?.collectorNumber).toBe("7");
    expect(parseMagentoTitle("Set - 12a - Card - Common")?.collectorNumber).toBe("12a");
  });

  it("refuses anything that is not an identified single", () => {
    // Sealed product and accessories share the listing but not the shape; guessing
    // at them is how a booster box becomes a card price.
    expect(parseMagentoTitle("Magic The Gathering Booster Box")).toBeNull();
    expect(parseMagentoTitle("Set - Booster Box - Card - Common")).toBeNull();
    expect(parseMagentoTitle("Set - 12 - Card")).toBeNull();
  });
});

describe("Magento tile parsing", () => {
  const tile = (inner: string, cls = "product-item") => `<li class="${cls}">${inner}</li>`;

  it("builds an offer from the tile's link and data-price-amount", () => {
    const html = tile(`
      <a class="product-item-link" href="https://njcollectables.com.au/adventures-in-the-forgotten-realms-1-2-mace-common">
        Adventures in the Forgotten Realms - 1 - +2 Mace - Common
      </a>
      <span data-price-amount="0.5"></span>`);
    const card = parseMagentoTile(cheerio.load(html), cheerio.load(html)("li.product-item")[0]);
    expect(card).toMatchObject({
      rawName: "+2 Mace",
      setName: "Adventures in the Forgotten Realms",
      collectorNumber: "1",
      finish: "nonfoil",
      isFoil: false,
      price: "0.50",
      priceType: "sell",
      inStock: true,
      sourceUrl: "https://njcollectables.com.au/adventures-in-the-forgotten-realms-1-2-mace-common",
    });
  });

  it("marks an unavailable tile out of stock instead of dropping it", () => {
    const html = tile(`
      <a class="product-item-link" href="https://x.test/p">Set - 1 - Card - Common</a>
      <span data-price-amount="1.00"></span>`, "product-item unavailable");
    const $ = cheerio.load(html);
    expect(parseMagentoTile($, $("li.product-item")[0])?.inStock).toBe(false);
  });

  it("returns null for a tile with no price or no link", () => {
    const noPrice = `<li class="product-item"><a class="product-item-link" href="https://x.test/p">Set - 1 - Card - Common</a></li>`;
    const noLink = `<li class="product-item"><span data-price-amount="1"></span></li>`;
    for (const html of [noPrice, noLink]) {
      const $ = cheerio.load(html);
      expect(parseMagentoTile($, $("li.product-item")[0])).toBeNull();
    }
  });

  it("rejects a zero price rather than publishing a free card", () => {
    const html = tile(`<a class="product-item-link" href="https://x.test/p">Set - 1 - Card - Common</a><span data-price-amount="0"></span>`);
    const $ = cheerio.load(html);
    expect(parseMagentoTile($, $("li.product-item")[0])).toBeNull();
  });
});


it("retains unseen inventory when Magento reaches its page limit with a next link", async () => {
  const scraper = new MagentoScraper({ id: "test", baseUrl: "https://x.test", categoryPath: "mtg", maxPages: 1 });
  const fetch = vi.spyOn(scraper as any, "fetchHtmlDirect").mockResolvedValue(
    '<li class="product-item"><a class="product-item-link" href="https://x.test/p">Set - 1 - Card - Common</a><span data-price-amount="1"></span></li><a class="action next" href="?p=2">Next</a>');
  try {
    for await (const _ of scraper.scrapeAll()) { /* consume */ }
    expect(scraper.crawlComplete).toBe(false);
  } finally {
    fetch.mockRestore();
    await scraper.close();
  }
});
