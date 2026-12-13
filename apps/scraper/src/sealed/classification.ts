/** Explicit exclusions only. Uncertain products remain available for matcher review. */
export function classifySealedExclusion(title: string, productType: string): "event" | "accessory" | "graded" | "incomplete" | null {
  if (/\b(ticket|tournament entry|event entry|prerelease event)\b/i.test(title) || /^(event|events|tickets|tournament)$/i.test(productType)) return "event";
  if (/\b(play\s?mats?|card sleeves?|sleeves?|binders?|portfolios?|top\s?loaders?|deck protectors?|token sets?)\b/i.test(title) ||
      /\b(?:ultra[ -]?pro|dragon shield)\b.*\bdeck\s+box(?:es)?\b/i.test(title) ||
      /^(playmats?|card sleeves?|sleeves?|binders?|accessories)$/i.test(productType.trim())) return "accessory";
  if (/\b(?:psa|bgs|cgc)\s*(?:graded|grade|\d+(?:\.\d+)?)\b/i.test(title) || /^(?:graded card|graded singles?)$/i.test(productType.trim())) return "graded";
  // Require an explicit packaging noun: a card name containing "damaged" or
  // "opened" alone is not evidence that a sealed product was opened.
  if (/\b(?:opened|unsealed|empty|incomplete|damaged)\s+(?:booster\s+)?(?:box(?:es)?|packs?|cases?|bundles?|decks?|displays?|kits?)\b/i.test(title) ||
      /\b(?:box(?:es)?|packs?|cases?|bundles?|decks?|displays?|kits?)\s*[-:(]\s*(?:opened|unsealed|empty|incomplete|damaged)\b/i.test(title)) return "incomplete";
  return null;
}

/** A broad product type cannot establish packaging, but can contradict a pack match. */
export function hasConflictingShopifyPackaging(title: string, variant: string, productType: string, handle = ""): boolean {
  const listing = `${title} ${variant}`;
  if (!/\bboosters?\b/i.test(listing)) return false;
  const explicitBoxOrCase = /\b(?:box|boxes|display|case|cases)\b/i.test(listing);
  const sourceSaysBoxOrCase = /\b(?:box|boxes|display|case|cases)\b/i.test(`${productType} ${handle.replace(/-/g, " ")}`);
  return sourceSaysBoxOrCase && !explicitBoxOrCase;
}

/** Explicit game evidence for a mixed sealed collection; other games stay out. */
export function hasMtgSealedEvidence(title: string): boolean {
  return /\b(?:magic\s*:?\s*(?:the\s+)?gathering|mtg|secret\s+lair)\b/i.test(title) &&
    !/\b(?:pok[eé]mon|one piece|yu[ -]?gi[ -]?oh|lorcana)\b/i.test(title);
}
