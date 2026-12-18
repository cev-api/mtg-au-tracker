import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChallengeDetectedError, RetryableHttpError } from "./base-scraper.js";

const pageState = vi.hoisted(() => ({
  tracked: new Map<string, string>(),
  due: [] as { pageKey: string; pageUrl: string; lastVerifiedAt: Date | null; offerCount: number }[],
  registered: [] as { pageKey: string; pageUrl: string }[],
  reconciled: [] as { present: string[]; absent: string[] }[],
  pendingPages: [] as { pageKey: string; pageUrl: string }[],
}));
vi.mock("../lib/page-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/page-state.js")>()),
  loadTrackedPages: async () => pageState.tracked,
  registerDiscoveredPages: async (_store: string, pages: { pageKey: string; pageUrl: string }[]) => {
    pageState.registered.push(...pages);
  },
  reconcileSitemapMembership: async (
    _store: string,
    present: ReadonlySet<string>,
    absent: readonly string[],
  ) => {
    pageState.reconciled.push({ present: [...present], absent: [...absent] });
    return { pending: absent.length, returned: 0 };
  },
  registerPendingSitemapPages: async (_store: string, pages: { pageKey: string; pageUrl: string }[]) => {
    pageState.pendingPages.push(...pages);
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
  catalogueIdFromPageUrl,
  collectorOf,
  isEligibleItem,
  PageRateLimiter,
  GameLockerScraper,
  readCardPage,
  readCatalogueItems,
  readSellers,
  scryfallSetName,
  toCards,
  type GameLockerItem,
  type GameLockerListing,
} from "./gamelocker.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const PAGE_URL = "https://gamelocker.co/cards/magic-the-gathering/the-lost-caverns-of-ixalan/braided-net/";

/** Build one RSC flight chunk. `double` reproduces the twice-encoded entries. */
function chunk(payload: unknown, double = false): string {
  const text = JSON.stringify(payload);
  const body = double ? text.replace(/\\/g, "\\\\").replace(/"/g, '\\"') : text;
  return `<script>self.__next_f.push(${JSON.stringify([1, body])})</script>`;
}

function page(...scripts: string[]): string {
  return `<html><body>${scripts.join("")}</body></html>`;
}

function queryPage(...queries: { key: unknown[]; data: unknown }[]): string {
  return page(chunk({
    state: {
      mutations: [],
      queries: queries.map((query) => ({
        dehydratedAt: 1,
        state: { data: query.data },
        queryKey: query.key,
      })),
    },
  }));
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

const LIVE_URL = "https://gamelocker.co/cards/magic-the-gathering/the-lost-caverns-of-ixalan/braided-net-braided-quipu/000398f3-948a-4a15-97d8-dc8e7d8a9233";
const LIVE_ID = item().catalogueId;

function detailQuery(overrides: Partial<GameLockerItem> = {}, id = LIVE_ID): { key: unknown[]; data: unknown } {
  return {
    key: ["catalogue", "item", id],
    data: { ...item(), catalogueId: id, prices: { NM: 0.4 }, ...overrides },
  };
}

function offersQuery(data: unknown, id = LIVE_ID): { key: unknown[]; data: unknown } {
  return { key: ["marketplace", "sell-prices", id], data };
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
      chunk({ state: { mutations: [], queries: [{
        dehydratedAt: 1,
        state: { data: { ...item(), prices: { NM: 0.4 } } },
        queryKey: ["catalogue", "item", LIVE_ID],
      }] } }),
      chunk({ state: { mutations: [], queries: [{
        dehydratedAt: 2,
        state: { data: { catalogueId: LIVE_ID, locations: [listing()] } },
        queryKey: ["marketplace", "sell-prices", LIVE_ID],
      }] } }, true),
    );
    const items = readCatalogueItems(html, LIVE_ID);
    expect(items).toHaveLength(1);
    expect(items[0].itemName).toBe("Braided Net // Braided Quipu");
    expect(items[0].listings).toHaveLength(1);
  });

  it("reads the catalogue id from the card URL and rejects other shapes", () => {
    expect(catalogueIdFromPageUrl(LIVE_URL)).toBe(LIVE_ID);
    expect(catalogueIdFromPageUrl("https://gamelocker.co/cards/magic-the-gathering/set/card")).toBeNull();
  });

  it("keeps one row when both flight views surface the same seller", () => {
    const cards = toCards(item({ listings: [listing()] }), PAGE_URL);
    const duplicated = toCards(item({ listings: [listing(), listing()] }), PAGE_URL);
    expect(cards).toHaveLength(1);
    expect(duplicated).toHaveLength(1);
  });

  it("does not lose an offers entry that carries no name of its own", () => {
    const html = queryPage(
      detailQuery({ itemName: "Braided Net", isSingle: true, productType: "SINGLES" }),
      offersQuery({ catalogueId: LIVE_ID, locations: [listing(), listing({ locationId: "b" })] }),
    );
    expect(readCatalogueItems(html, LIVE_ID)[0].listings).toHaveLength(2);
  });
});

