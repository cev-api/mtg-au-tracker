/**
 * Stable identity for source products and offers.
 *
 * Two different questions are answered here, and conflating them is how a cache
 * starts returning wrong prices:
 *
 *  - **source key** — which upstream thing is this? A variant id is the finest
 *    identity a source gives us; a product id groups variants; a URL is the last
 *    resort. The key must be stable across runs or nothing can be reused.
 *  - **identity fingerprint** — which *matching inputs* did the source supply?
 *    A product id keeps its value when the shop renames the card or changes the
 *    finish, so the key alone cannot tell us whether a cached printing is still
 *    the right answer. The fingerprint covers every field `matchSourceCard()`
 *    reads, and a mismatch invalidates the mapping.
 *
 * Price, condition, stock and quantity are deliberately absent: they are the
 * commercial offer, not the card's identity, and changing them must never cause
 * a rematch.
 */

import type { ScrapedCard } from "@mtg-au/shared";

/**
 * Bumped whenever matching logic changes in a way that could alter a result.
 * Cached mappings from an older revision are ignored rather than trusted.
 */
export const MATCHER_REVISION = 3;

/** Round-robin 32-bit FNV-1a. Two independent seeds make the pair a 64-bit digest. */
function hash32(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function digest(text: string): string {
  return hash32(text, 0x811c9dc5) + hash32(text, 0x9e3779b9);
}

const SEPARATOR = "\u001f";

/** The source's own identity for a product/offer, at the finest grain it exposes. */
export function sourceKeyFor(card: ScrapedCard): string {
  if (card.sourceVariantId) return `variant:${card.sourceVariantId}`;
  if (card.sourceProductId) return `product:${card.sourceProductId}`;
  return `url:${canonicalPageKey(card.sourceUrl)}`;
}

/**
 * Everything that can change which printing a listing resolves to.
 *
 * Flags are included as explicit values rather than omitted when false: an
 * adapter that stops setting `requiresExactPrinting` changes the answer, and the
 * fingerprint has to notice.
 */
export function identityFingerprint(card: ScrapedCard, exactPrinting: boolean): string {
  return digest([
    "v2",
    card.rawName,
    card.sourceTitle ?? "",
    card.setCode ?? "",
    card.setName ?? "",
    card.collectorNumber ?? "",
    card.language ?? "",
    card.finish ?? (card.isFoil ? "foil" : "nonfoil"),
    card.treatment ?? "",
    card.scryfallId ?? "",
    card.unmatchedReason ?? "",
    card.alternateName ?? "",
    // Matching semantics, not source data: two listings with identical names,
    // sets and prices can resolve differently because one adapter withholds a
    // finish or derives the language from a Scryfall id. A cached mapping made
    // under one semantic must never be reused under the other.
    card.languageFromScryfallId ? "language-from-id" : "",
    card.finishFromExactPrinting ? "finish-from-printing" : "",
    (card.requiresExactPrinting ? (card.requireExactLanguage ? "exact+language" : "exact") : (card.requireExactLanguage ? "language" : "")) +
      (card.requiredPromoType ? `+promo:${card.requiredPromoType}` : ""),
    card.sourceNameCleanup ? "clean" : "",
    card.resolveSetFromCollector ? "collector-set" : "",
    exactPrinting ? "strict" : "legacy",
  ].join(SEPARATOR));
}

/**
 * Canonical page identity: scheme+host+path, no query, no fragment, no trailing
 * slash. Tracking parameters and pagination anchors must not create new targets.
 */
export function canonicalPageKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return url.split(/[?#]/)[0].replace(/\/+$/, "");
  }
}

/** Content digest for a page's offers, independent of order. */
export function offersFingerprint(offers: readonly string[]): string {
  return digest([...offers].sort().join(SEPARATOR));
}
