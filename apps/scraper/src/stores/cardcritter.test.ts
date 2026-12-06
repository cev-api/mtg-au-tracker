import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CardCritterScraper, parseCardCritterCatalogue, parseCardCritterProduct, cardCritterRobotsAllows } from "./cardcritter.js";
import { CardMatcher } from "../matching/card-matcher.js";
import { matchSourceCard } from "../matching/match-source-card.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const base = "https://cardcritter.com.au";
const productUrl = base + "/mtg/cards/ordinary-bear";
const ordinary = fixture("cardcritter-product-2.html");
const wrap = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const node = () => JSON.parse(/<script[^>]*>(.*?)<\/script>/s.exec(ordinary)![1])["@graph"][0];
const catalogue = (urls: string[], total = urls.length, next?: string) => wrap({ "@type": "CollectionPage", mainEntity: {
  "@type": "ItemList", numberOfItems: total, itemListElement: urls.map((url) => ({ "@type": "ListItem", url })),
} }) + (next ? `<a href="${next}" rel="next">Next</a>` : "");

describe("Card Critter public HTML", () => {
  it("reads graph-based catalogue discovery and follows page 2 rather than the last-page shortcut", () => {
    const result = parseCardCritterCatalogue(fixture("cardcritter-catalogue.html"), base + "/mtg?stock=1");
    expect(result.urls).toHaveLength(24);
    expect(result.total).toBe(2082);
    expect(result.next).toBe(base + "/mtg?page=2&stock=1");
  });
  it("deduplicates links and rejects missing, offsite or skipped catalogue data", () => {
    expect(parseCardCritterCatalogue(catalogue([productUrl, productUrl]), base + "/mtg?stock=1").urls).toEqual([productUrl]);
    expect(() => parseCardCritterCatalogue("<html>Oops</html>", base + "/mtg?stock=1")).toThrow("ItemList");
    expect(() => parseCardCritterCatalogue(catalogue(["https://example.com/mtg/cards/x"]), base + "/mtg?stock=1")).toThrow("Unexpected");
    expect(() => parseCardCritterCatalogue(catalogue([productUrl], 3, "/mtg?page=3&stock=1"), base + "/mtg?stock=1")).toThrow("pagination");
  });
  it("imports individual AUD offers, preserving copy IDs and finishes, never market or aggregate prices", () => {
    const offers = parseCardCritterProduct(ordinary, productUrl);
    expect(offers.map((o) => [o.price, o.finish, o.condition, o.inStock])).toEqual([
      ["0.30", "nonfoil", "NM", true], ["0.45", "foil", "NM", true],
    ]);
    expect(offers.map((o) => new URL(o.sourceUrl).searchParams.get("copy"))).toEqual(["1137", "1592"]);
    expect(offers.every((o) => o.setName === "The Hobbit" && o.collectorNumber === "133")).toBe(true);
    expect(offers.every((o) => o.language === undefined)).toBe(true);
  });
  it.each(["NM", "LP", "MP", "HP", "DMG"])("supports single Offer and %s condition", (condition) => {
    const p = node(); p.offers = { ...p.offers.offers[0], name: `Kaldheim Commander 80 · ${condition}` };
    expect(parseCardCritterProduct(wrap(p), productUrl)[0]).toMatchObject({ condition, setName: "Kaldheim Commander", collectorNumber: "80" });
  });
  it("keeps explicit Japanese etched copies and confirmed out-of-stock offers distinct", () => {
    const p = node(); p.offers.offers[1].name = "The Hobbit 133 · Etched Foil · Japanese · NM";
    p.offers.offers[1].availability = "https://schema.org/OutOfStock";
    expect(parseCardCritterProduct(wrap(p), productUrl)[1]).toMatchObject({ finish: "etched", language: "ja", inStock: false });
  });
  it("routes ambiguous printing metadata to review instead of a guessed printing", () => {
    const p = node(); p.offers.offers[0].name = "Unspecified set · Unknown finish · NM";
    expect(parseCardCritterProduct(wrap(p), productUrl)[0].unmatchedReason).toBeTruthy();
  });
  it("preserves separate sets and collector numbers on a shared card page", () => {
    const p = node(); p.offers.offers[1].name = "Kaldheim Commander 80 · LP";
    const rows = parseCardCritterProduct(wrap(p), productUrl);
    expect(rows.map((r) => [r.setName, r.collectorNumber, r.condition])).toEqual([["The Hobbit", "133", "NM"], ["Kaldheim Commander", "80", "LP"]]);
  });
  it("matches the two live Wood Elves printings to different references", () => {
    const m = new CardMatcher(); m.buildForTesting(JSON.parse(fixture("shopify-onboarding.json")).printings);
    const rows = parseCardCritterProduct(fixture("cardcritter-product-1.html"), base + "/mtg/cards/wood-elves");
    expect(rows.map((r) => [r.setName, r.collectorNumber])).toEqual([["The Hobbit", "142"], ["Kaldheim Commander", "80"]]);
    const ids = rows.map((r) => matchSourceCard(m, r, true).printingId);
    expect(ids.every(Boolean)).toBe(true); expect(new Set(ids).size).toBe(2);
  });
  it("routes conflicting finish/language labels to review", () => {
    const p = node(); p.offers.offers[0].name = "The Hobbit 133 · Foil · Nonfoil · NM";
    expect(parseCardCritterProduct(wrap(p), productUrl)[0].unmatchedReason).toBeTruthy();
  });
  it.each(["currency", "price", "availability", "copy", "aggregate-only"])("rejects unverified %s data", (field) => {
    const p = node(); const offer = p.offers.offers[0];
    if (field === "currency") offer.priceCurrency = "USD";
    if (field === "price") offer.price = "From $0.30";
    if (field === "availability") delete offer.availability;
    if (field === "copy") offer.url = productUrl;
    if (field === "aggregate-only") delete p.offers.offers;
    expect(() => parseCardCritterProduct(wrap(p), productUrl)).toThrow();
  });
  it("distinguishes confirmed sold-out inventory from malformed or missing JSON-LD", () => {
    const p = node(); p.offers.offers = []; p.offers.availability = "https://schema.org/OutOfStock";
    expect(parseCardCritterProduct(wrap(p), productUrl)).toEqual([]);
    expect(() => parseCardCritterProduct("<script type='application/ld+json'>{bad</script>", productUrl)).toThrow();
    expect(() => parseCardCritterProduct("<html>Temporarily unavailable</html>", productUrl)).toThrow();
  });
  it("obeys robots rules, including more-specific rules, and never needs the suggest API", () => {
    const robots = fixture("cardcritter-robots.txt");
    expect(cardCritterRobotsAllows(robots, "/mtg?stock=1")).toBe(true);
    expect(cardCritterRobotsAllows(robots, "/mtg/cards/ordinary-bear")).toBe(true);
    expect(cardCritterRobotsAllows(robots, "/api/products/suggest?q=bear")).toBe(false);
    expect(cardCritterRobotsAllows("User-agent: *\nAllow: /\nUser-agent: ScryMarket\nDisallow: /mtg", "/mtg")).toBe(false);
  });
});

