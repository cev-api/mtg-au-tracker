import type { ScrapedCard } from "@mtg-au/shared";
import { BaseScraper } from "./base-scraper.js";
import type { PageScheduleConfig } from "../lib/page-state.js";
import { offersFingerprint } from "../matching/identity.js";

const HOST = "https://www.bzaar.com.au";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATES = new Set(["NSW", "VIC", "QLD", "SA", "WA", "TAS", "NT", "ACT"]);
const CONDITIONS: Record<string, string> = { NM: "NM", LP: "LP", MP: "MP", HP: "HP", DMG: "DMG", D: "DMG" };
// Every special label below was checked against a live listing's Scryfall
// promo_types. An unrecognised label must remain unverified, not become foil.
const SPECIAL_PROMO: Record<string, string> = { surge_foil: "surgefoil", textured_foil: "textured", chocobo_track_foil: "chocobotrackfoil",
  galaxy_foil: "galaxyfoil", fracture_foil: "fracturefoil", silver_scroll_foil: "silverscroll", halo_foil: "halofoil",
  rainbow_foil: "rainbowfoil", confetti_foil: "confettifoil", step_and_compleat_foil: "stepandcompleat",
  neon_ink_foil: "neonink", first_place_foil: "firstplacefoil", mana_foil: "manafoil", raised_foil: "raisedfoil" };
const FINISH: Record<string, "foil" | "nonfoil" | "etched"> = { nonfoil: "nonfoil", foil: "foil", etched: "etched",
  ...Object.fromEntries(Object.keys(SPECIAL_PROMO).map((label) => [label, "foil" as const])) };

export interface BzaarCard { bzaar_id: string; scryfall_id: string; name: string; set_name: string; set_code: string; collector_number: string; finish: string }
export interface BzaarListing { listing_id: string; seller_id: string; seller_name: string; seller_state: string; condition: string; finish: string; language: string; quantity: number; price_cents: number; shipping_cents?: number | null }

function cardUrl(card: BzaarCard): string {
  const query = new URLSearchParams({ scryfall_id: card.scryfall_id, card: card.name, finish: card.finish, edition: card.set_name });
  return `${HOST}/marketplace/card?${query}`;
}

/** Map only source-confirmed domestic offers with an exact printing and finish. */
export function parseBzaarListing(card: BzaarCard, listing: BzaarListing): ScrapedCard | null {
  const finish = FINISH[listing.finish], condition = CONDITIONS[listing.condition?.toUpperCase()];
  if (!UUID.test(card.bzaar_id ?? "") || !UUID.test(card.scryfall_id ?? "") || !UUID.test(listing.listing_id ?? "") ||
      !UUID.test(listing.seller_id ?? "") || !listing.seller_name?.trim() || !STATES.has(listing.seller_state?.toUpperCase()) ||
      !card.name || !card.set_name || !card.set_code || !card.collector_number || listing.finish !== card.finish || !finish || !condition ||
      !/^[a-z]{2}$/i.test(listing.language ?? "") || !Number.isSafeInteger(listing.quantity) || listing.quantity < 1 ||
      !Number.isSafeInteger(listing.price_cents) || listing.price_cents < 1 ||
      (listing.shipping_cents != null && (!Number.isSafeInteger(listing.shipping_cents) || listing.shipping_cents < 0))) return null;
  const sourceUrl = cardUrl(card);
  return { rawName: card.name, sourceTitle: `${card.name} ${listing.finish.replace(/_/g, " ")}`,
    scryfallId: card.scryfall_id, requiresExactPrinting: true, requireExactLanguage: true, language: listing.language.toLowerCase(),
    ...(SPECIAL_PROMO[listing.finish] ? { requiredPromoType: SPECIAL_PROMO[listing.finish] } : {}),
    setCode: card.set_code.toLowerCase(), setName: card.set_name, collectorNumber: card.collector_number,
    finish, isFoil: finish !== "nonfoil", condition, price: (listing.price_cents / 100).toFixed(2), priceType: "sell", inStock: true,
    inventoryQuantity: listing.quantity, shippingCost: listing.shipping_cents == null ? null : (listing.shipping_cents / 100).toFixed(2),
    sellerId: listing.seller_id, sellerName: listing.seller_name, sourceProductId: card.bzaar_id,
    sourceVariantId: listing.listing_id, sourceUrl, sourcePageKey: sourceUrl };
}

type BrowsePage = { results?: BzaarCard[]; counts?: { bzaar_id: string; listing_count: number }[]; hasMore?: boolean; nextOffset?: number };

