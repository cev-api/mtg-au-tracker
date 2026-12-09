import * as cheerio from "cheerio";
import { normaliseCondition, isKnownCondition, type ScrapedCard } from "@mtg-au/shared";
import { BaseScraper } from "./base-scraper.js";

export const CARD_CRITTER_ORIGIN = "https://cardcritter.com.au";
const AGENT = "ScryMarket/1.0 (AUD MTG price comparison; public HTML)";
type Json = Record<string, any>;
const types = (node: Json) => Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];

function structured(html: string): Json[] {
  const $ = cheerio.load(html);
  const nodes: Json[] = [];
  const visit = (value: any) => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") {
      nodes.push(value);
      if (value["@graph"]) visit(value["@graph"]);
    }
  };
  $('script[type="application/ld+json"]').each((_, element) => {
    visit(JSON.parse($(element).text()));
  });
  return nodes;
}

function publicUrl(value: string, base: string, product = false): URL {
  const url = new URL(value, base);
  if (url.origin !== CARD_CRITTER_ORIGIN || !(product ? /^\/mtg\/cards\/[^/]+\/?$/ : /^\/mtg\/?$/).test(url.pathname)) {
    throw new Error(`Unexpected Card Critter URL: ${url.origin}${url.pathname}`);
  }
  url.hash = "";
  return url;
}

