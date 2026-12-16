/**
 * Format legality vocabulary shared by the card page, set catalogue and search.
 *
 * Pure and client-safe: the server uses it to validate URL filters and build
 * SQL predicates, while client components use the same lists to render the
 * format/status submenus.
 */

export type HighlanderPoints = { points: number; companionOnly: boolean };

export type StandardLegalityStatus = "legal" | "banned" | "restricted" | "not_legal";
export type HighlanderLegalityStatus = "0" | "1" | "2" | "3" | "4" | "5" | "companion" | "banned" | "not_legal";

export type LegalityStatusOption = { value: string; label: string };
export type LegalityFormat = {
  id: string;
  label: string;
  /** Only formats with an Australian Highlander points list use these. */
  highlander?: true;
  statuses: readonly LegalityStatusOption[];
};

export const STANDARD_LEGALITY_STATUSES: readonly LegalityStatusOption[] = [
  { value: "legal", label: "Legal" },
  { value: "banned", label: "Banned" },
  { value: "restricted", label: "Restricted" },
  { value: "not_legal", label: "Not legal" },
];

export const HIGHLANDER_LEGALITY_STATUSES: readonly LegalityStatusOption[] = [
  { value: "0", label: "0 pts" },
  { value: "1", label: "1 pt" },
  { value: "2", label: "2 pts" },
  { value: "3", label: "3 pts" },
  { value: "4", label: "4 pts" },
  { value: "5", label: "5 pts" },
  { value: "companion", label: "Companion only" },
  { value: "banned", label: "Banned" },
  { value: "not_legal", label: "Not legal" },
];

const PRIMARY_FORMATS: ReadonlyArray<[string, string]> = [
  ["standard", "Standard"],
  ["pioneer", "Pioneer"],
  ["modern", "Modern"],
  ["legacy", "Legacy"],
  ["vintage", "Vintage"],
  ["commander", "Commander"],
  ["oathbreaker", "Oathbreaker"],
  ["pauper", "Pauper"],
  ["alchemy", "Alchemy"],
  ["historic", "Historic"],
  ["brawl", "Brawl"],
  ["standardbrawl", "Standard Brawl"],
  ["timeless", "Timeless"],
  ["penny", "Penny Dreadful"],
];

const ADDITIONAL_FORMATS: ReadonlyArray<[string, string]> = [
  ["competitivebrawl", "Competitive Brawl"],
  ["duel", "Duel Commander"],
  ["explorer", "Explorer"],
  ["future", "Future Standard"],
  ["gladiator", "Gladiator"],
  ["oldschool", "Old School"],
  ["paupercommander", "Pauper Commander"],
  ["premodern", "Premodern"],
  ["predh", "PreDH"],
  ["tlr", "The Lord of the Rings"],
];

export const HIGHLANDER_FORMAT_ID = "highlander";

export const LEGALITY_FORMATS: readonly LegalityFormat[] = [
  ...PRIMARY_FORMATS.map(([id, label]) => ({ id, label, statuses: STANDARD_LEGALITY_STATUSES })),
  {
    id: HIGHLANDER_FORMAT_ID,
    label: "Australian Highlander (7PH)",
    highlander: true,
    statuses: HIGHLANDER_LEGALITY_STATUSES,
  },
  ...ADDITIONAL_FORMATS.map(([id, label]) => ({ id, label, statuses: STANDARD_LEGALITY_STATUSES })),
];

export const PRIMARY_LEGALITY_FORMAT_IDS: readonly string[] = PRIMARY_FORMATS.map(([id]) => id);
export const ADDITIONAL_LEGALITY_FORMAT_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  ADDITIONAL_FORMATS,
);

const FORMAT_BY_ID = new Map(LEGALITY_FORMATS.map((format) => [format.id, format]));
const STATUS_VALUES = new Map(
  LEGALITY_FORMATS.map((format) => [format.id, new Set(format.statuses.map((status) => status.value))]),
);

export const STANDARD_STATUS_SET = new Set<string>(STANDARD_LEGALITY_STATUSES.map((status) => status.value));

export type LegalityCardData = {
  legalities?: Record<string, string> | null;
  highlanderPoints?: HighlanderPoints | null;
};

