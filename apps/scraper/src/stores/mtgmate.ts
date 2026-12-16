/**
 * MTG Mate scraper — https://www.mtgmate.com.au
 *
 * MTG Mate is a custom Rails + React app.
 *
 * Strategy:
 *   1. Fetch /magic_sets — set codes are embedded as "magic_sets/{code}" paths in the
 *      page HTML (JS bundles + data attrs). Extract via regex (~697 codes).
 *   2. For each set code, probe /magic_sets/{code}/data directly — no need to load the
 *      set HTML page first (Option A). 404 → set doesn't exist on MTG Mate, skip.
 *   3. Parse card entries from uuid_data and yield as ScrapedCard.
 *
 * Concurrency (Option B):
 *   Set codes are processed in parallel batches (default 3). This
 *   gives ~3× throughput vs sequential without hammering the server.
 *
 * Set code cache (Option E):
 *   After the first successful run, ProbeCache persists which set codes returned data.
 *   Daily runs probe only those ~100 codes instead of all ~697 (~2–4 min vs ~30 min).
 *   A full rescan runs every MTGMATE_FULL_SCAN_DAYS (default: 7) to pick up new sets.
 *   Cache row: scraper_cache."mtgmate-valid-sets"
 *
 * Data notes:
 *   - price is in cents (integer): 800 = $8.00 AUD
 *   - set_code is already Scryfall lowercase format: "dmu", "m11", etc.
 *   - finish: "Foil" | "Nonfoil"
 *   - condition: "Regular" = NM
 *   - quantity: 0 = out of stock
 */

import { type ScrapedCard, normaliseCondition } from "@mtg-au/shared";
import { BaseScraper } from "./base-scraper.js";
import { logger } from "../lib/logger.js";
import { MTGMATE_CONCURRENCY, MTGMATE_FULL_SCAN_DAYS, MTGMATE_REQUEST_DELAY_MS,
  MTGMATE_CHALLENGE_COOLDOWN_MS, MTGMATE_COOLDOWN_AFTER_FAILURES } from "../lib/config.js";
import { storeBaseUrl } from "./stores.config.js";
import { ProbeCache } from "../lib/probe-cache.js";

const MTGMATE_BASE_URL = storeBaseUrl("mtg_mate");
const log = logger.child({ component: "mtgmate" });

// Cache for known-good set codes. Avoids probing ~697 codes daily when only ~100 have data.
const CACHE_KEY = "mtgmate-valid-sets";

interface MtgMateCardEntry {
  uuid: string;
  name: string;
  price: number;     // cents
  set_name: string;
  set_code: string;  // Scryfall lowercase format
  rarity: string;
  quantity: number;
  finish: string;    // "Foil" | "Nonfoil"
  condition: string; // "Regular" = NM
  link_path: string; // e.g. "/cards/Lightning_Bolt/M11/149"
}

interface CardDataResponse {
  uuid_data: Record<string, MtgMateCardEntry>;
}

// Extract unique set codes from the /magic_sets listing page.
// Codes are embedded as "magic_sets/{code}" paths in JS bundles and data attrs —
// not as <a> links — so we use regex rather than Cheerio.
function parseSetCodes(html: string): string[] {
  const seen = new Set<string>();
  const codes: string[] = [];
  for (const match of html.matchAll(/magic_sets\/([a-z0-9]+)/g)) {
    const code = match[1];
    if (!seen.has(code)) {
      seen.add(code);
      codes.push(code);
    }
  }
  return codes;
}

// Extract collector number from link_path: "/cards/Lightning_Bolt/M11/149" → "149"
// Strips ":foil" suffix that MTG Mate appends to foil link_paths: "305:foil" → "305"
function parseCollectorNumber(linkPath: string): string | null {
  const parts = linkPath.split("/");
  const last = parts[parts.length - 1];
  const num = last?.split(":")[0];
  return num && num.length > 0 ? num : null;
}

export function mapEntry(entry: MtgMateCardEntry): ScrapedCard {
  const flags = entry.link_path.split("/").at(-1)?.split(":").slice(1).map((flag) => flag.toLowerCase()) ?? [];
  const language = flags.find((flag) => /^[a-z]{2,3}$/.test(flag)) ?? "en";
  const finish = flags.includes("etched") || /etched/i.test(entry.finish) ? "etched"
    : flags.includes("foil") || entry.finish === "Foil" ? "foil" : "nonfoil";
  return {
    rawName: entry.name,
    sourceTitle: `${entry.name} ${entry.finish}`,
    setCode: entry.set_code || null,
    setName: entry.set_name || null,
    collectorNumber: parseCollectorNumber(entry.link_path),
    price: (entry.price / 100).toFixed(2),
    priceType: "sell",
    condition: normaliseCondition(entry.condition),
    language,
    finish,
    isFoil: finish !== "nonfoil",
    inStock: entry.quantity > 0,
    inventoryQuantity: entry.quantity,
    stockQty: entry.quantity,
    sourceProductId: entry.uuid,
    sourceUrl: `${MTGMATE_BASE_URL}${entry.link_path}`,
  };
}