/** Only catalogue/product HTML is collected. API and transactional paths are excluded. */
export function cardCritterRobotsAllows(text: string, path: string): boolean {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let group = { agents: [] as string[], rules: [] as { allow: boolean; path: string }[] };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const match = /^(user-agent|allow|disallow)\s*:\s*(.*)$/i.exec(line);
    if (!match) continue;
    if (match[1].toLowerCase() === "user-agent") {
      if (group.rules.length) { groups.push(group); group = { agents: [], rules: [] }; }
      group.agents.push(match[2].toLowerCase());
    } else if (match[2]) group.rules.push({ allow: match[1].toLowerCase() === "allow", path: match[2] });
  }
  groups.push(group);
  const specific = groups.filter((g) => g.agents.some((a) => a !== "*" && "scrymarket".startsWith(a)));
  const applicable = specific.length ? specific : groups.filter((g) => g.agents.includes("*"));
  const rules = applicable.flatMap((g) => g.rules).filter((r) => {
    const pattern = r.path.split("*").map((part) => part.replace(/[.+?^{}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp("^" + pattern.replace(/\$$/, "$" )).test(path);
  }).sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  return rules[0]?.allow ?? true;
}

export function parseCardCritterCatalogue(html: string, pageUrl: string) {
  const node = structured(html).find((n) => types(n).includes("CollectionPage"));
  const list = node?.mainEntity;
  if (!list || !types(list).includes("ItemList") || !Array.isArray(list.itemListElement)) throw new Error("Missing catalogue ItemList");
  const urls = [...new Set<string>(list.itemListElement.map((entry: Json) => {
    const value = entry.url ?? (typeof entry.item === "string" ? entry.item : entry.item?.url);
    if (typeof value !== "string") throw new Error("Catalogue item has no card URL");
    const url = publicUrl(value, pageUrl, true); url.search = ""; return url.href;
  }))];
  const total = Number.isSafeInteger(list.numberOfItems) && list.numberOfItems >= 0 ? list.numberOfItems as number : null;
  if (total === null) throw new Error("Missing catalogue completeness count");
  if (!urls.length && total !== 0) throw new Error("Empty catalogue without confirmed zero inventory");
  const current = Number(new URL(pageUrl).searchParams.get("page") ?? 1);
  const $ = cheerio.load(html);
  const candidates: { url: string; page: number; next: boolean }[] = [];
  $('a[href]').each((_, element) => {
    const link = new URL($(element).attr("href")!, pageUrl);
    if (link.origin !== CARD_CRITTER_ORIGIN || !/^\/mtg\/?$/.test(link.pathname) || link.searchParams.get("stock") !== "1") return;
    const page = Number(link.searchParams.get("page") ?? 1);
    const next = ($(element).attr("rel") ?? "").split(/\s+/).includes("next");
    if (Number.isSafeInteger(page) && page > 0 && (page > current || next)) {
      link.hash = ""; candidates.push({ url: link.href, page, next });
    }
  });
  candidates.sort((a, b) => Number(b.next) - Number(a.next) || a.page - b.page);
  const next = candidates[0];
  if (next && next.page !== current + 1) throw new Error("Catalogue pagination skips or repeats a page");
  return { urls, total, next: next?.url ?? null };
}

export function parseCardCritterProduct(html: string, pageUrl: string): ScrapedCard[] {
  const page = publicUrl(pageUrl, pageUrl, true);
  const product = structured(html).find((n) => types(n).includes("Product") &&
    (!n.url || publicUrl(n.url, pageUrl, true).pathname === page.pathname));
  if (!product || typeof product.name !== "string" || !product.offers) throw new Error("Missing product or selling offers");
  const wrapper = product.offers;
  const aggregate = !Array.isArray(wrapper) && types(wrapper).includes("AggregateOffer");
  const values = aggregate ? wrapper.offers : wrapper;
  if (aggregate && Array.isArray(values) && !values.length && /\/(OutOfStock|SoldOut)$/.test(wrapper.availability ?? "")) return [];
  const offers = Array.isArray(values) ? values : [values];
  if (!offers.length) throw new Error("No individual offers or confirmed sold-out inventory");
  const result = new Map<string, ScrapedCard>();
  for (const offer of offers) {
    if (!offer || !types(offer).includes("Offer")) throw new Error("Aggregate has no individual selling Offer");
    if ((offer.priceCurrency ?? wrapper.priceCurrency) !== "AUD" || !/^\d+(?:\.\d{1,2})?$/.test(String(offer.price)) || Number(offer.price) <= 0) throw new Error("Invalid individual AUD selling price");
    if (typeof offer.url !== "string") throw new Error("Offer has no purchase URL");
    const url = publicUrl(offer.url, pageUrl, true);
    if (url.pathname !== page.pathname || !/^\d+$/.test(url.searchParams.get("copy") ?? "")) throw new Error("Offer has no verified copy ID");
    const availability = /\/(InStock|OutOfStock|SoldOut|Discontinued)$/.exec(offer.availability ?? "")?.[1];
    if (!availability) throw new Error("Missing or unknown offer availability");
    const parts = String(offer.name ?? "").split(/\s*·\s*/);
    const printing = /^(.+?)\s+((?:[a-z0-9]+-)?\d+[a-z]?)$/i.exec(parts[0]);
    const condition = normaliseCondition(parts.at(-1) ?? "");
    const details = parts.slice(1, -1).map((p) => p.trim().toLowerCase());
    const foil = details.includes("foil"), etched = details.includes("etched") || details.includes("etched foil");
    // The verified source labels ordinary copies without a finish suffix and foil
    // copies explicitly. Language remains unstated unless an offer supplies it;
    // unstated language uses the repository's existing English matching rule.
    const language = details.includes("japanese") ? "ja" : details.includes("english") ? "en" : undefined;
    const unknown = details.some((p) => !["foil", "etched", "etched foil", "nonfoil", "non-foil", "english", "japanese"].includes(p));
    const conflicting = (foil && etched) || ((foil || etched) && details.some((p) => p === "nonfoil" || p === "non-foil")) ||
      (details.includes("japanese") && details.includes("english"));
    const unmatchedReason = !printing || !condition || !isKnownCondition(condition) || unknown || conflicting ? "Unverified printing/condition/finish/language in offer name" : undefined;
    const card: ScrapedCard = { rawName: product.name, setCode: null, setName: printing?.[1] ?? null,
      collectorNumber: printing?.[2] ?? null, price: Number(offer.price).toFixed(2), priceType: "sell", condition,
      isFoil: foil || etched, finish: etched ? "etched" : foil ? "foil" : "nonfoil", language,
      sourceVariantId: url.searchParams.get("copy"),
      inStock: availability === "InStock", sourceUrl: url.href, ...(unmatchedReason ? { unmatchedReason } : {}) };
    const copyId = url.searchParams.get("copy")!;
    const previous = result.get(copyId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(card)) throw new Error("Conflicting data for the same copy ID");
    result.set(copyId, card);
  }
  return [...result.values()].sort((a, b) => Number(a.price) - Number(b.price));
}

export class CardCritterScraper extends BaseScraper {
  confirmedEmpty = false;
  async *scrapeAll(): AsyncGenerator<ScrapedCard> {
    this.confirmedEmpty = false;
    const robots = await this.fetchHtmlDirect(CARD_CRITTER_ORIGIN + "/robots.txt", AGENT);
    const allowed = (url: string) => {
      const u = new URL(url);
      if (!cardCritterRobotsAllows(robots, u.pathname + u.search)) throw new Error(`Card Critter robots disallows ${u.pathname}`);
    };
    let next: string | null = CARD_CRITTER_ORIGIN + "/mtg?stock=1";
    const pages = new Set<string>(), cards = new Set<string>();
    let expected = 0, emitted = 0;
    while (next) {
      if (pages.has(next)) throw new Error("Repeated catalogue pagination URL");
      pages.add(next); allowed(next);
      const parsed = parseCardCritterCatalogue(await this.fetchHtmlDirect(next, AGENT), next);
      expected = Math.max(expected, parsed.total ?? 0);
      for (const url of parsed.urls) {
        if (cards.has(url)) continue;
        cards.add(url); allowed(url);
        for (const card of parseCardCritterProduct(await this.fetchHtmlDirect(url, AGENT), url)) { emitted++; yield card; }
      }
      next = parsed.next;
    }
    if (cards.size < expected) throw new Error(`Incomplete catalogue: ${cards.size}/${expected} card URLs`);
    this.confirmedEmpty = emitted === 0;
  }
}