class Replay extends CardCritterScraper {
  calls: string[] = [];
  constructor(private readonly pages: Record<string, string | Error>) { super(); }
  protected override async fetchHtmlDirect(url: string) {
    this.calls.push(url);
    const page = this.pages[url];
    if (!page) throw new Error(`Unexpected request: ${url}`);
    if (page instanceof Error) throw page;
    return page;
  }
}
const collect = async (scraper: Replay) => { const rows = []; for await (const row of scraper.scrapeAll()) rows.push(row); return rows; };
describe("Card Critter crawl completeness", () => {
  it("follows actual links, deduplicates cards, and makes no image or API requests", async () => {
    const scraper = new Replay({ [base + "/robots.txt"]: "User-agent: *\nAllow: /", [base + "/mtg?stock=1"]: catalogue([productUrl], 1), [productUrl]: ordinary });
    expect(await collect(scraper)).toHaveLength(2);
    expect(scraper.calls).toEqual([base + "/robots.txt", base + "/mtg?stock=1", productUrl]);
  });
  it("fails a partial crawl rather than declaring an empty successful inventory", async () => {
    const scraper = new Replay({ [base + "/robots.txt"]: "User-agent: *\nAllow: /", [base + "/mtg?stock=1"]: catalogue([productUrl], 2, "/mtg?page=2&stock=1"),
      [productUrl]: ordinary, [base + "/mtg?page=2&stock=1"]: new Error("HTTP 503") });
    await expect(collect(scraper)).rejects.toThrow("503");
    expect(scraper.confirmedEmpty).toBe(false);
  });
  it("accepts only explicitly confirmed empty catalogues", async () => {
    const scraper = new Replay({ [base + "/robots.txt"]: "User-agent: *\nAllow: /", [base + "/mtg?stock=1"]: catalogue([], 0) });
    expect(await collect(scraper)).toEqual([]); expect(scraper.confirmedEmpty).toBe(true);
  });
  it("rejects incomplete catalogue pagination even when the last page has no next link", async () => {
    const scraper = new Replay({ [base + "/robots.txt"]: "User-agent: *\nAllow: /", [base + "/mtg?stock=1"]: catalogue([productUrl], 2), [productUrl]: ordinary });
    await expect(collect(scraper)).rejects.toThrow("Incomplete catalogue");
  });
});