/** Refreshes bounded printing pages; full browse discovers pages but never retires them. */
export class BzaarIncrementalScraper extends BaseScraper {
  protected override readonly browserFallback = false;
  protected override readonly rateLimitMs = 1000;
  override preservePagesWithUnmatched = true;
  unsupportedFinishes = 0;
  override pageSchedule: PageScheduleConfig = { changedHours: 24, stableHours: 24, emptyHours: 168,
    maxAgeHours: 24, failureRetryMinutes: 60, restockHours: 24, demandHours: 24 };
  constructor(private readonly storeId = "bzaar", private readonly pageLimit = 1500) {
    super();
    if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 2000) throw new Error("Invalid Bzaar refresh budget");
  }
  async *scrapeAll(): AsyncGenerator<ScrapedCard> {
    const { loadTrackedPages, registerDiscoveredPages, selectDuePages } = await import("../lib/page-state.js");
    const discovered = new Map<string, { card: BzaarCard; expected: number }>();
    const printingIds = new Set<string>();
    let offset = 0, complete = false;
    for (let page = 0; page < 100; page++) {
      const data = await this.postJson<BrowsePage>(`${HOST}/api/marketplace/browse`,
        { tab: "newly-listed", limit: 60, offset, in_stock_only: true, include_memorabilia: false });
      if (!Array.isArray(data.results) || data.results.length > 60 || !Array.isArray(data.counts) ||
          typeof data.hasMore !== "boolean" || !Number.isSafeInteger(data.nextOffset) ||
          (data.hasMore && (data.nextOffset! <= offset || !data.results.length))) throw new Error("Malformed Bzaar browse response");
      const counts = new Map(data.counts.map((count) => [count.bzaar_id, count.listing_count]));
      if (counts.size !== data.counts.length) throw new Error("Repeated Bzaar browse count");
      for (const card of data.results) {
        const count = counts.get(card.bzaar_id);
        if (!UUID.test(card.bzaar_id ?? "") || !UUID.test(card.scryfall_id ?? "") || !card.finish ||
            !card.name || !card.set_name || !card.set_code || !card.collector_number || !Number.isSafeInteger(count) || count! < 1)
          throw new Error("Invalid Bzaar browse printing");
        // Keep unknown treatments out of publication without failing the rest of
        // the catalogue. They are not evidence that old observations disappeared.
        if (!FINISH[card.finish]) { this.unsupportedFinishes++; continue; }
        const key = cardUrl(card);
        if (discovered.has(key) || printingIds.has(card.bzaar_id)) throw new Error("Repeated Bzaar browse printing");
        printingIds.add(card.bzaar_id);
        discovered.set(key, { card, expected: count! });
      }
      if (!data.hasMore) { complete = true; break; }
      offset = data.nextOffset!;
    }
    if (!complete) throw new Error("Bzaar browse pagination limit exceeded");
    this.crawlStats.targetsDiscovered = discovered.size;
    const tracked = await loadTrackedPages(this.storeId);
    await registerDiscoveredPages(this.storeId, [...discovered.keys()].filter((key) => !tracked.has(key)).map((key) => ({ pageKey: key, pageUrl: key })));
    const due = await selectDuePages(this.storeId, this.pageLimit);
    this.crawlStats.targetsSkipped = Math.max(0, new Set([...tracked.keys(), ...discovered.keys()]).size - due.pages.length);
    for (const page of due.pages) {
      const parsed = new URL(page.pageUrl), id = parsed.searchParams.get("scryfall_id"), finish = parsed.searchParams.get("finish");
      if (parsed.origin !== HOST || parsed.pathname !== "/marketplace/card" || !id || !UUID.test(id) || !finish || !FINISH[finish]) throw new Error("Invalid tracked Bzaar page");
      const details = await this.fetchJson<{ listings?: BzaarListing[] }>(`${HOST}/api/listings/by-card?${new URLSearchParams({ scryfall_id: id, finish })}`);
      if (!Array.isArray(details.listings)) throw new Error("Malformed Bzaar listing response");
      const current = discovered.get(page.pageKey);
      const seen = new Set<string>(), offers: ScrapedCard[] = [];
      let safe = current ? details.listings.length === current.expected : details.listings.length === 0;
      for (const listing of details.listings) {
        if (!listing.listing_id || seen.has(listing.listing_id)) { safe = false; continue; }
        seen.add(listing.listing_id);
        const offer = current ? parseBzaarListing(current.card, listing) : null;
        if (offer) offers.push(offer); else safe = false;
      }
      for (const offer of offers) yield offer;
      this.pageObservations.push({ pageKey: page.pageKey, pageUrl: page.pageUrl, verified: safe, offers: offers.length,
        fingerprint: safe ? offersFingerprint(offers.map((offer) => [offer.sourceVariantId, offer.price, offer.condition, offer.inventoryQuantity].join("|"))) : null,
        ...(safe ? {} : { error: "incomplete_or_ambiguous_listings" }) });
      if (safe) this.crawlStats.targetsVerified++;
    }
  }
}

/** Explicitly bounded marketplace sample. It must not reconcile unseen inventory. */
export class BzaarScraper extends BaseScraper {
  protected override readonly browserFallback = false;
  protected override readonly rateLimitMs = 1000;
  constructor(private readonly limit = 3, private readonly offset = 0) {
    super(); this.crawlComplete = false;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 60 || !Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid Bzaar batch bounds");
  }
  async *scrapeAll(): AsyncGenerator<ScrapedCard> {
    const page = await this.postJson<{ results?: BzaarCard[]; hasMore?: boolean; nextOffset?: number }>(`${HOST}/api/marketplace/browse`,
      { tab: "newly-listed", limit: this.limit, offset: this.offset, in_stock_only: true, include_memorabilia: false });
    if (!Array.isArray(page.results) || page.results.length > this.limit || typeof page.hasMore !== "boolean" ||
        !Number.isSafeInteger(page.nextOffset) || (page.hasMore && page.nextOffset! <= this.offset)) throw new Error("Malformed Bzaar browse response");
    const cards = new Set<string>(), listings = new Set<string>();
    for (const card of page.results) {
      if (!UUID.test(card.scryfall_id ?? "") || !card.finish || cards.has(card.bzaar_id)) throw new Error("Invalid or repeated Bzaar printing");
      cards.add(card.bzaar_id);
      if (!FINISH[card.finish]) continue;
      const params = new URLSearchParams({ scryfall_id: card.scryfall_id, finish: card.finish });
      const response = await this.fetchJson<{ listings?: BzaarListing[] }>(`${HOST}/api/listings/by-card?${params}`);
      if (!Array.isArray(response.listings)) throw new Error("Malformed Bzaar listing response");
      for (const listing of response.listings) {
        if (listings.has(listing.listing_id)) throw new Error("Repeated Bzaar listing");
        listings.add(listing.listing_id);
        const offer = parseBzaarListing(card, listing);
        if (offer) yield offer;
      }
    }
  }
}
