import type { SealedCatalogueProduct } from "./catalogue.js";

// Sealed matching is deliberately conservative: a listing is matched only when exactly
// one catalogue product survives canonicalisation. Every transformation below is applied
// identically to catalogue names and retailer titles, and each one was checked against
// the live unmatched titles (2026-12-10, docs/sealed-retailer-audit.md). Adding a rule
// that is not symmetric, or that guesses an abbreviation, is how a pack gets priced as a
// box; change the tests before changing these tables.

export interface SealedMatchTarget {
  id: string;
  name: string;
  category?: string | null;
}

type AliasList = ReadonlyArray<readonly [from: string, to: string]>;

/**
 * Store-specific wording that has been verified against that store's live catalogue.
 * Empty on purpose: the generic rules below resolved every systematic AU convention we
 * sampled (Display, single, preview titles). Add an entry only with evidence, and never
 * map an abbreviation that could name two products.
 */
export const VERIFIED_STORE_ALIASES: Readonly<Record<string, AliasList>> = {
  // Every commander deck at this store is prefixed with its product-line category, but
  // the prefix is kept when the deck's own name starts with those words (Sliver Swarm).
  gamers_village: [["commander masters commander deck:(?=.*commander deck)", ""]],
  // The D&D brand precedes the actual set name in this store's titles.
  metro_hobbies: [["d and d dungeons and dragons", ""]],
  // Vault's "Magic x <set>" is house branding, not a product name; and its Nauctis
  // bundles are listed with a verified "Commmander" typo (2026-12-13).
  vault_games: [["^magic\\s+x\\s+", ""], ["\\bcomm+ander\\b", "commander"]],
};

/**
 * Stores that append a second, fully spelled set label (plus its code) after the
 * product name. The suffix is removed only when the code and the label both match
 * the verified pairing, so an unrecognised suffix leaves the title untouched.
 */
export const VERIFIED_STORE_SUFFIXES: Readonly<Record<string, ReadonlyArray<readonly [code: string, setName: string]>>> = {
  crystal_collectables_tcg: [
    ["SOC", "Commander: Secrets of Strixhaven"],
    ["SOS", "Secrets of Strixhaven"],
    ["TRK", "Star Trek"],
    ["TRC", "Commander: Star Trek"],
    ["FDC", "Commander: Foundations"],
    ["FDN", "Foundations"],
    ["FRA", "Reality Fracture"],
    ["FRC", "Commander: Reality Fracture"],
    ["MSC", "Commander: Marvel Super Heroes"],
    ["MSH", "Marvel Super Heroes"],
  ],
};

function stripVerifiedSuffix(storeId: string | undefined, text: string): string {
  const entries = storeId ? VERIFIED_STORE_SUFFIXES[storeId] : undefined;
  if (!entries) return text;
  for (const [code, setName] of entries) {
    const escaped = setName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const suffix = new RegExp(`\\s+${escaped}\\s+${code}\\s+magic:\\s*the\\s*gathering\\s*$`, "i");
    if (suffix.test(text)) return text.replace(suffix, " ");
  }
  return text;
}

