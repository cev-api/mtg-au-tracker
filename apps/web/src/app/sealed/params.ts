/**
 * URL state for the sealed browsing page. The URL is the state, as on search v2: the
 * server parses it into SQL parameters and the client serialises it on navigation.
 * Pure and client-safe.
 */

export const SEALED_STATES = ["ACT", "NSW", "NT", "QLD", "SA", "TAS", "VIC", "WA"] as const;
export const SEALED_LANGUAGES = ["English", "Japanese", "French", "German", "Spanish", "Italian", "Portuguese", "Korean", "Chinese"] as const;
export const SEALED_EDITIONS = ["collectors", "gift"] as const;
export const SEALED_SORTS = ["price", "highest", "per_pack", "name", "release", "offers"] as const;

export type SealedSort = (typeof SEALED_SORTS)[number];
export type SealedEdition = (typeof SEALED_EDITIONS)[number];

export const SEALED_SORT_LABELS: Record<SealedSort, string> = {
  price: "Lowest price",
  highest: "Highest price",
  per_pack: "Lowest price per booster",
  name: "Name",
  release: "Release date",
  offers: "Most retailers",
};

export const SEALED_EDITION_LABELS: Record<SealedEdition, string> = {
  collectors: "Collector's Edition",
  gift: "Gift Bundle",
};

/** Cookie set to "hidden" when the desktop filter sidebar is collapsed — read server-side so it never flashes open. */
export const SEALED_SIDEBAR_COOKIE = "sealed_sidebar";

/** Multi-valued facets, comma-separated in the URL (`set=stx,dft`); none of the values can contain a comma. */
export const SEALED_FACET_KEYS = ["set", "category", "subtype", "store", "state", "language", "edition"] as const;
export type SealedFacetKey = (typeof SEALED_FACET_KEYS)[number];
export type SealedFilters = Record<SealedFacetKey, string[]>;

export type SealedState = {
  q: string;
  filters: SealedFilters;
  available: "1" | "0";
  preorder: "include" | "exclude";
  /** AUD, inclusive. */
  min: number | null;
  max: number | null;
  sort: SealedSort;
  /** 1-based. */
  page: number;
};

export type SealedChoice = { value: string; label: string };

/** Filter options the server reads once and the client renders as lists. */
export type SealedOptions = {
  sets: { code: string; name: string }[];
  categories: SealedChoice[];
  subtypes: SealedChoice[];
  stores: { id: string; name: string; label: string }[];
};

type RawParams = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function oneOf<T extends string>(values: readonly T[], value: string | undefined): T | undefined {
  return values.includes(value as T) ? (value as T) : undefined;
}

/** Split `a,b` into deduped, trimmed values; blanks dropped. */
function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return [...new Set(value.split(",").map((part) => part.trim()).filter(Boolean))];
}

/** The comma-separated values that are in `allowed`, in URL order. */
function validList<T extends string>(value: string | undefined, allowed: readonly T[]): T[] {
  const allowedSet = new Set<string>(allowed);
  return splitList(value).filter((part): part is T => allowedSet.has(part));
}

