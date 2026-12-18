/**
 * Game Locker — Australia's multi-vendor TCG marketplace.
 *
 * ## Why this source matters
 *
 * Twenty-five of the thirty-one Australian Good Games venues sell only through
 * Game Locker; they have no storefront of their own. This adapter is the only
 * way those venues' stock can reach Scrymarket. It also carries roughly 100,000
 * MTG card variants from 60-plus independent Australian sellers.
 *
 * ## Access
 *
 * `robots.txt` allows everything except `/api/`, so the marketplace REST API is
 * off limits and this adapter never calls it. What robots does permit, and what
 * we use, is the server-rendered HTML:
 *
 *   - `/sitemaps/magic-the-gathering-{0,1,2}.xml` — every MTG card URL and,
 *     implicitly, every set slug (418 of them, ~100,073 card URLs).
 *   - `/cards/magic-the-gathering/{setSlug}` — the set page. It is an SEO index,
 *     not a price source: it renders ~800 entries but attaches per-seller
 *     `listings` to only the first 48, because it ships a single dehydrated
 *     `limit: 48` catalogue query and ignores `?page`/`?offset`/`?cursor`.
 *   - `/cards/magic-the-gathering/{setSlug}/{cardSlug}` — the card page, and the
 *     only complete source of offers. It dehydrates the same catalogue id twice:
 *     a detail entry (name, aggregate `prices`) and an offers entry carrying
 *     `locations` per seller. Both must be merged, or the card reports no seller.
 *   - `/stores` — the seller roster (`locationId` -> `locationName`), which is
 *     how a listing is attributed to the shop that actually holds the card.
 *
 * ## Crawl reliability
 *
 * Each request uses the shared HTTP retry policy. Exhausted transient errors
 * are deferred for one more pass after the other pages. Remaining failed pages
 * mark the crawl incomplete, so ingestion retains unseen inventory while saving
 * verified offers. A whole failed batch, parser error or exhausted access
 * challenge still aborts the transaction.
 *
 * GL_CONCURRENCY limits actual in-flight pages (default 5). GL_RATE gates request
 * starts (default 4 pages/s). GL_MAX_CARDS bounds diagnostic runs and always
 * marks their inventory incomplete. A full catalogue takes hours.
 *
 * ## Identity
 *
 * `catalogueId` is Game Locker's own catalogue UUID and is **not** a Scryfall
 * ID (verified: lci #47 `Braided Net // Braided Quipu` is
 * `000398f3-…` here and `68a6ede0-…` in Scryfall). Listings are matched by set
 * name + collector number + finish + language only, exactly like a store that
 * supplies no Scryfall ID at all.
 *
 * ## Seller identity
 *
 * Every listing carries the `locationId` of the shop that holds it. The current
 * schema keys a price on (printing, store, price_type), so one marketplace row
 * cannot hold sixty sellers separately without a schema change. This adapter
 * therefore registers Game Locker as one source but keeps the seller on every
 * row through `sellerId`, and links the buy URL at the seller's own storefront
 * so the offer stays traceable to Good Games Carindale rather than to "Game
 * Locker" generically. See docs/retailer-expansion-2026-12-07.md for the
 * proposed per-seller extension.
 */
import {
  normaliseCondition, normalizeName, normalizeSetName, stripVariant, type ScrapedCard,
} from "@mtg-au/shared";
import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";
import { normaliseLanguage } from "../lib/language.js";
import { logger } from "../lib/logger.js";
import { mapConcurrentStream } from "../lib/utils.js";
import {
  GL_CHANGED_REFRESH_HOURS,
  GL_CONCURRENCY,
  GL_DEMAND_MAX_CARDS,
  GL_DEMAND_REFRESH_HOURS,
  GL_DEMAND_WINDOW_DAYS,
  GL_EMPTY_REFRESH_HOURS,
  GL_FAILURE_RETRY_MINUTES,
  GL_MAX_CARDS,
  GL_MAX_PAGES_PER_RUN,
  GL_MAX_RUN_MINUTES,
  GL_MAX_VERIFICATION_AGE_HOURS,
  GL_RATE,
  GL_RESTOCK_REFRESH_HOURS,
  GL_STABLE_REFRESH_HOURS,
  SOURCE_INTERVAL_MINUTES,
} from "../lib/config.js";
import {
  applyDemandPriority,
  assessRefreshBudget,
  classificationDistribution,
  loadTrackedPages,
  reconcileSitemapMembership,
  registerDiscoveredPages,
  registerPendingSitemapPages,
  selectDuePages,
  verificationAges,
  type PageScheduleConfig,
} from "../lib/page-state.js";
import { canonicalPageKey, offersFingerprint } from "../matching/identity.js";
import { BaseScraper, ChallengeDetectedError, isTransientFetchError } from "./base-scraper.js";

export const GAMELOCKER_BASE = "https://gamelocker.co";
const SITEMAP_HOST = "https://media.gamelocker.co";

/** One catalogue row from the dehydrated react-query payload. */
export interface GameLockerItem {
  catalogueId: string;
  itemName: string;
  image?: string;
  setName: string;
  cardNumber: string;
  variant: string;
  language: string;
  productType: string;
  isSingle: boolean;
  isFoil: boolean;
  /** Aggregate price guide on the detail entry; not a stock signal. */
  prices?: Record<string, number>;
  /** Set listing pages use `listings`; individual card pages use `locations`. */
  listings?: GameLockerListing[];
  locations?: GameLockerListing[];
}

