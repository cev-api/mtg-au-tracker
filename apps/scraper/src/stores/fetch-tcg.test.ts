import { describe, expect, it, vi } from "vitest";
import * as pageState from "../lib/page-state.js";
import { PageRateLimiter } from "./gamelocker.js";
import { FetchTcgScraper, parseFetchPage } from "./fetch-tcg.js";

const url = "https://www.fetchtcg.com/cards/mtg_1/example";
function page(listingsData: unknown) {
  const card = { id: "mtg_1", gameId: "mtg", name: "Lightning Wolf", cardCode: "435",
    setDisplayName: "Innistrad: Double Feature", printFinishName: "normal", listingsData,
    pricingData: { AU: { tcgMarketPrice: 99 } } };
  return "<script>self.__next_f.push(" + JSON.stringify([1, "52:" + JSON.stringify([ { card } ]) + "\n"]) + ")</script>";
}

describe("Fetch TCG Australian listing floors", () => {
  const row = { minListedPrice: 1.25, totalListings: 3, currency: "AUD" };
  it("uses the live condition floor once and leaves copy count unknown", () => {
    const cards = parseFetchPage(page({ AU: { any: row, "raw-nm": row }, NZ: { "raw-nm": row } }), url);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ price: "1.25", condition: "NM", finish: "nonfoil", collectorNumber: "435" });
    expect(cards[0].inventoryQuantity).toBeUndefined();
  });
  it.each([null, { NZ: { "raw-nm": row } }, { AU: { "raw-nm": { ...row, totalListings: 0 } } }])(
    "ignores reference prices and unavailable offers", data => expect(parseFetchPage(page(data), url)).toEqual([]));
  it("preserves previous inventory on invalid evidence", () => {
    expect(() => parseFetchPage("", url)).toThrow();
    expect(() => parseFetchPage(page({ AU: { "raw-nm": { ...row, currency: "NZD" } } }), url)).toThrow();
  });
});

it("visits the entire due queue when it exceeds 500 pages", async () => {
  const base = "https://www.fetchtcg.com";
  const urls = Array.from({ length: 503 }, (_, i) => base + "/cards/mtg_" + i + "/example");
  const sitemap = (root: string, links: string[]) =>
    "<" + root + ">" + links.map(link => "<loc>" + link + "</loc>").join("") + "</" + root + ">";
  class FixtureScraper extends FetchTcgScraper {
    protected async fetchHtmlDirect(url: string) {
      if (url === base + "/sitemap.xml") return sitemap("sitemapindex", [base + "/sitemaps/cards-0.xml"]);
      if (url.endsWith(".xml")) return sitemap("urlset", urls);
      return page(null).replace("mtg_1", new URL(url).pathname.split("/")[2]);
    }
  }
  try {
    vi.spyOn(pageState, "loadTrackedPages").mockResolvedValue(new Map());
    vi.spyOn(pageState, "registerDiscoveredPages").mockResolvedValue();
    vi.spyOn(pageState, "selectDuePages").mockImplementation(async (_, limit) => ({
      pages: urls.slice(0, limit).map(url => ({ pageKey: url, pageUrl: url, offerCount: 0, lastVerifiedAt: null })),
      due: urls.length,
    }));
    vi.spyOn(PageRateLimiter.prototype, "take").mockResolvedValue();
    const scraper = new FixtureScraper();
    const offers = [];
    for await (const card of scraper.scrapeAll()) offers.push(card);
    expect(offers).toEqual([]);
    expect(scraper.crawlStats.targetsVerified).toBe(urls.length);
    expect(new Set(scraper.takePageObservations().map(row => row.pageKey))).toEqual(new Set(urls));
  } finally {
    vi.restoreAllMocks();
  }
});