const GAME_TOKENS = new Set(["magic", "mtg", "tcg", "gathering", "trading"]);
const STOPWORDS = new Set(["the", "a", "an"]);
// "English" is the default language on this catalogue; every other language stays a
// token so it must match the catalogue name exactly.
const NOISE_TOKENS = new Set(["english", "single", "sealed", "new", "unopened", "used", "marvel", "marvels", "default", "title", "normal", "holiday", "release"]);
const PLURALS = new Map([
  ["decks", "deck"], ["commanders", "commander"], ["packs", "pack"], ["boxes", "box"], ["bundles", "bundle"],
  ["cases", "case"], ["kits", "kit"], ["boosters", "booster"], ["sets", "set"],
]);
const TOKEN_EXPANSIONS = new Map<string, string[]>([
  ["display", ["box"]],
  ["collectors", ["collector"]],
  ["spiderman", ["spider", "man"]],
  ["superheroes", ["super", "heroes"]],
  ["precon", ["commander", "deck"]],
  ["cbb", ["collector", "booster", "box"]],
]);
const LANGUAGE_CODES = new Map([
  ["JPN", "japanese"], ["JP", "japanese"], ["ENG", "english"], ["EN", "english"],
  ["KOR", "korean"], ["KR", "korean"], ["CHN", "chinese"], ["CN", "chinese"], ["ZHS", "chinese"],
  ["FRA", "french"], ["FR", "french"], ["DEU", "german"], ["DE", "german"], ["GR", "german"],
  ["ITA", "italian"], ["IT", "italian"], ["SPA", "spanish"], ["ES", "spanish"],
  ["POR", "portuguese"], ["PT", "portuguese"], ["RUS", "russian"], ["RU", "russian"],
]);
const ROMAN_NUMERALS = new Set(["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x", "xi", "xii", "xiii", "xiv"]);
const NOISE_PHRASES = [
  /\bpre\s*-?\s*order\b/gi,
  /\bpre-?sale\b/gi,
  /\blocal\s+pick\s*-?\s*up\s+only\b/gi,
  /\bpick\s*-?\s*up\s+only\b/gi,
  /\bin\s+stock\b/gi,
  /\bon\s+sale\b/gi,
  /\buniverses\s+beyond\b/gi,
  /\b60[\s-]?card\b/gi,
];
const NOISE_GROUP = /\b(pre\s*-?\s*order|pre-?sale|release|arriving|back\s*-?order|restock)\b/i;
const SET_CODE = /^[A-Z][A-Z0-9]{1,5}$/;
const COLOURS = /^(red|blue|black|green|white|colourless|colorless)([\s\-/]+(red|blue|black|green|white|colourless|colorless))*$/i;
const COLOUR_LETTERS = /^[WUBRGC]{2,5}$/i;
const DISPLAY_COUNT = /^display of \d+$/i;
const BOOSTER_COUNT = /^\d+\s*boosters?$/i;
const ACCESSORY_OR_DAMAGE = /\b(opened|damaged|empty|repack|proxy|proxies|sleeves?|play\s?mat|binder|toploader|deck protector|deck box)\b/i;

/** Baseline punctuation folding, also used to compare Game Locker sitemap slugs. */
export function normaliseSealedName(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/[\u2019']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

/**
 * NFKC expands the trademark and registered symbols into "TM"/"R" text, which would
 * glue them onto the product name ("TrekTM"). Retailers use them as decoration only.
 */
function foldSymbols(input: string): string {
  return input.replace(/[\u2122\u00ae\u00a9]/g, " ").normalize("NFKC");
}

/** Retailer shorthand that describes the same packaging without changing identity. */
function foldPhrases(input: string): string {
  return input
    .replace(/\bdisplay\s*\(\s*(\d+)\s*\)/gi, " set of $1 ")
    .replace(/\b1\s*pcs?\b/gi, " ")
    .replace(/\bbundle[:\-\u2013\u2014]?\s*gift\s+edition\b/gi, " gift bundle ");
}

function stripGroups(input: string): string {
  return input
    .replace(/\[([^\]]*)\]/g, (match, content: string) => {
      const language = LANGUAGE_CODES.get(content.trim().toUpperCase());
      if (language) return ` ${language} `;
      return NOISE_GROUP.test(content) || SET_CODE.test(content.trim()) ? " " : match;
    })
    .replace(/\(([^()]*)\)/g, (match, content: string) => {
      const text = content.trim();
      return COLOURS.test(text) || COLOUR_LETTERS.test(text) || DISPLAY_COUNT.test(text) || BOOSTER_COUNT.test(text) || NOISE_GROUP.test(text) ? " " : match;
    });
}

function canonicalTokens(name: string, secretLair: boolean): string[] {
  let text = stripGroups(foldPhrases(foldSymbols(name)).replace(/\uFFFD/g, " "));
  for (const phrase of NOISE_PHRASES) text = text.replace(phrase, " ");
  text = text.replace(/['\u2019]s\b/gi, "").replace(/['\u2019]/g, "").toLowerCase();
  const raw = text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const tokens: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    let token = raw[i]!;
    if (GAME_TOKENS.has(token) || STOPWORDS.has(token) || NOISE_TOKENS.has(token)) continue;
    token = PLURALS.get(token) ?? token;
    const expansion = TOKEN_EXPANSIONS.get(token);
    if (expansion) {
      tokens.push(...expansion);
      continue;
    }
    if (token === "premium" && raw[i + 1] !== "edition") {
      tokens.push("premium", "edition");
      continue;
    }
    tokens.push(token);
  }
  let result = tokens;
  if (secretLair) {
    result = stripSecretLairFiller(result);
    if (result.at(-3) === "non" && result.at(-2) === "foil" && result.at(-1) === "edition") result = result.slice(0, -3);
    else if (result.at(-2) === "non" && result.at(-1) === "foil") result = result.slice(0, -2);
    if (result.at(-2) === "foil" && result.at(-1) === "edition") result = result.slice(0, -1);
  }
  if (result.includes("commander") && !result.includes("deck")) {
    const at = result.indexOf("commander");
    result = [...result.slice(0, at + 1), "deck", ...result.slice(at + 1)];
  }
  if (result.at(-1) === "booster") result = [...result, "pack"];
  if (result.length >= 3 && result.at(-3) === "final" && result.at(-2) === "fantasy" && ROMAN_NUMERALS.has(result.at(-1)!)) {
    result = result.slice(0, -3);
  }
  return result;
}

