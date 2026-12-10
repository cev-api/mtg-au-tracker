import { afterEach, describe, expect, it, vi } from "vitest";
import { ChallengeDetectedError, RetryableHttpError } from "./base-scraper.js";

const pageState = vi.hoisted(() => ({
  tracked: new Map<string, string>(),
  due: [] as { pageKey: string; pageUrl: string; lastVerifiedAt: Date | null; offerCount: number }[],
  registered: [] as { pageKey: string; pageUrl: string }[],
}));
vi.mock("../lib/page-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/page-state.js")>()),
  loadTrackedPages: async () => pageState.tracked,
  registerDiscoveredPages: async (_store: string, pages: { pageKey: string; pageUrl: string }[]) => {
    pageState.registered.push(...pages);
  },
  selectDuePages: async () => ({ pages: pageState.due, due: pageState.due.length }),
  persistPageObservations: async () => undefined,
  // These read the database; the crawl only uses them for reporting, so a stable
  // empty answer keeps the unit test offline.
  verificationAges: async () => ({ overdue: 0, oldestHours: null }),
  classificationDistribution: async () => ({ counts: {}, overdue: 0, known: 2 }),
  applyDemandPriority: async () => 0,
}));

vi.mock("../lib/db.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/db.js")>()),
  db: { execute: async () => [] },
}));
import {
  collectorOf,
  isEligibleItem,
  PageRateLimiter,
  GameLockerScraper,
  readCatalogueItems,
  readSellers,
  scryfallSetName,
  toCards,
  type GameLockerItem,
  type GameLockerListing,
} from "./gamelocker.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const URL = "https://gamelocker.co/cards/magic-the-gathering/the-lost-caverns-of-ixalan/braided-net/";