/** Scryfall stores one status string per format; missing/unknown data is "not legal". */
export function formatLegalityStatus(
  legalities: Record<string, string> | null | undefined,
  format: string,
): StandardLegalityStatus {
  const value = legalities?.[format];
  return value === "legal" || value === "banned" || value === "restricted" || value === "not_legal"
    ? value
    : "not_legal";
}

/**
 * Australian Highlander status derived from Scryfall's Vintage legality and
 * the 7PH points snapshot. Companion-only cards remain 0 points in the main
 * deck, with their point cost applying only as a companion.
 */
export function highlanderLegalityStatus(
  legalities: Record<string, string> | null | undefined,
  points: HighlanderPoints | null | undefined,
): HighlanderLegalityStatus {
  const vintage = formatLegalityStatus(legalities, "vintage");
  if (vintage === "banned") return "banned";
  if (vintage !== "legal" && vintage !== "restricted") return "not_legal";
  if (!points) return "0";
  if (points.companionOnly) return "companion";
  return Number.isInteger(points.points) && points.points >= 0 && points.points <= 5
    ? (String(points.points) as HighlanderLegalityStatus)
    : "0";
}

export function cardLegalityStatus(card: LegalityCardData, format: string): string {
  return format === HIGHLANDER_FORMAT_ID
    ? highlanderLegalityStatus(card.legalities, card.highlanderPoints)
    : formatLegalityStatus(card.legalities, format);
}

/**
 * Parse and validate the URL filter (`legality=standard:banned,legacy:legal`).
 * Unknown formats/statuses are dropped rather than reaching SQL. Duplicate
 * values collapse while preserving the caller's order.
 */
export function parseLegalityFilter(raw: string | readonly string[] | null | undefined): string[] {
  if (!raw) return [];
  const parts = Array.isArray(raw) ? raw : [raw];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    for (const item of String(part).split(",")) {
      const token = item.trim().toLowerCase();
      if (!token) continue;
      const colon = token.indexOf(":");
      if (colon <= 0 || colon !== token.lastIndexOf(":")) continue;
      const format = token.slice(0, colon);
      const status = token.slice(colon + 1);
      if (!FORMAT_BY_ID.has(format) || !STATUS_VALUES.get(format)?.has(status)) continue;
      if (!seen.has(token)) {
        seen.add(token);
        result.push(token);
      }
    }
  }
  return result;
}

/** Human label for one stored value, e.g. `standard:banned` → "Standard: Banned". */
export function legalityValueLabel(value: string): string {
  const colon = value.indexOf(":");
  if (colon <= 0) return value;
  const format = FORMAT_BY_ID.get(value.slice(0, colon));
  if (!format) return value;
  const status = format.statuses.find((option) => option.value === value.slice(colon + 1));
  return `${format.label}: ${status?.label ?? value.slice(colon + 1)}`;
}

/**
 * OR within a format, AND across formats — the same convention as the other
 * multi-select facets. Selecting `standard:banned` + `legacy:legal` requires
 * both; selecting two statuses for one format accepts either.
 */
export function cardMatchesLegality(card: LegalityCardData, filters: readonly string[]): boolean {
  const byFormat = new Map<string, string[]>();
  for (const value of parseLegalityFilter(filters)) {
    const colon = value.indexOf(":");
    const format = value.slice(0, colon);
    const status = value.slice(colon + 1);
    const statuses = byFormat.get(format);
    if (statuses) statuses.push(status);
    else byFormat.set(format, [status]);
  }
  for (const [format, statuses] of byFormat) {
    if (!statuses.includes(cardLegalityStatus(card, format))) return false;
  }
  return true;
}

export function filterCardsByLegality<T extends LegalityCardData>(cards: T[], filters: readonly string[]): T[] {
  const parsed = parseLegalityFilter(filters);
  if (parsed.length === 0) return cards;
  return cards.filter((card) => cardMatchesLegality(card, parsed));
}

/** Counts for every format/status option, keyed `${format}:${status}`. */
export function legalityOptionCounts(cards: readonly LegalityCardData[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const card of cards) {
    for (const format of LEGALITY_FORMATS) {
      const key = `${format.id}:${cardLegalityStatus(card, format.id)}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return counts;
}