/** "Secret Lair Drop Secret Lair x X" and "Secret Lair X" are the same product series. */
function stripSecretLairFiller(tokens: string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "secret" && tokens[i + 1] === "lair") {
      const atStart = i === 0;
      i += 1;
      // "Secret Lair Drop" / "Secret Lair Bundle" only name the series at the start;
      // mid-name they are part of the product ("Reality Fracture Secret Lair Bundle").
      if (atStart && tokens[i + 1] === "drop") {
        i += 1;
        if (tokens[i + 1] === "series") i += 1;
      } else if (atStart && tokens[i + 1] === "bundle") {
        i += 1;
      }
      if (tokens[i + 1] === "x") i += 1;
      continue;
    }
    result.push(tokens[i]!);
  }
  return result;
}

function sortedKey(tokens: readonly string[]): string {
  return [...tokens].sort().join(" ");
}

function isNearToken(left: string, right: string): boolean {
  if (left === right || Math.min(left.length, right.length) < 4) return false;
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  if (long.length - short.length > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) { i += 1; j += 1; continue; }
    edits += 1;
    if (edits > 1) return false;
    if (short.length === long.length) { i += 1; j += 1; } else { j += 1; }
  }
  return edits + (long.length - j) <= 1;
}

interface FuzzyCandidate { token: string; id: string }

export interface SealedMatcher {
  match(title: string, variant: string | null | undefined): string | null;
}

interface SealedIndex {
  exact: Map<string, Set<string>>;
  ordered: Map<string, Set<string>>;
  partial: Map<string, FuzzyCandidate[]>;
}

function createIndex(): SealedIndex {
  return { exact: new Map(), ordered: new Map(), partial: new Map() };
}

function addToIndex(index: SealedIndex, tokens: readonly string[], id: string): void {
  if (!tokens.length) return;
  const exactIds = index.exact.get(tokens.join(" ")) ?? new Set<string>();
  exactIds.add(id);
  index.exact.set(tokens.join(" "), exactIds);
  const sortKey = sortedKey(tokens);
  const orderedIds = index.ordered.get(sortKey) ?? new Set<string>();
  orderedIds.add(id);
  index.ordered.set(sortKey, orderedIds);
  for (let i = 0; i < tokens.length; i++) {
    const key = `${tokens.length}\u0001${i}\u0001${tokens.filter((_, at) => at !== i).join(" ")}`;
    const list = index.partial.get(key) ?? [];
    list.push({ token: tokens[i]!, id });
    index.partial.set(key, list);
  }
}

