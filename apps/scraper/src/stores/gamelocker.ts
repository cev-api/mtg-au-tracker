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
import * as cheerio from "cheerio";
import { normaliseCondition, normalizeSetName, stripVariant, type ScrapedCard } from "@mtg-au/shared";
import { normaliseLanguage } from "../lib/language.js";
import { logger } from "../lib/logger.js";
import { BaseScraper, ChallengeDetectedError, isTransientFetchError } from "./base-scraper.js";

export const GAMELOCKER_BASE = "https://gamelocker.co";
const SITEMAP_HOST = "https://media.gamelocker.co";

/** One catalogue row from the dehydrated react-query payload. */
export interface GameLockerItem {
  catalogueId: string;
  itemName: string;
  setName: string;
  cardNumber: string;
  variant: string;
  language: string;
  productType: string;
  isSingle: boolean;
  isFoil: boolean;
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

/** Brace-match every JSON object that begins with `marker` at its `{`. */
function jsonObjectsWith(text: string, marker: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf(marker, from);
    if (at === -1) return out;
    const start = text.lastIndexOf("{", at);
    if (start === -1) return out;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          out.push(text.slice(start, i + 1));
          from = i + 1;
          break;
        }
      }
    }
    if (from <= at) return out; // defensive: no progress
  }
}