export interface GameLockerListing {
  locationId: string;
  cardId: string;
  condition: string;
  isGraded: boolean;
  sellPrice: number;
  available: number;
  currency: string;
}

/** A seller as published on `/stores`. */
export interface GameLockerSeller {
  locationId: string;
  locationName: string;
  /** Game ids the shop stocks; 1 is Magic: The Gathering. */
  games: number[];
}

// ── Payload extraction ────────────────────────────────────────────────────────

/** The marker every flight chunk is pushed through. */
const FLIGHT_PUSH = "self.__next_f.push(";

/**
 * The catalogue lives in Next.js RSC flight chunks:
 *   <script>self.__next_f.push([1,"…escaped JSON…"])</script>
 * Each chunk is a JS string literal, so `\"` and `\\` appear escaped. Undoing
 * one level of that gives plain JSON we can brace-match.
 *
 * Read straight out of the raw HTML rather than through a DOM. This is on the hot
 * path — once per card page, ~100,000 times a night — and `cheerio.load()` costs
 * ~15ms on a 580KB page against ~0.5ms for this scan, because it builds and indexes
 * a tree we then throw away. That was 61% of a core at 4 pages/s. Output is
 * byte-identical to the DOM version (verified against the card, set and store
 * fixtures), so this is purely a cost change.
 */
export function decodeFlightChunks(html: string): string {
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const at = html.indexOf(FLIGHT_PUSH, from);
    if (at === -1) return parts.join("");
    from = at + FLIGHT_PUSH.length;
    const start = html.indexOf("[", from);
    if (start === -1) return parts.join("");
    // The array is a JS literal, so it must be brace-matched rather than regexed:
    // its strings can contain brackets, quotes and `</script>`.
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < html.length; i++) {
      const ch = html[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end === -1) return parts.join("");
    from = end;
    try {
      const chunk = JSON.parse(html.slice(start, end));
      if (Array.isArray(chunk) && typeof chunk[1] === "string") parts.push(chunk[1]);
    } catch {
      // A malformed chunk is not a licence to treat the page as empty; the
      // caller fails loudly when no catalogue is found.
    }
  }
}

/**
 * The flight stream in two views. Most chunks survive one JSON parse, but some
 * dehydrated entries are encoded twice, so `\"` still separates their keys after
 * decoding. Reading both views and merging is safer than a global unescape,
 * which would corrupt any card text that legitimately contains a quote.
 */