/** A non-negative price rounded to cents, or null for anything else (empty, junk, negative). */
export function parseSealedPrice(value: string | undefined): number | null {
  if (!value?.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

export function parseSealedParams(params: RawParams): SealedState {
  const page = Number.parseInt(first(params.page) ?? "1", 10);
  let min = parseSealedPrice(first(params.min));
  let max = parseSealedPrice(first(params.max));
  // A reversed range is a typo, not a request for nothing.
  if (min !== null && max !== null && min > max) [min, max] = [max, min];

  return {
    q: first(params.q)?.trim() ?? "",
    filters: {
      set: splitList(first(params.set)),
      category: splitList(first(params.category)),
      subtype: splitList(first(params.subtype)),
      store: splitList(first(params.store)),
      state: validList(first(params.state), SEALED_STATES),
      language: validList(first(params.language), SEALED_LANGUAGES),
      edition: validList(first(params.edition), SEALED_EDITIONS),
    },
    available: first(params.available) === "0" ? "0" : "1",
    preorder: first(params.preorder) === "exclude" ? "exclude" : "include",
    min,
    max,
    sort: oneOf(SEALED_SORTS, first(params.sort)) ?? "price",
    page: Math.min(1000, Math.max(1, Number.isFinite(page) ? page : 1)),
  };
}

/** Inverse of parseSealedParams — omits defaults so URLs stay short and canonical. */
export function toSealedQuery(state: SealedState): string {
  const params = new URLSearchParams();
  if (state.q) params.set("q", state.q);
  for (const key of SEALED_FACET_KEYS) {
    if (state.filters[key].length > 0) params.set(key, state.filters[key].join(","));
  }
  if (state.available !== "1") params.set("available", state.available);
  if (state.preorder !== "include") params.set("preorder", state.preorder);
  if (state.min !== null) params.set("min", String(state.min));
  if (state.max !== null) params.set("max", String(state.max));
  if (state.sort !== "price") params.set("sort", state.sort);
  if (state.page > 1) params.set("page", String(state.page));
  return params.toString();
}

export function sealedHref(state: SealedState): string {
  const query = toSealedQuery(state);
  return query ? `/sealed?${query}` : "/sealed";
}

/**
 * Filters in the panel that are set — the Filters button badge. Each ticked value
 * counts, plus a price range once, availability and preorders. The search box and
 * sort aren't counted: they are visible outside the panel, and Clear leaves them alone.
 */
export function activeSealedFilterCount(state: SealedState): number {
  return (
    SEALED_FACET_KEYS.reduce((count, key) => count + state.filters[key].length, 0) +
    (state.min !== null || state.max !== null ? 1 : 0) +
    (state.available !== "1" ? 1 : 0) +
    (state.preorder !== "include" ? 1 : 0)
  );
}

/** Anything beyond a bare default browse — for analytics and the empty-state copy. */
export function hasSealedQuery(state: SealedState): boolean {
  return Boolean(state.q) || activeSealedFilterCount(state) > 0 || state.page > 1 || state.sort !== "price";
}

/** Clear the panel filters, keeping the search query and sort — like search v2's Clear. */
export function clearSealedFilters(state: SealedState): SealedState {
  const filters = {} as SealedFilters;
  for (const key of SEALED_FACET_KEYS) filters[key] = [];
  return { ...state, filters, available: "1", preorder: "include", min: null, max: null, page: 1 };
}

/** Tick or untick one filter value, going back to page 1 — the old page means nothing against a new result set. */
export function toggleSealedFilter(state: SealedState, key: SealedFacetKey, value: string): SealedState {
  const current = state.filters[key];
  const next = current.includes(value) ? current.filter((entry) => entry !== value) : [...current, value];
  return { ...state, page: 1, filters: { ...state.filters, [key]: next } };
}

export function sealedPriceSummary(min: number | null, max: number | null): string {
  if (min !== null && max !== null) return `$${min}–$${max}`;
  if (min !== null) return `$${min}+`;
  if (max !== null) return `up to $${max}`;
  return "Any";
}

/** SQL regex matching any of the selected language words in a product name; empty when none are picked. */
export function sealedLanguagePattern(languages: readonly string[]): string {
  const valid = languages.filter((language) => (SEALED_LANGUAGES as readonly string[]).includes(language));
  if (valid.length === 0) return "";
  return valid.length === 1
    ? `(^|[^[:alpha:]])${valid[0]}([^[:alpha:]]|$)`
    : `(^|[^[:alpha:]])(?:${valid.join("|")})([^[:alpha:]]|$)`;
}

export function sealedEditionPattern(editions: readonly string[]): string {
  const patterns: string[] = [];
  if (editions.includes("collectors")) patterns.push("collector.?s? edition");
  if (editions.includes("gift")) patterns.push("gift bundle");
  if (patterns.length === 0) return "";
  return patterns.length === 1 ? patterns[0] : `(?:${patterns.join("|")})`;
}
