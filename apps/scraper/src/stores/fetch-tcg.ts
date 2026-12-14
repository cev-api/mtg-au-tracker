import type { ScrapedCard } from "@mtg-au/shared";
import { loadTrackedPages, registerDiscoveredPages, selectDuePages } from "../lib/page-state.js";
import { offersFingerprint } from "../matching/identity.js";
import { BaseScraper, RetryableHttpError, ChallengeDetectedError } from "./base-scraper.js";
import { logger } from "../lib/logger.js";
import { mapConcurrentStream } from "../lib/utils.js";
import { decodeFlightChunks, PageRateLimiter } from "./gamelocker.js";

const origin = "https://www.fetchtcg.com";
const storeId = "fetch_tcg";
const conditions: Record<string, string> = {
  "raw-m": "NM", "raw-nm": "NM", "raw-lp": "LP", "raw-mp": "MP", "raw-hp": "HP", "raw-d": "DMG",
};

interface FetchCard {
  id: string;
  name: string;
  cardCode?: string;
  setDisplayName?: string;
  printFinishName: string;
  externalReferences?: { scryfallId?: string };
  listingsData: null | { AU?: Record<string, { minListedPrice: number; totalListings: number; currency: string }> };
}

export function parseFetchPage(html: string, url: string): ScrapedCard[] {
  const id = decodeURIComponent(new URL(url).pathname.split("/")[2]);
  const matches: FetchCard[] = [];
  for (const line of decodeFlightChunks(html).split("\n")) {
    if (!line.includes('"listingsData"')) continue;
    const record = line.slice(line.indexOf(":") + 1);
    if (!record.startsWith("[") && !record.startsWith("{")) continue;
    JSON.parse(record, (_, value) => {
      if (value?.id === id && value.gameId === "mtg" && Object.hasOwn(value, "listingsData")) matches.push(value);
      return value;
    });
  }
  const card = matches[0];
  if (!card?.name) throw new Error("Missing Fetch TCG card or listings data");
  if (card.listingsData !== null && typeof card.listingsData !== "object") throw new Error("Invalid listings data");
  const finish = card.printFinishName === "normal" ? "nonfoil"
    : card.printFinishName === "foil" ? "foil" : /etched/i.test(card.printFinishName) ? "etched" : undefined;
  const offers: ScrapedCard[] = [];
  for (const [key, row] of Object.entries(card.listingsData?.AU ?? {})) {
    const condition = conditions[key];
    if (!condition) continue;
    if (!Number.isInteger(row.totalListings) || row.totalListings < 0) throw new Error("Invalid AU listing count");
    if (row.totalListings === 0) continue;
    if (row.currency !== "AUD" || !Number.isFinite(row.minListedPrice) || row.minListedPrice <= 0) {
      throw new Error("Invalid AU listing price");
    }
    offers.push({
      rawName: card.name, setName: card.setDisplayName ?? null, setCode: null,
      collectorNumber: card.cardCode ?? null, scryfallId: card.externalReferences?.scryfallId,
      requiresExactPrinting: true, languageFromScryfallId: true, finish, isFoil: !!finish && finish !== "nonfoil",
      unmatchedReason: finish ? undefined : "Unknown Fetch TCG finish",
      condition, inStock: true, price: row.minListedPrice.toFixed(2), priceType: "sell",
      sourceUrl: url, sourceProductId: id, sourceVariantId: id + ":" + key,
    });
  }
  return offers;
}

function locations(xml: string, root: string): string[] {
  if (!xml.trimEnd().endsWith("</" + root + ">")) throw new Error("Incomplete Fetch TCG sitemap");
  return Array.from(xml.matchAll(/<loc>([^<]+)<\/loc>/g), match => match[1].replace(/&amp;/g, "&"));
}

export class FetchTcgScraper extends BaseScraper {
  readonly pageSchedule = { changedHours: 12, stableHours: 24, emptyHours: 168, maxAgeHours: 48,
    failureRetryMinutes: 30, demandHours: 6, restockHours: 24 };
  preservePagesWithUnmatched = true;
  protected get stopOnRateLimit() { return true; }

  async *scrapeAll(): AsyncGenerator<ScrapedCard> {
    const index = locations(await this.fetchHtmlDirect(origin + "/sitemap.xml"), "sitemapindex");
    const maps = index.filter(url => /^https:\/\/www\.fetchtcg\.com\/sitemaps\/cards-\d+\.xml$/.test(url));
    if (!maps.length) throw new Error("No Fetch TCG catalogue sitemaps");
    const popular = origin + "/sitemaps/popular-mtg.xml";
    if (index.includes(popular)) maps.unshift(popular);
    const tracked = await loadTrackedPages(storeId);
    const discovered = new Set<string>();
    for (const map of maps) {
      const urls = locations(await this.fetchHtmlDirect(map), "urlset");
      if (!urls.length) throw new Error("Empty Fetch TCG catalogue sitemap");
      const fresh = [];
      for (const url of urls) {
        if (!url.startsWith(origin + "/cards/mtg_") || discovered.has(url)) continue;
        discovered.add(url);
        if (!tracked.has(url)) fresh.push({ pageKey: url, pageUrl: url });
      }
      await registerDiscoveredPages(storeId, fresh);
    }
    if (!discovered.size) throw new Error("No Fetch TCG MTG pages discovered");
    this.crawlStats.targetsDiscovered = discovered.size;
    if (discovered.size >= tracked.size / 2) {
      for (const [pageKey, pageUrl] of tracked) {
        if (!discovered.has(pageKey)) this.pageObservations.push({ pageKey, pageUrl, verified: false,
          offers: 0, fingerprint: null, retired: true });
      }
    }
    const { pages } = await selectDuePages(storeId, tracked.size + discovered.size);
    const work = pages.filter(page => discovered.has(page.pageKey));
    this.crawlStats.targetsSkipped = discovered.size - work.length;
    const limiter = new PageRateLimiter(3);
    const started = Date.now();
    let reported = started;
    let completed = 0;
    const read = async (page: typeof work[number]) => {
      await limiter.take();
      try {
        const cards = parseFetchPage(await this.fetchHtmlDirect(page.pageUrl), page.pageUrl);
        return { page, cards };
      } catch (error) {
        if (error instanceof ChallengeDetectedError || error instanceof RetryableHttpError && error.status === 429) throw error;
        return { page, error: String(error) };
      }
    };
    for await (const { page, cards, error } of mapConcurrentStream(work, 8, read)) {
      completed++;
      if (cards) {
        this.pageObservations.push({ pageKey: page.pageKey, pageUrl: page.pageUrl, verified: true, offers: cards.length,
          fingerprint: offersFingerprint(cards.map(card => JSON.stringify([card.sourceVariantId, card.price, card.finish]))) });
        this.crawlStats.targetsVerified++;
        yield* cards;
      } else {
        this.crawlComplete = false;
        this.pageObservations.push({ pageKey: page.pageKey, pageUrl: page.pageUrl, verified: false, offers: 0, fingerprint: null, error });
      }
      if (Date.now() - reported >= 30_000) {
        reported = Date.now();
        logger.info({ store: storeId, completed, total: work.length, verified: this.crawlStats.targetsVerified,
          pagesPerSecond: Number((completed * 1000 / (reported - started)).toFixed(2)) }, "Fetch TCG page progress");
      }
    }
  }
}