describe("Game Locker page completeness", () => {
  it("accepts a normal card page with its offers payload", () => {
    const html = queryPage(detailQuery(), offersQuery({ catalogueId: LIVE_ID, locations: [listing()] }));
    const parsed = readCardPage(html, LIVE_ID);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.inventoryComplete).toBe(true);
  });

  it("accepts a sold-out card page only when the offers query returned null", () => {
    const html = queryPage(detailQuery({ prices: {} }), offersQuery(null));
    const parsed = readCardPage(html, LIVE_ID);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.inventoryComplete).toBe(true);
  });

  it("accepts a sold-out page whose detail price guide is still populated", () => {
    const html = queryPage(detailQuery({ prices: { NM: 84.02 } }), offersQuery(null));
    expect(readCardPage(html, LIVE_ID).inventoryComplete).toBe(true);
  });

  it("rejects prices:{} without an explicit null offers response", () => {
    const html = queryPage(detailQuery({ prices: {} }));
    expect(readCardPage(html, LIVE_ID).inventoryComplete).toBe(false);
  });

  it("rejects a page that has a priced detail entry but no offers payload", () => {
    const html = queryPage(detailQuery({ prices: { NM: 0.4 } }));
    const parsed = readCardPage(html, LIVE_ID);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.inventoryComplete).toBe(false);
  });

  it("rejects a page whose offer rows lost the fields the parser needs", () => {
    const html = queryPage(detailQuery(), offersQuery({ catalogueId: LIVE_ID, locations: [{ locationId: "x" }] }));
    expect(readCardPage(html, LIVE_ID).inventoryComplete).toBe(false);
  });

  it("rejects an offers payload from a different catalogue item", () => {
    const otherId = "47aea8b8-07dc-4df9-977c-b662dd47e953";
    const html = queryPage(
      detailQuery(),
      {
        key: ["marketplace", "sell-prices", otherId],
        data: { catalogueId: otherId, locations: [listing()] },
      },
    );
    expect(readCardPage(html, LIVE_ID).inventoryComplete).toBe(false);
  });

  it("rejects an ambiguous page with two different results for the requested card", () => {
    const html = queryPage(
      detailQuery(),
      detailQuery({ itemName: "Other printing", prices: { NM: 0.5 } }),
      offersQuery({ catalogueId: LIVE_ID, locations: [listing()] }),
    );
    expect(readCardPage(html, LIVE_ID).inventoryComplete).toBe(false);
  });
});