function lookup(index: SealedIndex, tokens: readonly string[], allowFuzzy: boolean): string | null {
  if (!tokens.length) return null;
  const exactIds = index.exact.get(tokens.join(" "));
  if (exactIds) return exactIds.size === 1 ? [...exactIds][0]! : null;
  const orderedIds = index.ordered.get(sortedKey(tokens));
  if (orderedIds) return orderedIds.size === 1 ? [...orderedIds][0]! : null;
  if (!allowFuzzy) return null;
  const hits = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const key = `${tokens.length}\u0001${i}\u0001${tokens.filter((_, at) => at !== i).join(" ")}`;
    for (const entry of index.partial.get(key) ?? []) {
      if (isNearToken(tokens[i]!, entry.token)) hits.add(entry.id);
    }
  }
  return hits.size === 1 ? [...hits][0]! : null;
}

/** Build the once-per-scrape index; matching is pure after this. */
export function buildSealedMatcher(
  catalogue: readonly SealedMatchTarget[],
  options: { storeId?: string; aliases?: Readonly<Record<string, AliasList>> } = {},
): SealedMatcher {
  // Secret Lair keys are a separate index: "Reality Fracture Secret Lair Bundle" becomes
  // "reality fracture bundle" and must not make the ordinary "Reality Fracture Bundle"
  // ambiguous. A source only consults it when it is itself a Secret Lair listing.
  const normal = createIndex();
  const secret = createIndex();
  for (const product of catalogue) {
    addToIndex(normal, canonicalTokens(product.name, false), product.id);
    // MTGJSON files "secret_lair" under subtype while the name itself is the most
    // reliable marker in older rows and in the supplementary catalogue.
    if (/secret_lair/.test(product.category ?? "") || /^secret\s+lair/i.test(product.name)) {
      addToIndex(secret, canonicalTokens(product.name, true), product.id);
    }
  }
  const aliases = options.storeId ? options.aliases?.[options.storeId] ?? VERIFIED_STORE_ALIASES[options.storeId] ?? [] : [];

  function applyAliases(text: string): string {
    let result = text;
    for (const [from, to] of aliases) result = result.replace(new RegExp(from, "gi"), to);
    return result;
  }

  function candidate(raw: string, allowFuzzy: boolean, secretContext = false): string | null {
    const text = stripVerifiedSuffix(options.storeId, applyAliases(raw));
    const hit = lookup(normal, canonicalTokens(text, false), allowFuzzy);
    if (hit) return hit;
    // A superdrop lists the individual drop in its variant, so the variant alone is
    // allowed to resolve against the Secret Lair index when the product is one.
    return secretContext || /\bsecret\s+lair\b/i.test(text) ? lookup(secret, canonicalTokens(text, true), allowFuzzy) : null;
  }

  return {
    match(title: string, variant: string | null | undefined): string | null {
      const variantText = (variant ?? "").trim();
      if (ACCESSORY_OR_DAMAGE.test(`${title} ${variantText}`)) return null;
      const variantTokens = variantText ? canonicalTokens(applyAliases(variantText), false) : [];
      const titleTokens = canonicalTokens(applyAliases(title), false);
      const variantIsNoise = variantTokens.length === 0 || variantTokens.every((token) => titleTokens.includes(token));
      if (!variantText || variantIsNoise) return candidate(title, true);
      const combined = candidate(`${title} ${variantText}`, true);
      if (combined) return combined;
      return variantTokens.length >= 2 ? candidate(variantText, false, /\bsecret\s+lair\b/i.test(title)) : null;
    },
  };
}

/** Convenience wrapper for one-off callers and tests. */
export function matchSealedTitle(
  title: string,
  variant: string,
  catalogue: readonly SealedCatalogueProduct[],
  storeId?: string,
): string | null {
  return buildSealedMatcher(catalogue, { storeId }).match(title, variant);
}