export class MtgMateScraper extends BaseScraper {
  // MTG Mate's edge rejects non-browser TLS fingerprints. A plain fetch() — or curl
  // with the same User-Agent — is answered with a Cloudflare challenge every time,
  // while a Chromium navigation to the same URL returns the JSON. Going straight to
  // the browser is therefore both faster and the only thing that works: the plain
  // attempt could never recover, and every set it tried burned a request.
  protected readonly browserOnlyJson = true;
  // No persistent profile: a profile that has been challenged once carries that
  // state into the next run and is challenged more, not less. Sessions are recycled
  // instead, which starts clean without keeping the flagged one.
  protected readonly browserProfile = null;
  // Cloudflare's budget for this host is tight: 4s spacing was measured clean over
  // 22 consecutive probes, while 0.5s spacing was challenged within minutes.
  protected readonly rateLimitMs = MTGMATE_REQUEST_DELAY_MS;

  // Fetch card data for one set code.
  //
  // Returns entries (possibly empty) when the set was successfully probed, and
  // null when the probe failed. The distinction matters for the cache: an empty
  // result is "MTG Mate doesn't stock this set", a failure is "we don't know",
  // and only the former should evict the code for a week.
  //
  // A 404 counts as an empty result — most Scryfall set codes genuinely don't
  // exist on MTG Mate, which is the whole reason the cache exists.
  private async fetchSetData(code: string): Promise<MtgMateCardEntry[] | null> {
    const url = `${MTGMATE_BASE_URL}/magic_sets/${code}/data`;
    try {
      const data = await this.fetchJson<CardDataResponse>(url);
      if (!data.uuid_data) return [];
      return Object.values(data.uuid_data);
    } catch (err: unknown) {
      const is404 = err instanceof Error && err.message.includes("HTTP 404");
      if (is404) return [];
      log.warn({ url, err: String(err) }, "Failed to fetch set data");
      return null;
    }
  }

  async *scrapeAll(): AsyncGenerator<ScrapedCard> {
    log.info("Fetching MTG Mate set list");
    const setsHtml = await this.fetchPage(`${MTGMATE_BASE_URL}/magic_sets`);
    const allCodes = parseSetCodes(setsHtml);

    if (allCodes.length === 0) {
      this.crawlComplete = false;
      // Usually a Cloudflare interstitial the headless browser didn't clear — the
      // title says which, so log it rather than leave a bare "0 cards".
      const title = setsHtml.match(/<title>([^<]*)/i)?.[1]?.trim() ?? null;
      log.error({ page_title: title, bytes: setsHtml.length }, "No set codes found on /magic_sets");
      return;
    }

    const cache = new ProbeCache({ key: CACHE_KEY, fullScanIntervalDays: MTGMATE_FULL_SCAN_DAYS });
    await cache.load();

    // An empty cache means the last full scan found nothing, so probing only the
    // cached codes would yield nothing until the next weekly scan. Rescan instead.
    const isFullScan = cache.needsFullScan() || cache.getValidKeys().length === 0;
    const codes = isFullScan ? allCodes : cache.getValidKeys();

    log.info(
      { total: allCodes.length, probing: codes.length, concurrency: MTGMATE_CONCURRENCY, isFullScan },
      "MTG Mate probe plan"
    );

    let scraped = 0;
    let withData = 0;
    let failed = 0;
    let consecutiveFailures = 0;
    const validCodes: string[] = [];

    // Process set codes in parallel batches
    for (let i = 0; i < codes.length; i += MTGMATE_CONCURRENCY) {
      const batch = codes.slice(i, i + MTGMATE_CONCURRENCY);

      const results = await Promise.all(batch.map((code) => this.fetchSetData(code)));

      for (let j = 0; j < batch.length; j++) {
        const entries = results[j];
        scraped++;
        // Probe failed — keep the code in the cache so a transient outage
        // doesn't drop a whole set from prices until the next full scan.
        if (entries === null) {
          failed++;
          consecutiveFailures++;
          this.crawlComplete = false;
          validCodes.push(batch[j]);
          // A challenge is not per-request: once it starts, every probe is refused
          // until the penalty lapses. Stop asking for a while instead of spending
          // the recovery window on guaranteed failures.
          if (consecutiveFailures >= MTGMATE_COOLDOWN_AFTER_FAILURES) {
            log.warn(
              { consecutive_failures: consecutiveFailures, cooldown_ms: MTGMATE_CHALLENGE_COOLDOWN_MS, scraped, total: codes.length },
              "MTG Mate is refusing requests — cooling down before continuing",
            );
            await new Promise((r) => setTimeout(r, MTGMATE_CHALLENGE_COOLDOWN_MS));
            consecutiveFailures = 0;
          }
          continue;
        }
        consecutiveFailures = 0;
        if (entries.length > 0) {
          withData++;
          validCodes.push(batch[j]);
          log.debug({ set_code: batch[j], card_count: entries.length, scraped, total: codes.length }, "Set data fetched");
          for (const entry of entries) {
            yield mapEntry(entry);
          }
        }
      }
    }

    if (isFullScan && withData === 0) {
      // Every probe 404'd or came back empty: MTG Mate misbehaving, not ~700 sets
      // gone at once. Saving that would blank a week of daily runs, so keep the old cache.
      log.error(
        { sets_probed: codes.length, sets_failed: failed },
        "MTG Mate full scan found no sets with data — keeping the previous set code cache",
      );
    } else if (isFullScan) {
      await cache.save(validCodes);
      log.info({ valid_codes_cached: validCodes.length }, "MTG Mate set code cache updated");
    }

    log.info(
      { sets_with_data: withData, sets_probed: codes.length, sets_failed: failed, isFullScan },
      "MTG Mate scrape complete",
    );
  }
}