describe("Game Locker page completeness fixtures", () => {
  const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  const fellId = "47aea8b8-07dc-4df9-977c-b662dd47e953";

  it("accepts the live and explicit sold-out fixture pages", () => {
    expect(readCardPage(fixture("gamelocker-card-live.html"), fellId)).toMatchObject({
      inventoryComplete: true,
      items: [expect.objectContaining({ itemName: "Fell" })],
    });
    expect(readCardPage(fixture("gamelocker-card-soldout.html"), fellId).inventoryComplete).toBe(true);
  });

  it("rejects incomplete fixtures that only look sold out", () => {
    expect(readCardPage(fixture("gamelocker-card-soldout-without-null.html"), fellId).inventoryComplete).toBe(false);
    expect(readCardPage(fixture("gamelocker-card-mismatched-id.html"), fellId).inventoryComplete).toBe(false);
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
      PAGE_URL,
    );
    expect(nm).toMatchObject({ condition: "NM", price: "0.50", finish: "nonfoil", sellerId: listing().locationId });
    expect(lp).toMatchObject({ condition: "MP", price: "0.24" });
    expect(foil.sellerId).toBe("c");

    const [foilCard] = toCards(item({ variant: "Foil", isFoil: true, listings: [listing()] }), PAGE_URL);
    expect(foilCard).toMatchObject({ finish: "foil", isFoil: true });
    expect(toCards(item({ variant: "Etched", isFoil: true, listings: [listing()] }), PAGE_URL)[0].finish).toBe("etched");
  });

  it("drops graded copies, other currencies, unpriced and unavailable stock", () => {
    for (const bad of [
      listing({ isGraded: true }),
      listing({ currency: "USD" }),
      listing({ sellPrice: 0 }),
      listing({ available: 0 }),
    ]) {
      expect(toCards(item({ listings: [bad] }), PAGE_URL)).toEqual([]);
    }
  });

  it("carries the set name, English language and the page it came from", () => {
    const [card] = toCards(item({ listings: [listing()] }), PAGE_URL);
    expect(card).toMatchObject({
      rawName: "Braided Net // Braided Quipu",
      setName: "The Lost Caverns of Ixalan",
      collectorNumber: "47",
      language: "en",
      priceType: "sell",
      inStock: true,
      sourceUrl: PAGE_URL,
    });
  });

  it("maps the catalogue's language names onto Scryfall codes", () => {
    expect(toCards(item({ listings: [listing()] }), PAGE_URL)[0].language).toBe("en");
    expect(toCards(item({ language: "Japanese", listings: [listing()] }), PAGE_URL)[0].language).toBe("ja");
    expect(toCards(item({ language: "Traditional Chinese", listings: [listing()] }), PAGE_URL)[0].language).toBe("zht");
    expect(toCards(item({ language: "", listings: [listing()] }), PAGE_URL)[0].language).toBeUndefined();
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
    const goodUrl = "https://gamelocker.co/cards/magic-the-gathering/lci/good/000398f3-948a-4a15-97d8-dc8e7d8a9233";
    const transientUrl = "https://gamelocker.co/cards/magic-the-gathering/lci/transient/000398f3-948a-4a15-97d8-dc8e7d8a9233";
    pageState.tracked = new Map();
    pageState.registered = [];
    pageState.reconciled = [];
    pageState.pendingPages = [];
    pageState.due = [
      { pageKey: goodUrl, pageUrl: goodUrl, lastVerifiedAt: null, offerCount: 0 },
      { pageKey: transientUrl, pageUrl: transientUrl, lastVerifiedAt: null, offerCount: 0 },
    ];
    vi.spyOn(internal, "loadSellers").mockResolvedValue([]);
    vi.spyOn(internal, "loadSitemapCards").mockResolvedValue([
      { setSlug: "lci", url: goodUrl, lastmod: null },
      { setSlug: "lci", url: transientUrl, lastmod: null },
    ]);
    const html = queryPage(detailQuery(), offersQuery({ catalogueId: LIVE_ID, locations: [listing()] }));
    return { scraper, internal, html, goodUrl, transientUrl };
  }

  it("retries an exhausted transient page after the other pages and completes when it recovers", async () => {
    const { scraper, internal, html } = scraperWithPages();
    let failures = 0;
    const fetch = vi.spyOn(internal, "fetchCardPage").mockImplementation(async (url) => {
      if (url.includes("/transient/") && failures++ === 0) throw new RetryableHttpError(502, url);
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
      if (url.includes("/transient/")) throw new RetryableHttpError(502, url);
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

  it("does not verify a page that returned no complete inventory", async () => {
    const { scraper, internal, html } = scraperWithPages();
    vi.spyOn(internal, "fetchCardPage").mockImplementation(async (url) => {
      if (url.includes("/transient/")) {
        return queryPage(detailQuery({ prices: { NM: 0.4 } }));
      }
      return html;
    });
    const offers = [];
    for await (const card of scraper.scrapeAll()) offers.push(card);
    expect(offers).toHaveLength(1);
    const broken = scraper.takePageObservations().filter((o) => o.pageUrl.includes("/transient/"));
    expect(broken).toEqual([expect.objectContaining({
      verified: false, offers: 0, error: "incomplete_inventory",
    })]);
  });

  it("keeps sitemap-only absences pending instead of retiring them", async () => {
    const scraper = new GameLockerScraper();
    const internal = scraper as unknown as {
      loadSellers(): Promise<never[]>;
      loadSitemapCards(): Promise<{ setSlug: string; url: string; lastmod: string | null }[]>;
      fetchCardPage(url: string): Promise<string>;
    };
    const absentUrl = "https://gamelocker.co/cards/magic-the-gathering/bloomburrow/fell/47aea8b8-07dc-4df9-977c-b662dd47e953";
    const presentUrl = "https://gamelocker.co/cards/magic-the-gathering/bloomburrow/fell-the-profane/11111111-1111-1111-1111-111111111111";
    pageState.tracked = new Map([[absentUrl, absentUrl]]);
    pageState.due = [];
    pageState.registered = [];
    pageState.reconciled = [];
    pageState.pendingPages = [];
    vi.spyOn(internal, "loadSellers").mockResolvedValue([]);
    vi.spyOn(internal, "loadSitemapCards").mockResolvedValue([
      { setSlug: "bloomburrow", url: presentUrl, lastmod: null },
    ]);
    const fetch = vi.spyOn(internal, "fetchCardPage");
    for await (const _ of scraper.scrapeAll()) { /* consume */ }
    expect(fetch).not.toHaveBeenCalled();
    expect(pageState.reconciled).toEqual([{ present: [presentUrl], absent: [absentUrl] }]);
    // Sitemap absence is queued for page verification, never emitted as a retirement.
    expect(scraper.takePageObservations()).toEqual([]);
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