function flightViews(html: string): string[] {
  const flight = decodeFlightChunks(html);
  const unescaped = flight.replace(/\\"/g, '"');
  return unescaped === flight ? [flight] : [flight, unescaped];
}

/** Bracket-match each dehydrated react-query array in the flight stream. */
function readDehydratedQueries(html: string): { key: unknown[]; data: unknown }[] {
  const out: { key: unknown[]; data: unknown }[] = [];
  const seen = new Set<string>();
  for (const flight of flightViews(html)) {
    let from = 0;
    for (;;) {
      const marker = flight.indexOf('"queries":', from);
      if (marker === -1) break;
      from = marker + 10;
      const start = flight.indexOf("[", from);
      if (start === -1) break;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let i = start; i < flight.length; i++) {
        const ch = flight[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === "[") depth++;
        else if (ch === "]") {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      if (end === -1) continue;
      from = end;
      const raw = flight.slice(start, end);
      if (seen.has(raw)) continue;
      seen.add(raw);
      let queries: unknown;
      try {
        queries = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!Array.isArray(queries)) continue;
      for (const query of queries) {
        if (!query || typeof query !== "object") continue;
        const candidate = query as { queryKey?: unknown; state?: unknown };
        if (!Array.isArray(candidate.queryKey)) continue;
        const state = candidate.state as { data?: unknown } | null | undefined;
        if (!state || typeof state !== "object" || !("data" in state)) continue;
        out.push({ key: candidate.queryKey, data: state.data });
      }
    }
  }
  return out;
}

/** Game Locker's card URL ends in the catalogue UUID; it is the expected item. */
export function catalogueIdFromPageUrl(url: string): string | null {
  try {
    const path = new URL(url).pathname.replace(/\/+$/, "");
    const last = path.slice(path.lastIndexOf("/") + 1);
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(last)
      ? last.toLowerCase()
      : null;
  } catch {
    return null;
  }
}

export interface GameLockerCardPage {
  items: GameLockerItem[];
  /**
   * The requested catalogue item was found with a complete offer payload, or
   * explicitly reported itself sold out. Anything missing, mismatched,
   * ambiguous or malformed preserves the published stock.
   */
  inventoryComplete: boolean;
}

function isGameLockerDetail(data: unknown, expectedCatalogueId: string): data is GameLockerItem {
  if (!data || typeof data !== "object") return false;
  const item = data as Partial<GameLockerItem>;
  return typeof item.catalogueId === "string"
    && item.catalogueId.toLowerCase() === expectedCatalogueId
    && typeof item.itemName === "string" && item.itemName.trim().length > 0;
}

function validOffers(offers: unknown): offers is GameLockerListing[] {
  return Array.isArray(offers) && offers.every((offer) => {
    if (offer === null || typeof offer !== "object") return false;
    const row = offer as Partial<GameLockerListing>;
    return typeof row.locationId === "string"
      && typeof row.sellPrice === "number" && Number.isFinite(row.sellPrice)
      && typeof row.available === "number" && Number.isFinite(row.available)
      && typeof row.currency === "string";
  });
}

function offerRowsFor(data: unknown, expectedCatalogueId: string): unknown[] | null {
  if (!data || typeof data !== "object") return null;
  const payload = data as { catalogueId?: unknown; locations?: unknown; listings?: unknown };
  if (typeof payload.catalogueId !== "string"
    || payload.catalogueId.toLowerCase() !== expectedCatalogueId) return null;
  const hasLocations = Array.isArray(payload.locations);
  const hasListings = Array.isArray(payload.listings);
  if (!hasLocations && !hasListings) return null;
  return [
    ...(hasLocations ? payload.locations as unknown[] : []),
    ...(hasListings ? payload.listings as unknown[] : []),
  ];
}

/** Pull the requested catalogue item and whether its offer payload is trustworthy. */
export function readCardPage(html: string, expectedCatalogueId: string): GameLockerCardPage {
  const expected = expectedCatalogueId.toLowerCase();
  const details = new Map<string, unknown>();
  const offers = new Map<string, unknown>();
  for (const { key, data } of readDehydratedQueries(html)) {
    if (key.length < 3 || typeof key[2] !== "string" || key[2].toLowerCase() !== expected) continue;
    const bucket = key[0] === "catalogue" && key[1] === "item" ? details
      : key[0] === "marketplace" && key[1] === "sell-prices" ? offers
        : null;
    if (!bucket) continue;
    const signature = data === undefined ? "undefined" : JSON.stringify(data);
    if (!bucket.has(signature)) bucket.set(signature, data);
  }
  const detailValues = [...details.values()];
  const offerValues = [...offers.values()];
  if (detailValues.length !== 1) return { items: [], inventoryComplete: false };
  const detail = detailValues[0];
  if (!isGameLockerDetail(detail, expected)) return { items: [], inventoryComplete: false };
  const item = detail;
  if (offerValues.length !== 1) return { items: [item], inventoryComplete: false };
  const offerData = offerValues[0];
  if (offerData === null) {
    // A null offers result is the API saying this printing has no seller offers.
    // The detail price guide may still be populated, so it cannot gate this.
    return { items: [item], inventoryComplete: true };
  }
  const rows = offerRowsFor(offerData, expected);
  if (!rows || !validOffers(rows)) return { items: [item], inventoryComplete: false };
  if (rows.length > 0) {
    item.listings = dedupeOffers(rows);
    delete item.locations;
  }
  return { items: [item], inventoryComplete: true };
}

/** Pull every catalogue item out of a set or card page. */
export function readCatalogueItems(html: string, expectedCatalogueId: string): GameLockerItem[] {
  return readCardPage(html, expectedCatalogueId).items;
}

/** Both flight views can surface the same seller row; keep one of each. */
function dedupeOffers(offers: GameLockerListing[]): GameLockerListing[] {
  const seen = new Set<string>();
  const out: GameLockerListing[] = [];
  for (const offer of offers) {
    const key = `${offer.locationId}|${offer.cardId}|${offer.condition}|${offer.sellPrice}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(offer);
  }
  return out;
}

/** Seller roster from `/stores`. */
export function readSellers(html: string): GameLockerSeller[] {
  const flight = decodeFlightChunks(html);
  const start = flight.indexOf('"stores":[');
  if (start === -1) throw new Error("Game Locker store roster missing");
  const arrayStart = flight.indexOf("[", start);
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = arrayStart; i < flight.length; i++) {
    const ch = flight[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end === -1) throw new Error("Game Locker store roster truncated");
  const rows = JSON.parse(flight.slice(arrayStart, end)) as {
    locationId: string;
    locationName: string;
    games?: { gameId: number }[];
  }[];
  return rows.map((r) => ({
    locationId: r.locationId,
    locationName: r.locationName,
    games: (r.games ?? []).map((g) => g.gameId),
  }));
}

/**
 * Set slugs, card URLs and `lastmod` values from the public MTG sitemaps.
 *
 * `lastmod` is retained for diagnosis only. It describes the catalogue page, not
 * the marketplace offers rendered on it: a shop can reprice a card without the
 * product record changing at all. It is therefore never allowed to *extend* a
 * page's refresh interval — treating an old lastmod as "nothing changed" is
 * exactly how a price change would be hidden for a week.
 */
export function readSitemapCards(xml: string): { setSlug: string; url: string; lastmod: string | null }[] {
  const out: { setSlug: string; url: string; lastmod: string | null }[] = [];
  const blocks = xml.match(/<url>[\s\S]*?<\/url>/g);
  const entries = blocks
    ? blocks.map((block) => ({
        url: /<loc>([^<]+)<\/loc>/.exec(block)?.[1] ?? "",
        lastmod: /<lastmod>([^<]+)<\/lastmod>/.exec(block)?.[1] ?? null,
      }))
    : (xml.match(/<loc>([^<]+)<\/loc>/g) ?? []).map((loc) => ({
        url: loc.replace(/<\/?loc>/g, ""),
        lastmod: null,
      }));
  for (const { url, lastmod } of entries) {
    const m = /^https:\/\/gamelocker\.co\/cards\/magic-the-gathering\/([a-z0-9-]+)\//.exec(url);
    if (m) out.push({ setSlug: m[1], url, lastmod });
  }
  return out;
}

// ── Card conversion ───────────────────────────────────────────────────────────

/**
 * Set names Game Locker publishes that are not Scryfall's, keyed by normalised
 * form. Only entries provable against the printing index are listed — a guess
 * here would silently price a card against the wrong set. `Prerelease Cards`,
 * `FNM Promos` and `The List Reprints` are the shop's own groupings and are left
 * to land in `unmatched_cards`, which is what that table is for.
 */
const SET_NAME_ALIASES: Record<string, string> = {
  "breaking news": "Breaking News",
  "outlaws of thunder junction breaking news": "Breaking News",
  "march of the machine multiverse legends": "Multiverse Legends",
  "outlaws of thunder junction the big score": "The Big Score",
  "beta edition": "Limited Edition Beta",
  "warhammer 40 000": "Warhammer 40,000 Commander",
  // Core sets, which Game Locker names by number and Scryfall by word.
  "9th edition": "Ninth Edition",
  "8th edition": "Eighth Edition",
  "7th edition": "Seventh Edition",
  "6th edition": "Classic Sixth Edition",
  "10th edition": "Tenth Edition",
  "the list reprints": "The List",
  // The shop calls every Eternal-legal deck "Commander", including the ones
  // Scryfall names differently.
  "teenage mutant ninja turtles commander": "Teenage Mutant Ninja Turtles Eternal",
  "kamigawa neon dynasty commander": "Neon Dynasty Commander",
  "adventures in the forgotten realms commander": "Forgotten Realms Commander",
};

/**
 * Rewrite Game Locker's set vocabulary into Scryfall's.
 *
 * 18.7% of rows missed exact matching purely because the names did not resolve:
 * "Universes Beyond: Fallout" (Scryfall: Fallout), "Avatar: The Last Airbender:
 * Eternal-Legal" (Scryfall: "… Eternal" — the "-Legal" is the shop's word),
 * "Commander: Duskmourn: House of Horror" (Scryfall: "Duskmourn: House of Horror
 * Commander"), "Magic 2015 (M15)", "Promo Pack: Bloomburrow". Rewriting plus the
 * alias table took a 1,400-page sample from 81.3% to ~97% exact; what remains are
 * the shop's own promo groupings, which are genuinely ambiguous and belong in
 * `unmatched_cards`. See docs/retailer-expansion-2026-12-07.md.
 */
export function scryfallSetName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let name = raw
    .trim()
    .replace(/^Universes Beyond:\s*/i, "")
    .replace(/\s*[:\-–]\s*Eternal-?Legal\s*$/i, " Eternal")
    .replace(/\s*\((?:[A-Z0-9]{2,6})\)\s*$/i, "");
  const commander = /^Commander:\s*(.+)$/i.exec(name);
  if (commander) {
    // Scryfall suffixes "Commander", and names the LOTR deck by its set only.
    name = /tales of middle-?earth/i.test(commander[1])
      ? "Tales of Middle-earth Commander"
      : `${commander[1]} Commander`;
  }
  const promoPack = /^Promo Pack:\s*(.+)$/i.exec(name);
  if (promoPack) name = `${promoPack[1]} Promos`;
  if (/^Secret Lair Drop Series$/i.test(name)) name = "Secret Lair Drop";
  return SET_NAME_ALIASES[normalizeSetName(name)] ?? name;
}

/** Game Locker's finish vocabulary is exactly Normal and Foil. */
function finishOf(variant: string, isFoil: boolean): "nonfoil" | "foil" | "etched" {
  if (/\bnon[ -]?foil\b/i.test(variant)) return "nonfoil";
  if (/etched/i.test(variant)) return "etched";
  if (/foil/i.test(variant) || isFoil) return "foil";
  return "nonfoil";
}

/**
 * "47/291" → "47"; "17 // 1" (a double-sided token) has no single collector
 * number and is rejected. Tokens, emblems and non-singles never reach matching.
 */
export function collectorOf(cardNumber: string): string | null {
  const raw = cardNumber.trim();
  if (!raw || raw.includes("//")) return null;
  const m = /^(\d+[a-z]?)(?:\/\d+)?$/i.exec(raw);
  return m ? m[1].replace(/^0+(?=\d)/, "").toLowerCase() : null;
}

export function isEligibleItem(item: GameLockerItem): boolean {
  if (!item.isSingle) return false;
  if ((item.productType ?? "").toUpperCase() !== "SINGLES") return false;
  const name = item.itemName ?? "";
  if (/\btoken\b|\bemblem\b/i.test(name)) return false;
  return collectorOf(item.cardNumber) !== null;
}

/**
 * One ScrapedCard per (item, seller, condition) — Game Locker prices stock per
 * seller, so two shops holding the same NM copy are two distinct offers.
 */
export function toCards(item: GameLockerItem, sourceUrl: string, sellerNames?: Map<string, string>): ScrapedCard[] {
  if (!isEligibleItem(item)) return [];
  const collector = collectorOf(item.cardNumber)!;
  const finish = finishOf(item.variant ?? "", item.isFoil);
  const out: ScrapedCard[] = [];
  const sellerNameOf = (locationId: string): string | undefined => sellerNames?.get(locationId);
  for (const listing of dedupeOffers(item.listings ?? item.locations ?? [])) {
    if (listing.isGraded) continue;
    if (listing.currency !== "AUD") continue;
    if (!Number.isFinite(listing.sellPrice) || listing.sellPrice <= 0) continue;
    if (!Number.isFinite(listing.available) || listing.available <= 0) continue;
    out.push({
      rawName: stripVariant(item.itemName),
      sourceTitle: `${item.itemName} ${item.variant ?? ""}`,
      setName: scryfallSetName(item.setName),
      setCode: null, // resolved through catalogue set aliases
      collectorNumber: collector,
      language: normaliseLanguage(item.language),
      finish,
      isFoil: finish !== "nonfoil",
      condition: normaliseCondition(listing.condition),
      price: listing.sellPrice.toFixed(2),
      priceType: "sell",
      inStock: true,
      inventoryQuantity: listing.available,
      sourceProductId: item.catalogueId,
      sourceVariantId: listing.cardId,
      sellerId: listing.locationId,
      sellerName: sellerNameOf(listing.locationId),
      sourceUrl,
    });
  }
  return out;
}

/** How many times a challenged page cools down before the run gives up. */
const GL_CHALLENGE_ATTEMPTS = 3;
/** First cooldown after a challenge; later attempts wait a multiple of it. */
const GL_CHALLENGE_COOLDOWN_MS = 45_000;

/**
 * Global page-rate gate. Every worker waits its turn, so the crawl's request
 * rate is set here rather than emerging from concurrency × latency — that
 * difference is what keeps a 100k-page pass under the store's burst limit.
 */
export class PageRateLimiter {
  private next = 0;

  constructor(private readonly pagesPerSecond: number) {}

  async take(): Promise<void> {
    const interval = 1000 / this.pagesPerSecond;
    const now = Date.now();
    const slot = Math.max(now, this.next);
    this.next = slot + interval;
    const wait = slot - now;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

// ── Scraper ───────────────────────────────────────────────────────────────────

/** Store id this adapter's page state belongs to; must match stores.config.ts. */
export const GAMELOCKER_STORE_ID = "game_locker";

/**
 * Scheduling classes for Game Locker pages. Exported so runStore persists the
 * crawl's observations with exactly the same intervals the crawl selected on.
 */
export function gameLockerSchedule(): PageScheduleConfig {
  return {
    changedHours: GL_CHANGED_REFRESH_HOURS,
    stableHours: GL_STABLE_REFRESH_HOURS,
    emptyHours: GL_EMPTY_REFRESH_HOURS,
    maxAgeHours: GL_MAX_VERIFICATION_AGE_HOURS,
    failureRetryMinutes: GL_FAILURE_RETRY_MINUTES,
    restockHours: GL_RESTOCK_REFRESH_HOURS,
    demandHours: GL_DEMAND_REFRESH_HOURS,
  };
}

type DuePage = Awaited<ReturnType<typeof selectDuePages>>["pages"][number];
type PageResult = {
  page: DuePage;
  items: GameLockerItem[];
  failed: boolean;
  error?: string;
  /** The time budget expired before this page's request was started. */
  skipped?: boolean;
};

export class GameLockerScraper extends BaseScraper {
  private readonly log = loggerFor(GAMELOCKER_STORE_ID);
  readonly pageSchedule = gameLockerSchedule();
  /** Mutable so a bounded test run can narrow the pool without process-wide env. */
  pageConcurrency = GL_CONCURRENCY;
  pageRate = GL_RATE;
  /**
   * Wall-clock budget for this run. Negative means "already expired", which is how
   * a bounded/test run can assert the stop behaviour without waiting.
   */
  budgetMinutes = GL_MAX_RUN_MINUTES;

  async *scrapeAll(): AsyncGenerator<ScrapedCard> {
    // The roster gives each offer its seller's name for display. Sellers with no
    // MTG stock are still kept: an offer on an MTG card page is by definition
    // that seller's MTG stock, and dropping one because the roster's game list
    // disagrees would lose real prices.
    const sellers = await this.loadSellers();
    const sellerNames = new Map(sellers.map((s) => [s.locationId, s.locationName]));

    // Sitemaps are catalogue discovery, not a price source. Every run reads them
    // so newly listed cards are picked up even when nothing else is due.
    const discovered = await this.loadSitemapCards();
    if (discovered.length === 0) throw new Error("Game Locker MTG sitemaps returned no cards");
    this.crawlStats.targetsDiscovered = discovered.length;

    const pages = discovered.map((card) => ({
      pageKey: canonicalPageKey(card.url),
      pageUrl: card.url,
      // Diagnostic only, and never allowed to fail a crawl: a malformed lastmod is
      // not a reason to lose a night's prices.
      sitemapLastmod: card.lastmod && !Number.isNaN(Date.parse(card.lastmod)) ? card.lastmod : null,
    }));
    const discoveredKeys = new Set(pages.map((page) => page.pageKey));
    const tracked = await loadTrackedPages(GAMELOCKER_STORE_ID);
    // Only new targets are inserted. Pushing 100k rows through ON CONFLICT four
    // times a day is 100k index probes for nothing on a disk that does ~40 IOPS.
    await registerDiscoveredPages(
      GAMELOCKER_STORE_ID,
      pages.filter((page) => !tracked.has(page.pageKey)),
    );

    // Demand may only bring a page forward. It is loaded once per run and applied
    // as a single set-based update; with no recent searches the pass is a no-op and
    // scheduling is identical to a demand-blind run.
    const demand = await this.loadDemandNames();
    if (demand.size > 0) {
      const slugs = [...demand].map((name) => name.replace(/\s+/g, "-"));
      const marked = await applyDemandPriority(GAMELOCKER_STORE_ID, slugs, GL_DEMAND_REFRESH_HOURS).catch(() => 0);
      this.crawlStats.demandPages = marked;
    }

    // Sitemap absence is only a prompt to re-verify the exact page, never proof
    // that its offers disappeared. A missing sitemap shard must not bulk-delist a
    // third of the catalogue. Newly absent pages are flagged pending and made due
    // so their own card page confirms; orphaned published URLs are registered the
    // same way so a retirement lost to an earlier partial run still heals.
    const published = await db.execute<{ url: string | null }>(sql`
      SELECT DISTINCT url FROM store_prices
      WHERE store_id = ${GAMELOCKER_STORE_ID} AND in_stock AND url IS NOT NULL
    `).catch((err) => {
      this.log.warn({ err }, "Could not load published Game Locker URLs for sitemap check");
      return [] as { url: string | null }[];
    });
    const publishedKeys = new Map<string, string>();
    for (const row of published) {
      if (!row.url) continue;
      const pageKey = canonicalPageKey(row.url);
      if (!discoveredKeys.has(pageKey)) publishedKeys.set(pageKey, row.url);
    }
    let retireGuardTripped = false;
    let sitemapPending = 0;
    let sitemapReturned = 0;
    const baseline = Math.max(tracked.size, publishedKeys.size);
    if (baseline > 0) {
      if (discovered.length < baseline / 2) {
        retireGuardTripped = true;
        this.log.warn({ discovered: discovered.length, tracked: tracked.size, published: publishedKeys.size },
          "Game Locker sitemap shrank sharply — not queueing any sitemap absence");
      } else {
        const absentTracked = [...tracked.keys()].filter((pageKey) => !discoveredKeys.has(pageKey));
        const orphanPublished = [...publishedKeys.entries()].filter(([pageKey]) => !tracked.has(pageKey));
        const membership = await reconcileSitemapMembership(GAMELOCKER_STORE_ID, discoveredKeys, absentTracked);
        sitemapPending = membership.pending + orphanPublished.length;
        sitemapReturned = membership.returned;
        if (orphanPublished.length > 0) {
          await registerPendingSitemapPages(GAMELOCKER_STORE_ID,
            orphanPublished.map(([pageKey, pageUrl]) => ({ pageKey, pageUrl })));
        }
      }
    }
    const knownCount = new Set([...tracked.keys(), ...discoveredKeys, ...publishedKeys.keys()]).size;

    // Pre-run freshness, so "how stale was the catalogue" is visible in the log
    // rather than only "how many pages did this run fetch".
    const before = await verificationAges(GAMELOCKER_STORE_ID).catch(() => ({ overdue: 0, oldestHours: null }));
    const distribution = await classificationDistribution(GAMELOCKER_STORE_ID)
      .catch((): { counts: Record<string, number>; overdue: number; known: number } =>
        ({ counts: {}, overdue: 0, known: tracked.size }));

    // Start the wall-clock budget now, not at process start: the run's cost is the
    // crawl, and a loaded/slow sitemap should not eat into it.
    this.deadline = Date.now() + this.budgetMinutes * 60_000;
    this.budgetExhausted = false;

    // Only due targets are fetched. A page not in this list is not "checked and
    // unchanged" — it is untouched, and runStore preserves its offers exactly.
    const { pages: duePages, due: dueCount } = await selectDuePages(GAMELOCKER_STORE_ID, GL_MAX_PAGES_PER_RUN);
    // Validate that the configured cadence is achievable before pretending it is.
    const budget = assessRefreshBudget({
      knownPages: distribution.known,
      offerBearingPages: Math.max(0, distribution.known - (distribution.counts.empty ?? 0)),
      duePages: dueCount,
      maxPagesPerRun: GL_MAX_PAGES_PER_RUN,
      pagesPerSecond: this.pageRate,
      maxRunMinutes: Math.max(1, this.budgetMinutes),
      runsPerDay: Math.max(1, Math.round((24 * 60) / (SOURCE_INTERVAL_MINUTES.game_locker ?? 240))),
      maxAgeHours: GL_MAX_VERIFICATION_AGE_HOURS,
      emptyHours: GL_EMPTY_REFRESH_HOURS,
      restockHours: GL_RESTOCK_REFRESH_HOURS,
      demandHours: GL_DEMAND_REFRESH_HOURS,
    });
    if (!budget.achievable) {
      this.log.warn(
        { capacity_per_run: budget.capacityPerRun, capacity_per_day: budget.capacityPerDay,
          required_per_day: Math.round(budget.requiredPerDay), warnings: budget.warnings },
        "Game Locker refresh budget is insufficient for the configured intervals",
      );
    }
    this.log.info(
      { known: distribution.known, classes: distribution.counts, due: dueCount,
        capacity_per_run: budget.capacityPerRun, budget_minutes: this.budgetMinutes,
        demand_cards: demand.size, demand_pages: this.crawlStats.demandPages ?? 0 },
      "Game Locker schedule",
    );
    const bounded = GL_MAX_CARDS > 0 && GL_MAX_CARDS < duePages.length;
    const work = bounded ? duePages.slice(0, GL_MAX_CARDS) : duePages;
    const truncated = bounded;
    if (bounded) {
      // A truncated crawl publishes a partial catalogue as though it were the
      // whole store, which is the trap run-all.ts documents. Only a deliberate
      // bounded test run should set this, so it is loud.
      this.log.warn({ cap: work.length, due: dueCount },
        "GL_MAX_CARDS truncates the Game Locker crawl — this run verifies only part of the catalogue");
    }
    this.crawlStats.targetsSkipped = Math.max(0, knownCount - work.length);
    this.crawlStats.requestsSkipped = Math.max(0, knownCount - work.length);

    const limiter = new PageRateLimiter(this.pageRate);
    const started = Date.now();
    const maxAgeMs = GL_MAX_VERIFICATION_AGE_HOURS * 3_600_000;
    let fetched = 0;
    let offers = 0;
    let consecutiveFailures = 0;
    const failed: DuePage[] = [];

    const readPage = async (page: DuePage): Promise<PageResult> => {
      // Checked by the worker before it touches the network, so an expired budget
      // costs no request at all — not even the first one after it passes.
      if (!this.hasTimeRemaining()) return { page, items: [], failed: false, skipped: true };
      const expectedCatalogueId = catalogueIdFromPageUrl(page.pageUrl);
      if (!expectedCatalogueId) {
        this.log.warn({ url: page.pageUrl }, "Game Locker page URL has no catalogue id — deferring");
        return { page, items: [], failed: true, error: "missing_catalogue_id" };
      }
      try {
        const parsed = readCardPage(await this.fetchCardPage(page.pageUrl, limiter), expectedCatalogueId);
        if (!parsed.inventoryComplete) {
          this.log.warn({ url: page.pageUrl, items: parsed.items.length },
            "Game Locker card page returned incomplete inventory — deferring");
          return { page, items: [], failed: true, error: "incomplete_inventory" };
        }
        return { page, items: parsed.items, failed: false };
      } catch (err) {
        const notFound = err instanceof Error && /^HTTP (404|410)\b/.test(err.message);
        if (!isTransientFetchError(err) && !notFound) throw err;
        this.log.warn({ url: page.pageUrl, err: String(err) }, "Game Locker page could not be confirmed — deferring");
        return { page, items: [], failed: true, error: notFound ? "not_found" : String(err) };
      }
    };

    /**
     * Yield a verified page's offers and record what the page now looks like.
     *
     * Three digests are produced: the whole offer set (any change), the commercial
     * price fields, and stock/quantity. That is what lets the scheduler count price
     * movement and stock movement separately instead of treating every change as
     * one undifferentiated event.
     *
     * The observation is buffered by the adapter and drained by runStore *after* the
     * page's offers have been yielded, so it can never be staged before them.
     */
    const consume = async function* (this: GameLockerScraper, result: PageResult): AsyncGenerator<ScrapedCard> {
      const cards: ScrapedCard[] = [];
      for (const item of result.items) cards.push(...toCards(item, result.page.pageUrl, sellerNames));
      const priceParts = cards.map((card) => [
        card.sourceVariantId ?? "", card.sellerId ?? "", card.condition ?? "", card.price,
      ].join("|"));
      const stockParts = cards.map((card) => [
        card.sourceVariantId ?? "", card.sellerId ?? "", card.condition ?? "",
        card.inventoryQuantity ?? "", card.inStock ? "in" : "out",
      ].join("|"));
      this.pageObservations.push({
        pageKey: result.page.pageKey,
        pageUrl: result.page.pageUrl,
        verified: true,
        offers: cards.length,
        fingerprint: offersFingerprint(cards.map((card) => [
          card.sourceVariantId ?? "", card.sellerId ?? "", card.condition ?? "",
          card.price, card.inventoryQuantity ?? "", card.inStock ? "in" : "out",
        ].join("|"))),
        priceFingerprint: offersFingerprint(priceParts),
        stockFingerprint: offersFingerprint(stockParts),
        priority: cards.some((card) => demand.has(normalizeName(card.rawName))) ? 1 : 0,
      });
      for (const card of cards) {
        offers++;
        yield card;
      }
    }.bind(this);

    // A worker pool, not fixed batches. With batches, one stalled page held every
    // worker behind the batch barrier; mapConcurrentStream keeps `concurrency`
    // requests in flight and applies backpressure at 2x that many finished pages,
    // so memory stays bounded without a barrier.
    // If the first screenful of work all failed, the crawl is blocked rather than
    // unlucky, and must leave yesterday's inventory alone. Beyond that, isolated
    // failures are deferred and retried once.
    const failFastAfter = Math.min(this.pageConcurrency, work.length, 20);
    for await (const result of mapConcurrentStream(work, this.pageConcurrency, readPage)) {
      if (result.skipped) {
        // Each worker stops itself before fetching; this branch only ends the
        // consumer so the generator stops pulling.
        this.budgetExhausted = true;
        this.log.warn({ fetched, remaining: work.length - fetched },
          "Game Locker time budget reached — stopping new page requests");
        break;
      }
      if (result.failed) {
        failed.push(result.page);
        consecutiveFailures++;
        if (fetched === 0 && consecutiveFailures >= failFastAfter) {
          throw new Error("Every Game Locker page is failing; inventory retained");
        }
      } else {
        consecutiveFailures = 0;
        fetched++;
        this.crawlStats.targetsVerified++;
        yield* consume(result);
        if (fetched % 600 < this.pageConcurrency) {
          const seconds = (Date.now() - started) / 1000;
          this.log.info(
            { cards: fetched, due: work.length, offers, seconds: Math.round(seconds),
              pages_per_second: Number((fetched / seconds).toFixed(1)) },
            "Game Locker progress",
          );
        }
      }
      // The result in hand has been processed, so stopping here loses nothing.
      // Breaking out of `mapConcurrentStream` stops the workers taking new targets
      // and awaits the requests already in flight, which is exactly "finish
      // outstanding work safely". Everything not reached stays due.
      if (!this.hasTimeRemaining()) {
        this.budgetExhausted = true;
        this.log.warn({ fetched, remaining: work.length - fetched },
          "Game Locker time budget reached — stopping new page requests");
        break;
      }
    }

    // One bounded retry pass gives isolated origin errors time to recover. It is
    // skipped once the budget is spent: a retry is new work, and the pages keep
    // their previous state so the next run re-attempts them.
    const stillFailing: DuePage[] = [];
    let retried = 0;
    if (this.budgetExhausted) {
      stillFailing.push(...failed);
    } else if (failed.length > 0) {
      for await (const result of mapConcurrentStream(failed, Math.min(this.pageConcurrency, 3), readPage)) {
        retried++;
        if (result.failed) {
          stillFailing.push(result.page);
          this.pageObservations.push({
            pageKey: result.page.pageKey,
            pageUrl: result.page.pageUrl,
            verified: false,
            offers: 0,
            fingerprint: null,
            error: result.error,
          });
          continue;
        }
        fetched++;
        this.crawlStats.targetsVerified++;
        yield* consume(result);
      }
    }

    // Completeness is about the freshness horizon, not about this run having
    // fetched everything. A page last verified 20 minutes ago is covered even if
    // it was not due; a page this run never reached, or whose last verification is
    // older than the ceiling, is not.
    const cutoff = Date.now() - maxAgeMs;
    const attempted = fetched + stillFailing.length;
    const neverAttempted = Math.max(0, dueCount - attempted);
    let overAge = neverAttempted;
    for (const page of stillFailing) {
      if (!page.lastVerifiedAt || page.lastVerifiedAt.getTime() < cutoff) overAge++;
    }
    this.crawlStats.targetsOverdue = overAge;
    this.crawlComplete = !truncated && !retireGuardTripped && !this.budgetExhausted && overAge === 0;

    this.log.info(
      { due: dueCount, fetched, skipped_not_due: this.crawlStats.requestsSkipped,
        failed_pages: stillFailing.length, retried, overdue: overAge, offers,
        pre_run_oldest_hours: before.oldestHours === null ? null : Math.round(before.oldestHours),
        pre_run_overdue: before.overdue,
        sitemap_pending: sitemapPending, sitemap_returned: sitemapReturned, complete: this.crawlComplete,
        budget_exhausted: this.budgetExhausted,
        sellers: sellers.filter((s) => s.games.includes(1)).length,
        http_requests: this.crawlStats.httpRequests,
        seconds: Math.round((Date.now() - started) / 1000) },
      "Game Locker finished",
    );
  }

  /**
   * Card names users have searched for recently.
   *
   * Demand only ever *shortens* a page's interval, and a run with no demand data
   * (or a failed query) schedules exactly as it would without this. Correctness
   * never depends on user activity: an undemanded page is still bounded by its
   * class and the verification-age ceiling.
   */
  private async loadDemandNames(): Promise<Set<string>> {
    try {
      const rows = await db.execute<{ name: string }>(sql`
        SELECT c.name
        FROM card_searches cs
        JOIN cards c ON c.id = cs.card_id
        WHERE cs.searched_at >= now() - (${GL_DEMAND_WINDOW_DAYS})::int * INTERVAL '1 day'
        GROUP BY c.name
        ORDER BY count(*) DESC
        LIMIT ${GL_DEMAND_MAX_CARDS}
      `);
      return new Set(rows.map((row) => normalizeName(row.name)));
    } catch (err) {
      // Demand is an optimisation; a missing table or slow query must not stop a crawl.
      this.log.warn({ err }, "Could not load demand data — scheduling without it");
      return new Set();
    }
  }

  /**
   * One paced card-page fetch, with the store's burst limit handled.
   *
   * Game Locker answers a sustained burst with a 403 challenge rather than a
   * 429, and `BaseScraper` treats a 403 as a refusal — correct for a store that
   * has blocked us, wrong here: the challenge clears in about a minute and the
   * same URL then returns 200. So the crawl paces itself and cools down instead
   * of failing two hours of work. Anything other than a challenge propagates.
   */
  private async fetchCardPage(url: string, limiter: PageRateLimiter): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      await limiter.take();
      try {
        return await this.fetchHtmlDirect(url);
      } catch (err) {
        const challenge = err instanceof ChallengeDetectedError || /HTTP 403/.test(String(err));
        if (!challenge || attempt >= GL_CHALLENGE_ATTEMPTS) throw err;
        const cooldown = GL_CHALLENGE_COOLDOWN_MS * attempt;
        this.log.warn({ url, attempt, cooldown }, "Game Locker challenged the crawl — cooling down");
        await new Promise((resolve) => setTimeout(resolve, cooldown));
      }
    }
  }

  private async loadSellers(): Promise<GameLockerSeller[]> {
    const html = await this.fetchHtmlDirect(`${GAMELOCKER_BASE}/stores`);
    return readSellers(html);
  }

  private async loadSitemapCards(): Promise<{ setSlug: string; url: string; lastmod: string | null }[]> {
    const index = await this.fetchTextPlain(`${SITEMAP_HOST}/sitemaps/sitemap-index.xml`, "application/xml");
    const maps = (index.match(/https:\/\/gamelocker\.co\/sitemaps\/magic-the-gathering-\d+\.xml/g) ?? []);
    if (maps.length === 0) throw new Error("Game Locker MTG sitemaps missing");
    const out: { setSlug: string; url: string; lastmod: string | null }[] = [];
    for (const map of maps) {
      out.push(...readSitemapCards(await this.fetchTextPlain(map, "application/xml")));
    }
    return out;
  }
}

// Local indirection keeps the logger call site short.
function loggerFor(store: string) {
  return logger.child({ component: "gamelocker", store });
}
