/**
 * MTG printing languages, as Scryfall spells them.
 *
 * Stores name languages in prose ("Japanese", "Traditional Chinese") and the
 * matcher keys on Scryfall's two- and three-letter codes, so this is the one
 * place the mapping lives. Three scrapers had their own copy of it before.
 */
const LANGUAGE_CODES: Record<string, string> = {
  english: "en",
  japanese: "ja",
  jp: "ja",
  german: "de",
  french: "fr",
  italian: "it",
  spanish: "es",
  portuguese: "pt",
  korean: "ko",
  russian: "ru",
  "simplified chinese": "zhs",
  "traditional chinese": "zht",
  // Scryfall's code for the Phyrexian-script printing. Stores name it in a
  // parenthetical, e.g. "Swamp (Phyrexian) - Full Art".
  phyrexian: "ph",
};

/**
 * "Japanese" → "ja". An unrecognised non-empty value is lowercased and passed
 * through rather than dropped: losing it would let a localized listing match an
 * English printing, which is worse than an unknown code the matcher won't use.
 */
export function normaliseLanguage(language: string | null | undefined): string | undefined {
  const raw = (language ?? "").trim();
  if (!raw) return undefined;
  return LANGUAGE_CODES[raw.toLowerCase()] ?? raw.toLowerCase();
}