/** Build one RSC flight chunk. `double` reproduces the twice-encoded entries. */
function chunk(payload: unknown, double = false): string {
  const text = JSON.stringify(payload);
  const body = double ? text.replace(/\\/g, "\\\\").replace(/"/g, '\\"') : text;
  return `<script>self.__next_f.push(${JSON.stringify([1, body])})</script>`;
}

function page(...scripts: string[]): string {
  return `<html><body>${scripts.join("")}</body></html>`;
}

function listing(overrides: Partial<GameLockerListing> = {}): GameLockerListing {
  return {
    locationId: "277d1bfc-57bc-49a9-a57b-c4a468a3418a",
    cardId: "a8641f31-4531-4884-99e2-d4359057126a",
    condition: "NM",
    isGraded: false,
    sellPrice: 0.5,
    available: 1,
    currency: "AUD",
    ...overrides,
  };
}

function item(overrides: Partial<GameLockerItem> = {}): GameLockerItem {
  return {
    catalogueId: "000398f3-948a-4a15-97d8-dc8e7d8a9233",
    itemName: "Braided Net // Braided Quipu",
    setName: "The Lost Caverns of Ixalan",
    cardNumber: "47/291",
    variant: "Normal",
    language: "English",
    productType: "SINGLES",
    isSingle: true,
    isFoil: false,
    ...overrides,
  };
}

describe("Game Locker collector numbers", () => {
  it("takes the collector number before the slash and rejects tokens", () => {
    expect(collectorOf("47/291")).toBe("47");
    expect(collectorOf("040/252")).toBe("40");
    expect(collectorOf("12a/150")).toBe("12a");
    expect(collectorOf("17 // 1")).toBeNull();
    expect(collectorOf("")).toBeNull();
  });
});

describe("Game Locker catalogue parsing", () => {
  it("merges the detail and offers entries of one card", () => {
    const html = page(
      chunk({ dehydratedAt: 1, state: { data: { ...item(), prices: { NM: 0.4 } } } }),
      chunk({ dehydratedAt: 2, state: { data: { catalogueId: item().catalogueId, locations: [listing()] } } }, true),
    );
    const items = readCatalogueItems(html);
    expect(items).toHaveLength(1);
    expect(items[0].itemName).toBe("Braided Net // Braided Quipu");
    expect(items[0].listings).toHaveLength(1);
  });

  it("keeps one row when both flight views surface the same seller", () => {
    const cards = toCards(item({ listings: [listing()] }), URL);
    const duplicated = toCards(item({ listings: [listing(), listing()] }), URL);
    expect(cards).toHaveLength(1);
    expect(duplicated).toHaveLength(1);
  });

  it("does not lose an offers entry that carries no name of its own", () => {
    const html = page(
      chunk({ state: { data: { catalogueId: item().catalogueId, itemName: "Braided Net", isSingle: true, productType: "SINGLES" } } }),
      chunk({ state: { data: { catalogueId: item().catalogueId, locations: [listing(), listing({ locationId: "b" })] } } }),
    );
    expect(readCatalogueItems(html)[0].listings).toHaveLength(2);
  });
});

describe("Game Locker eligibility", () => {
  it("rejects tokens, emblems, sealed product and rows without a collector number", () => {
    expect(isEligibleItem(item())).toBe(true);
    expect(isEligibleItem(item({ itemName: "Map Dinosaur 0001 Double Sided Token" }))).toBe(false);
    expect(isEligibleItem(item({ itemName: "Ajani Emblem" }))).toBe(false);
    expect(isEligibleItem(item({ isSingle: false }))).toBe(false);
    expect(isEligibleItem(item({ productType: "SEALED" }))).toBe(false);
    expect(isEligibleItem(item({ cardNumber: "17 // 1" }))).toBe(false);
  });
});

describe("Game Locker offers", () => {
  it("prices each seller's copy with its condition and finish", () => {
    const [nm, lp, foil] = toCards(
      item({
        listings: [
          listing({ sellPrice: 0.5 }),
          listing({ locationId: "b", condition: "MP", sellPrice: 0.24 }),
          listing({ locationId: "c", sellPrice: 1.2 }),
        ],
      }),
      URL,
    );
    expect(nm).toMatchObject({ condition: "NM", price: "0.50", finish: "nonfoil", sellerId: listing().locationId });
    expect(lp).toMatchObject({ condition: "MP", price: "0.24" });
    expect(foil.sellerId).toBe("c");

    const [foilCard] = toCards(item({ variant: "Foil", isFoil: true, listings: [listing()] }), URL);
    expect(foilCard).toMatchObject({ finish: "foil", isFoil: true });
    expect(toCards(item({ variant: "Etched", isFoil: true, listings: [listing()] }), URL)[0].finish).toBe("etched");
  });

  it("drops graded copies, other currencies, unpriced and unavailable stock", () => {
    for (const bad of [
      listing({ isGraded: true }),
      listing({ currency: "USD" }),
      listing({ sellPrice: 0 }),
      listing({ available: 0 }),
    ]) {
      expect(toCards(item({ listings: [bad] }), URL)).toEqual([]);
    }
  });

  it("carries the set name, English language and the page it came from", () => {
    const [card] = toCards(item({ listings: [listing()] }), URL);
    expect(card).toMatchObject({
      rawName: "Braided Net // Braided Quipu",
      setName: "The Lost Caverns of Ixalan",
      collectorNumber: "47",
      language: "en",
      priceType: "sell",
      inStock: true,
      sourceUrl: URL,
    });
  });

  it("maps the catalogue's language names onto Scryfall codes", () => {
    expect(toCards(item({ listings: [listing()] }), URL)[0].language).toBe("en");
    expect(toCards(item({ language: "Japanese", listings: [listing()] }), URL)[0].language).toBe("ja");
    expect(toCards(item({ language: "Traditional Chinese", listings: [listing()] }), URL)[0].language).toBe("zht");
    expect(toCards(item({ language: "", listings: [listing()] }), URL)[0].language).toBeUndefined();
  });
});

describe("Game Locker set names", () => {
  it("rewrites the shop's vocabulary into Scryfall's", () => {
    // Verified against the printing index: these are the names Scryfall holds.
    expect(scryfallSetName("Universes Beyond: Fallout")).toBe("Fallout");
    expect(scryfallSetName("Universes Beyond: Doctor Who")).toBe("Doctor Who");
    expect(scryfallSetName("Commander: Duskmourn: House of Horror")).toBe("Duskmourn: House of Horror Commander");
    expect(scryfallSetName("Commander: Final Fantasy")).toBe("Final Fantasy Commander");
    expect(scryfallSetName("Magic 2015 (M15)")).toBe("Magic 2015");
    expect(scryfallSetName("Promo Pack: Bloomburrow")).toBe("Bloomburrow Promos");
    expect(scryfallSetName("Secret Lair Drop Series")).toBe("Secret Lair Drop");
  });

  it("keeps Eternal in the name — Scryfall spells it without '-Legal'", () => {
    // Stripping the suffix matched the non-Eternal set, so prices landed on the
    // wrong printing. "Eternal-Legal" is the shop's word for "... Eternal".
    expect(scryfallSetName("Avatar: The Last Airbender: Eternal-Legal")).toBe("Avatar: The Last Airbender Eternal");
    expect(scryfallSetName("The Hobbit: Eternal-Legal")).toBe("The Hobbit Eternal");
  });

  it("maps the sets the shop names differently from Scryfall", () => {
    expect(scryfallSetName("9th Edition")).toBe("Ninth Edition");
    expect(scryfallSetName("10th Edition")).toBe("Tenth Edition");
    expect(scryfallSetName("Outlaws of Thunder Junction: Breaking News")).toBe("Breaking News");
    expect(scryfallSetName("March of the Machine: Multiverse Legends")).toBe("Multiverse Legends");
    expect(scryfallSetName("Teenage Mutant Ninja Turtles Commander")).toBe("Teenage Mutant Ninja Turtles Eternal");
    expect(scryfallSetName("Adventures in the Forgotten Realms Commander")).toBe("Forgotten Realms Commander");
  });

  it("leaves the shop's own promo groupings alone so they reach unmatched_cards", () => {
    // These name no single Scryfall set; guessing one would misprice the card.
    expect(scryfallSetName("Prerelease Cards")).toBe("Prerelease Cards");
    expect(scryfallSetName("FNM Promos")).toBe("FNM Promos");
    expect(scryfallSetName("Buy-A-Box Promos")).toBe("Buy-A-Box Promos");
  });

  it("passes a null set through", () => {
    expect(scryfallSetName(null)).toBeNull();
    expect(scryfallSetName("")).toBeNull();
  });
});

describe("PageRateLimiter", () => {
  it("spaces requests instead of releasing them all at once", async () => {
    // 20ms per slot. Windows timers are coarse, so assert the floor only.
    const limiter = new PageRateLimiter(50);
    const started = Date.now();
    await Promise.all([limiter.take(), limiter.take(), limiter.take()]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
  });
});

describe("Game Locker seller roster", () => {
  it("reads every shop and the games it stocks", () => {
    const html = page(
      chunk({
        state: {
          data: {
            stores: [
              { locationId: "a", locationName: "Good Games Central", games: [{ gameId: 1 }, { gameId: 2 }] },
              { locationId: "b", locationName: "Cardboard Vault", games: [{ gameId: 2 }] },
            ],
          },
        },
      }),
    );
    const sellers = readSellers(html);
    expect(sellers.map((s) => s.locationName)).toEqual(["Good Games Central", "Cardboard Vault"]);
    expect(sellers.filter((s) => s.games.includes(1))).toHaveLength(1);
  });
});


describe("Game Locker incomplete crawls", () => {
  function scraperWithPages() {
    const scraper = new GameLockerScraper();
    const internal = scraper as unknown as {
      loadSellers(): Promise<never[]>;
      loadSitemapCards(): Promise<{ setSlug: string; url: string; lastmod: string | null }[]>;
      fetchCardPage(url: string): Promise<string>;
    };
    pageState.tracked = new Map();
    pageState.registered = [];
    pageState.due = [
      { pageKey: "https://gamelocker.co/good", pageUrl: "https://gamelocker.co/good", lastVerifiedAt: null, offerCount: 0 },
      { pageKey: "https://gamelocker.co/transient", pageUrl: "https://gamelocker.co/transient", lastVerifiedAt: null, offerCount: 0 },
    ];
    vi.spyOn(internal, "loadSellers").mockResolvedValue([]);
    vi.spyOn(internal, "loadSitemapCards").mockResolvedValue([
      { setSlug: "lci", url: "https://gamelocker.co/good", lastmod: null },
      { setSlug: "lci", url: "https://gamelocker.co/transient", lastmod: null },
    ]);
    const html = page(chunk({ state: { data: { ...item(), listings: [listing()] } } }));
    return { scraper, internal, html };
  }

  it("retries an exhausted transient page after the other pages and completes when it recovers", async () => {
    const { scraper, internal, html } = scraperWithPages();
    let failures = 0;
    const fetch = vi.spyOn(internal, "fetchCardPage").mockImplementation(async (url) => {
      if (url.endsWith("transient") && failures++ === 0) throw new RetryableHttpError(502, url);
      return html;
    });
    const offers = [];
    for await (const card of scraper.scrapeAll()) offers.push(card);
    expect(offers).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(scraper.crawlComplete).toBe(true);
  });

  it("publishes verified pages and marks the crawl incomplete when one page keeps failing", async () => {
    const { scraper, internal, html } = scraperWithPages();
    vi.spyOn(internal, "fetchCardPage").mockImplementation(async (url) => {
      if (url.endsWith("transient")) throw new RetryableHttpError(502, url);
      return html;
    });
    const offers = [];
    for await (const card of scraper.scrapeAll()) offers.push(card);
    expect(offers).toHaveLength(1);
    expect(scraper.crawlComplete).toBe(false);
  });

  it("aborts when an entire batch fails instead of publishing an outage as empty inventory", async () => {
    const { scraper, internal } = scraperWithPages();
    vi.spyOn(internal, "fetchCardPage").mockRejectedValue(new RetryableHttpError(503, "https://gamelocker.co/"));
    const consume = async () => { for await (const _ of scraper.scrapeAll()) { /* consume */ } };
    await expect(consume()).rejects.toThrow("Every Game Locker page is failing");
  });

  it("propagates a refusal instead of treating it as missing stock", async () => {
    const { scraper, internal } = scraperWithPages();
    vi.spyOn(internal, "fetchCardPage").mockRejectedValue(new ChallengeDetectedError("HTTP 403"));
    const consume = async () => { for await (const _ of scraper.scrapeAll()) { /* consume */ } };
    await expect(consume()).rejects.toThrow("HTTP 403");
  });

  it("stops before requesting any page once the time budget has expired", async () => {
    const { scraper, internal } = scraperWithPages();
    const fetch = vi.spyOn(internal, "fetchCardPage");
    scraper.budgetMinutes = -1;
    const offers = [];
    for await (const card of scraper.scrapeAll()) offers.push(card);
    // No request at all: the budget is checked by the worker before it hits the net.
    expect(fetch).not.toHaveBeenCalled();
    expect(offers).toHaveLength(0);
    expect(scraper.budgetExhausted).toBe(true);
    // Not complete: the pages remain due and are reported as such, never as checked.
    expect(scraper.crawlComplete).toBe(false);
    expect(scraper.crawlStats.targetsOverdue).toBeGreaterThanOrEqual(0);
  });

  it("finishes the page it already holds when the budget expires mid-crawl", async () => {
    const { scraper, internal, html } = scraperWithPages();
    // One worker, so the sequence is deterministic: fetch, then stop.
    scraper.pageConcurrency = 1;
    let calls = 0;
    vi.spyOn(internal, "fetchCardPage").mockImplementation(async () => {
      calls++;
      // The first page is fetched, then the budget is spent.
      scraper.deadline = Date.now() - 1;
      return html;
    });
    const offers = [];
    for await (const card of scraper.scrapeAll()) offers.push(card);
    expect(offers).toHaveLength(1);
    expect(calls).toBe(1);
    expect(scraper.budgetExhausted).toBe(true);
    expect(scraper.crawlComplete).toBe(false);
  });

  it("honours the configured in-flight request limit", async () => {
    const { scraper, internal, html } = scraperWithPages();
    scraper.pageConcurrency = 1;
    let active = 0;
    let maximum = 0;
    vi.spyOn(internal, "fetchCardPage").mockImplementation(async () => {
      maximum = Math.max(maximum, ++active);
      await Promise.resolve();
      active--;
      return html;
    });
    for await (const _ of scraper.scrapeAll()) { /* consume */ }
    expect(maximum).toBe(1);
  });
});
