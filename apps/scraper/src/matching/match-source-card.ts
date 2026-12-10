import type { ScrapedCard } from "@mtg-au/shared";
import type { CardMatcher, MatchResult } from "./card-matcher.js";

/** Shared by ingestion and read-only compatibility checks. All conversions are opt-in. */
export function matchSourceCard(matcher: CardMatcher, card: ScrapedCard, exactPrinting: boolean): MatchResult {
  card = { ...card, sourceTitle: card.sourceTitle ?? card.rawName };
  exactPrinting ||= card.requiresExactPrinting === true;
  if (card.unmatchedReason) return { printingId: null, matchType: "unmatched", confidence: 0 };
  let result = matcher.match(card, exactPrinting);
  if (!result.printingId && exactPrinting && card.alternateName) {
    result = matcher.match({ ...card, rawName: card.alternateName }, true);
  }
  if (!result.printingId && exactPrinting && card.sourceNameCleanup) {
    result = matcher.matchCatalogueName(card);
  }
  if (!result.printingId && exactPrinting && card.resolveSetFromCollector) {
    result = matcher.matchSourceCollector(card);
    if (!result.printingId && card.alternateName) {
      result = matcher.matchSourceCollector({ ...card, rawName: card.alternateName });
    }
  }
  return result;
}