/** Pull every catalogue item out of a set or card page. */
export function readCatalogueItems(html: string): GameLockerItem[] {
  const byId = new Map<string, GameLockerItem>();
  for (const flight of flightViews(html)) {
    for (const raw of jsonObjectsWith(flight, '"catalogueId":"')) {
      let item: GameLockerItem;
      try {
        item = JSON.parse(raw) as GameLockerItem;
      } catch {
        continue;
      }
      if (!item.catalogueId) continue;
      // A page dehydrates the same catalogue id more than once: a card page has
      // a detail entry (name, `prices`) and a separate offers entry that carries
      // only `catalogueId` + `locations`. Merge them, or the card loses every
      // seller it has.
      const prior = byId.get(item.catalogueId);
      if (!prior) {
        if (!item.itemName) continue;
        byId.set(item.catalogueId, item);
        continue;
      }
      const offers = [...(prior.listings ?? []), ...(prior.locations ?? []), ...(item.listings ?? []), ...(item.locations ?? [])];
      if (offers.length > 0) {
        prior.listings = dedupeOffers(offers);
        delete prior.locations;
      }
      if (!prior.variant && item.variant) prior.variant = item.variant;
      if (!prior.language && item.language) prior.language = item.language;
      if (!prior.isFoil && item.isFoil) prior.isFoil = true;
    }
  }
  return [...byId.values()];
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

/** Set slugs and their card URLs, from the public MTG sitemaps. */
export function readSitemapCards(xml: string): { setSlug: string; url: string }[] {
  const out: { setSlug: string; url: string }[] = [];
  for (const loc of xml.match(/<loc>([^<]+)<\/loc>/g) ?? []) {
    const url = loc.replace(/<\/?loc>/g, "");
    const m = /^https:\/\/gamelocker\.co\/cards\/magic-the-gathering\/([a-z0-9-]+)\//.exec(url);
    if (m) out.push({ setSlug: m[1], url });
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

export class GameLockerScraper extends BaseScraper {
  private readonly log = loggerFor("game_locker");

  async *scrapeAll(): AsyncGenerator<ScrapedCard> {
    // The roster gives each offer its seller's name for display. Sellers with no
    // MTG stock are still kept: an offer on an MTG card page is by definition
    // that seller's MTG stock, and dropping one because the roster's game list
    // disagrees would lose real prices.
    const sellers = await this.loadSellers();
    const sellerNames = new Map(sellers.map((s) => [s.locationId, s.locationName]));

    // Only per-card pages expose complete selling offers. Sitemap URLs define
    // the crawl; set-page aggregate prices cannot replace those requests.
    const urls = (await this.loadSitemapCards()).map((c) => c.url);
    if (urls.length === 0) throw new Error("Game Locker MTG sitemaps returned no cards");

    const concurrency = Math.max(1, Number(process.env.GL_CONCURRENCY ?? 5) || 5);
    const rate = Math.max(1, Number(process.env.GL_RATE ?? 4) || 4);
    const cap = Number(process.env.GL_MAX_CARDS ?? 0) || urls.length;
    if (cap < urls.length) {
      // A truncated crawl publishes a partial catalogue as though it were the
      // whole store, which is the trap run-all.ts documents. Only a deliberate
      // bounded test run should set this, so it is loud.
      this.log.warn(
        { cap, total: urls.length },
        "GL_MAX_CARDS truncates the Game Locker crawl — this run publishes a partial catalogue",
      );
    }
    const work = urls.slice(0, cap);
    // A bounded run has not seen the whole store, so nothing may be inferred
    // about the rows it skipped — run-all.ts preserves them as they were rather
    // than marking them out of stock.
    this.crawlComplete = cap >= urls.length;
    const limiter = new PageRateLimiter(rate);

    const started = Date.now();
    let fetched = 0;
    let offers = 0;
    const failedUrls: string[] = [];
    const readPage = async (url: string) => {
      try {
        return { url, items: readCatalogueItems(await this.fetchCardPage(url, limiter)), failed: false };
      } catch (err) {
        if (!isTransientFetchError(err)) throw err;
        this.log.warn({ url, err: String(err) }, "Game Locker page exhausted transient retries — deferring");
        return { url, items: [] as GameLockerItem[], failed: true };
      }
    };
    // A small window rather than one big Promise.all: 100k pages buffered at
    // once would hold every parsed item in the heap.
    const window = Math.min(work.length, concurrency);
    for (let at = 0; at < work.length; at += window) {
      const batch = work.slice(at, at + window);
      const pages = await Promise.all(batch.map(readPage));
      if (pages.every((page) => page.failed)) {
        throw new Error("Every Game Locker page in a batch failed; inventory retained");
      }
      for (const page of pages) {
        if (page.failed) {
          failedUrls.push(page.url);
          continue;
        }
        fetched++;
        for (const item of page.items) {
          for (const card of toCards(item, page.url, sellerNames)) {
            offers++;
            yield card;
          }
        }
      }
      if (fetched % 600 < window) {
        const seconds = (Date.now() - started) / 1000;
        this.log.info(
          { cards: fetched, total: work.length, offers, seconds: Math.round(seconds),
            pages_per_second: Number((fetched / seconds).toFixed(1)) },
          "Game Locker progress",
        );
      }
    }

    // A second bounded pass gives isolated origin errors time to recover. If a
    // page still fails, publish verified offers while retaining unseen inventory.
    let missingPages = 0;
    for (const url of failedUrls) {
      const page = await readPage(url);
      if (page.failed) {
        missingPages++;
        continue;
      }
      fetched++;
      for (const item of page.items) {
        for (const card of toCards(item, page.url, sellerNames)) {
          offers++;
          yield card;
        }
      }
    }
    if (missingPages) {
      this.crawlComplete = false;
      this.log.warn({ failed_pages: missingPages }, "Game Locker crawl incomplete — unseen inventory retained");
    }

    this.log.info(
      { cards: fetched, offers, failed_pages: missingPages, complete: this.crawlComplete,
        sellers: sellers.filter((s) => s.games.includes(1)).length,
        seconds: Math.round((Date.now() - started) / 1000) },
      "Game Locker finished",
    );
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

  private async loadSitemapCards(): Promise<{ setSlug: string; url: string }[]> {
    const index = await this.fetchTextPlain(`${SITEMAP_HOST}/sitemaps/sitemap-index.xml`, "application/xml");
    const maps = (index.match(/https:\/\/gamelocker\.co\/sitemaps\/magic-the-gathering-\d+\.xml/g) ?? []);
    if (maps.length === 0) throw new Error("Game Locker MTG sitemaps missing");
    const out: { setSlug: string; url: string }[] = [];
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
