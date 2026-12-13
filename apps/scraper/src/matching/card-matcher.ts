/**
 * CardMatcher — matches scraped store listings to Scryfall printings in the DB.
 *
 * Strategy:
 *   0. Set+collector — set code + collector number + finish (confidence 1.0)
 *        Uniquely identifies a Scryfall printing. Used whenever the store provides
 *        a collector number (e.g. MTG Mate, Gameology, Good Games via SKU).
 *        Only trusted when the printing's name agrees with the scraped name — a
 *        store's collector number can be wrong (Raptor once listed Strike It Rich
 *        as MH2 #12, which is Esper Sentinel), and the name is the cross-check.
 *
 *   1–3. Strict stores require a unique printing using name, set, language,
 *        finish and treatment. Existing stores retain their best-match pipeline.
 *
 *   4. Front-face — DFC front face name (e.g. "Delver of Secrets") (confidence 0.65→0.5)
 *   5. Fuzzy      — Levenshtein distance ≤ 2 on normalised name    (confidence 0.5+)
 *   6. Unmatched  — saved to unmatched_cards table for review
 *
 * Build the index once per scrape run (loads all printings from DB into memory),
 * then call match() for each scraped card — no further DB queries.
 */

import { eq } from "drizzle-orm";
import { db, schema } from "../lib/db.js";
import { isSurgeFoil, normalizeName, stripVariant, levenshteinDistance } from "@mtg-au/shared";
import type { ScrapedCard } from "@mtg-au/shared";
import { logger } from "../lib/logger.js";

const log = logger.child({ component: "card-matcher" });

// Art Series cards are skipped at Scryfall import (layout "art_series"), so the
// index never holds one. Once "(Art Series)" is stripped from the name, a listing
// like "Yawgmoth, Thran Physician (Art Series) [Art Series: Modern Horizons]"
// name-matches the real card, and a 50c art card becomes that card's cheapest
// price. Reject them outright: there is no correct printing to find. Shopify's
// mapProduct also tests the full title, since some title parsers strip the
// marker before the name gets here.
export const ART_CARD = /\bart[\s-](series|card)\b/i;

function isArtCard(card: ScrapedCard): boolean {
  return ART_CARD.test(card.rawName) || (card.setName !== null && ART_CARD.test(card.setName));
}

export interface MatchResult {
  printingId: string | null;
  matchType: "set_collector" | "exact" | "name_foil" | "name_only" | "front_face" | "fuzzy" | "unmatched";
  confidence: number;
}

/**
 * Actionable cause for an unmatched listing. These group by what would have to
 * change to fix it: a parser bug (unknown_name/collector_format), missing source
 * evidence (missing_collector/unknown_set), or a genuinely unresolvable product
 * (ambiguous_printing/alternate_treatment). `unmatched_cards.reason` stores this
 * so the nightly report can rank causes instead of listing 80k rows.
 */
export type UnmatchedReason =
  | "source_incomplete"
  | "art_card"
  | "parser_failure"
  | "unknown_set"
  | "missing_collector"
  | "collector_format"
  | "unknown_name"
  | "unsupported_language"
  | "finish_mismatch"
  | "alternate_treatment"
  | "ambiguous_printing"
  | "no_exact_printing";

/** Catalogue set labels that do not spell the Scryfall set name. */
const SET_NAME_ALIASES: Record<string, string> = {
  "Commander: Teenage Mutant Ninja Turtles": "tmc",
  "Universes Beyond: Warhammer 40,000": "40k",
  "Universes Beyond: Assassin's Creed": "acr",
  "Commander: FINAL FANTASY": "fic",
  "Commander: Marvel Super Heroes": "msc",
  "Commander: Modern Horizons 3": "m3c",
  "Commander: Reality Fracture": "frc",
  "Strixhaven: Mystical Archives": "sta",
  "The List Reprints": "plst",
  "Marvel Universe Eternal-Legal": "mar",
  "Secrets of Strixhaven": "soa",
  // CrystalCommerce category labels: the storefront abbreviates the set name.
  "Marvel Commander": "msc",
  "Turtles Commander": "tmc",
  "Crimson Vow": "vow",
  "Core 2021": "m21",
  "Murders": "mkm",
  "Outlaws": "otj",
  "Mh3 Commander": "m3c",
  "Assasins Creed": "acr",
  "Assassins Creed": "acr",
  "Avatar": "tla",
  "Marvels Spiderman": "spm",
  "Mystical Archives Japanese": "sta",
  "Beta": "leb",
  "Expeditions": "exp",
  // Early core sets: the catalogue drops "Limited Edition" and "Edition".
  "Alpha": "lea",
  "Unlimited": "2ed",
  "Revised": "3ed",
  "Revised/3rd Edition": "3ed",
  "Fbb": "fbb",
  "Portal 1": "por",
  "Portal 3 Kingdoms": "ptk",
  // Universes Beyond and recent sets, where the catalogue's wording differs only in
  // punctuation or a typo. Every one of these was a label that silently fell through
  // to a name-only match.
  "Star Trek: Stardates": "sds",
  "Edge of Eternity: Stella Sights": "eos",
  "Spider-Man Eternal": "spe",
  "Tales Of Middleearth Commander": "ltc",
  "Tales Of Middleearth Commander Variants": "ltc",
  "The Lord Of The Rings Tales Of Middleearth": "ltr",
  "The Lord Of The Rings Tales Of Middleearth Variants": "ltr",
  "Warhammer 40000 Commander": "40k",
  "Secret Lair": "sld",
  "Jurassic Park": "rex",
  "Ftv 20": "v13",
};

const SET_NAME_ALIASES_LOWER: Record<string, string> = Object.fromEntries(
  Object.entries(SET_NAME_ALIASES).map(([label, code]) => [label.toLowerCase(), code]),
);

/**
 * A category can append a packaging qualifier to a set name. The Games Cube files
 * The Hobbit's extended-art printings under "The Hobbit Variants" and its surge
 * foils under "Marvel Commander Surge Foils"; neither is a Scryfall set name, and
 * left unresolved the same card name in another set won the match. Only trailing
 * qualifiers are removed, so a set whose own name merely contains the word keeps
 * resolving directly.
 */
const SET_NAME_GROUPING_SUFFIX = /\s+(?:variants|surge foils|foils|singles)$/i;

/**
 * Set-name key. Apostrophes are dropped rather than turned into a space, so the
 * catalogue's "Dragons Maze" and Scryfall's "Dragon's Maze" become one key. Applied
 * to both sides of the index, never to card names.
 */
function setNameKey(name: string): string {
  return normalizeName(name.replace(/['\u2019]/g, ""));
}

/** True when the store's own name agrees with the printing it claims to be. */
function agreesWithName(normalizedName: string, entry: IndexEntry, nameKey: string, frontKey: string | null): boolean {
  if (normalizedName === nameKey || (frontKey !== null && normalizedName === frontKey)) return true;
  const scraped = withoutFoil(normalizedName);
  const candidates = [nameKey, frontKey, entry.flavorName ? normalizeName(entry.flavorName) : null]
    .filter((key): key is string => key !== null)
    .map(withoutFoil);
  return candidates.some((candidate) =>
    levenshteinDistance(scraped, candidate) <= 2 || ` ${scraped} `.includes(` ${candidate} `));
}

/**
 * Strict variant: the stored name must equal the printing's name, front face, printed
 * flavor name, or the "printed name + oracle name" form some catalogues use. A store
 * whose title merely *contains* the card name is not proof that the title and the
 * collector number describe the same printing.
 */
function agreesExactly(normalizedName: string, entry: IndexEntry, nameKey: string, frontKey: string | null): boolean {
  const compact = (value: string) => withoutFoil(normalizeName(value)).replace(/\s/g, "");
  const scraped = compact(normalizedName);
  const candidates = [nameKey, frontKey, entry.flavorName ? normalizeName(entry.flavorName) : null,
    entry.flavorName ? `${normalizeName(entry.flavorName)} ${nameKey}` : null]
    .filter((key): key is string => key !== null)
    .map(compact);
  return candidates.includes(scraped);
}

interface IndexEntry {
  printingId: string;
  flavorName: string | null;
  collectorNumber: string;
  isFoil: boolean;
  language: string;
  setCode: string;
  finish: "nonfoil" | "foil" | "etched";
  borderColor: string | null;
  frameEffects: string[];
  promoTypes: string[];
}

export class CardMatcher {
  // Primary index: set, collector number, finish and language → printing and its name keys.
  // Uniquely identifies a printing — O(1) lookup, no ambiguity. The name keys let
  // L0 reject a hit whose collector number points at a different card.
  private setCollectorIndex = new Map<string, { entry: IndexEntry; nameKey: string; frontKey: string | null }>();
  private listCollectorIndex = new Map<string, { entry: IndexEntry; nameKey: string; frontKey: string | null }[]>();

  // Same key without the language, so a listing whose store labels the language
  // wrongly can still be identified by set + collector + finish.
  private setCollectorFinishIndex = new Map<string, { entry: IndexEntry; nameKey: string; frontKey: string | null }[]>();

  // Fallback index: normalizedName → list of matching printings
  // Used when a store doesn't provide a collector number.
  private nameIndex = new Map<string, IndexEntry[]>();

  // Front-face index: normalizedFrontFaceName → list of matching printings
  // For DFC cards only (e.g. "delver of secrets" → printings for
  // "Delver of Secrets // Insectile Aberration"). Used when a store lists
  // only the front face name without the back face.
  private frontFaceIndex = new Map<string, IndexEntry[]>();

  // Set name → set code index built from the DB.
  // Allows stores that provide a human-readable set name (Good Games) to benefit
  // from set-based matching without a static alias table.
  private setNameIndex = new Map<string, string | null>(); // null when more than one set uses the name

  // Scryfall id → printing language. A source that references a printing by id
  // identifies the language through that id, so it need not label it.
  private scryfallLanguage = new Map<string, string>();

  /**
   * Load all printings from the DB and build both lookup indexes.
   * Call once before running match() on any cards.
   */
  async build(): Promise<void> {
    const rows = await db
      .select({
        id: schema.printings.id,
        language: schema.printings.language,
        setCode: schema.printings.setCode,
        setName: schema.printings.setName,
        collectorNumber: schema.printings.collectorNumber,
        isFoil: schema.printings.isFoil,
        finish: schema.printings.finish,
        borderColor: schema.printings.borderColor,
        frameEffects: schema.printings.frameEffects,
        promoTypes: schema.printings.promoTypes,
        flavorName: schema.printings.flavorName,
        cardName: schema.cards.name,
      })
      .from(schema.printings)
      .innerJoin(schema.cards, eq(schema.printings.cardId, schema.cards.id));

    for (const row of rows) {
      this.addEntry(
        row.id,
        row.setCode,
        row.setName,
        row.collectorNumber,
        row.isFoil,
        (row.finish as "nonfoil" | "foil" | "etched" | null) ?? null,
        row.borderColor,
        row.frameEffects,
        row.cardName,
        row.language ?? "en",
        row.promoTypes ?? [],
        row.flavorName,
      );
    }

    log.info(
      { printings: rows.length, unique_names: this.nameIndex.size },
      "Card matcher index built",
    );
  }

  /**
   * Populate indexes from a plain array — no DB required.
   * Used only in unit tests.
   */
  buildForTesting(entries: {
    id: string;
    setCode: string;
    setName: string;
    collectorNumber: string;
    isFoil: boolean;
    finish?: "nonfoil" | "foil" | "etched";
    borderColor?: string | null;
    frameEffects?: string[];
    promoTypes?: string[];
    flavorName?: string | null;
    cardName: string;
    language?: string;
  }[]): void {
    for (const row of entries) {
      this.addEntry(
        row.id,
        row.setCode,
        row.setName,
        row.collectorNumber,
        row.isFoil,
        row.finish ?? null,
        row.borderColor ?? null,
        row.frameEffects ?? [],
        row.cardName,
        row.language ?? "en",
        row.promoTypes ?? [],
        row.flavorName ?? null,
      );
    }
  }

  private addEntry(
    id: string,
    setCode: string,
    setName: string,
    collectorNumber: string,
    isFoil: boolean,
    finish: "nonfoil" | "foil" | "etched" | null,
    borderColor: string | null,
    frameEffects: string[],
    cardName: string,
    language = "en",
    promoTypes: string[] = [],
    flavorName: string | null = null,
  ): void {
    const resolvedFinish = finish ?? (isFoil ? "foil" : "nonfoil");
    const nameKey = normalizeName(cardName);
    const frontKey = cardName.includes(" // ") ? normalizeName(cardName.split(" // ")[0]) : null;
    this.scryfallLanguage.set(id.split("_")[0]!, language);

    // Set name → code (e.g. "FINAL FANTASY" → "fin")
    const setNameIndexKey = setNameKey(setName);
    const indexedSet = this.setNameIndex.get(setNameIndexKey);
    this.setNameIndex.set(setNameIndexKey, indexedSet === undefined || indexedSet === setCode ? setCode : null);

    const entry: IndexEntry = {
      printingId: id,
      flavorName,
      collectorNumber,
      isFoil,
      language,
      setCode,
      finish: resolvedFinish,
      borderColor,
      frameEffects,
      promoTypes,
    };

    this.setCollectorIndex.set(`${setCode}:${collectorNumber}:${resolvedFinish}:${language}`, { entry, nameKey, frontKey });
    if (setCode === "plst") {
      const originalNumber = collectorNumber.split("-").at(-1)!;
      const candidates = this.listCollectorIndex.get(originalNumber) ?? [];
      candidates.push({ entry, nameKey, frontKey });
      this.listCollectorIndex.set(originalNumber, candidates);
    }

    const scfKey = `${setCode}:${collectorNumber}:${resolvedFinish}`;
    const scf = this.setCollectorFinishIndex.get(scfKey) ?? [];
    scf.push({ entry, nameKey, frontKey });
    this.setCollectorFinishIndex.set(scfKey, scf);

    const byName = this.nameIndex.get(nameKey) ?? [];
    byName.push(entry);
    this.nameIndex.set(nameKey, byName);

    // Front-face index: DFC cards also indexed by front face name alone.
    // e.g. "Delver of Secrets // Insectile Aberration" → key "delver of secrets"
    if (frontKey) {
      const byFront = this.frontFaceIndex.get(frontKey) ?? [];
      byFront.push(entry);
      this.frontFaceIndex.set(frontKey, byFront);
    }
  }

  /**
   * Resolve a store's set label to a Scryfall code.
   *
   * Returns `undefined` when the name is not known at all, `null` when it is
   * ambiguous across printings, and the code otherwise. Grouping qualifiers are
   * peeled one at a time so "The Hobbit Variants" resolves to The Hobbit, while a
   * name that already matches is never reinterpreted.
   *
   * Public so the read-only diagnostics (`check-shopify`, catalogue audits) can
   * report which of a store's own labels do not resolve, instead of discovering it
   * one wrong price at a time.
   */
  resolveSetLabel(setName: string | null | undefined): string | null | undefined {
    if (!setName) return undefined;
    let candidate = setName;
    for (let depth = 0; depth < 3; depth++) {
      const indexed = this.setNameIndex.get(setNameKey(candidate));
      if (indexed !== undefined) return indexed;
      // "Commander: Star Trek" is the catalogue's prefix form of "Star Trek Commander".
      const commander = /^Commander:\s*(.+)$/i.exec(candidate);
      if (commander) {
        for (const variant of [`${commander[1].trim()} Commander`, commander[1].trim()]) {
          const resolved = this.setNameIndex.get(setNameKey(variant));
          if (resolved !== undefined) return resolved;
        }
      }
      const alias = SET_NAME_ALIASES[candidate] ?? SET_NAME_ALIASES_LOWER[candidate.toLowerCase()];
      if (alias !== undefined) return alias;
      // "FTV Annihilation" is the storefront's shorthand for From the Vault: Annihilation.
      const vault = /^FTV\s+(.+)$/i.exec(candidate);
      if (vault) {
        const fromTheVault = this.setNameIndex.get(setNameKey(`From the Vault: ${vault[1]}`));
        if (fromTheVault !== undefined) return fromTheVault;
      }
      const stripped = candidate.replace(SET_NAME_GROUPING_SUFFIX, "").trim();
      if (stripped === candidate || stripped === "") break;
      candidate = stripped;
    }
    return undefined;
  }

  /**
   * Match a scraped card to a printing in the index.
   * Returns the best match found, or { printingId: null, matchType: "unmatched" }.
   */
  match(card: ScrapedCard, exactPrinting = false): MatchResult {
    if (card.unmatchedReason) return { printingId: null, matchType: "unmatched", confidence: 0 };
    if (card.finishFromExactPrinting) {
      // The retailer does not state a finish. Set + collector can still identify the
      // printing, but only when that printing exists in exactly one finish; anything
      // else stays unmatched rather than guessing which version is being sold.
      const resolvedSet = card.setCode ?? this.resolveSetLabel(card.setName) ?? null;
      if (!resolvedSet || !card.collectorNumber) return { printingId: null, matchType: "unmatched", confidence: 0 };
      const collector = card.collectorNumber;
      const unpadded = unpaddedCollector(collector);
      const finishes = new Set<string>();
      for (const finish of ["nonfoil", "foil", "etched"] as const) {
        for (const key of [`${resolvedSet}:${collector}:${finish}`, `${resolvedSet}:${unpadded}:${finish}`]) {
          for (const row of this.setCollectorFinishIndex.get(key) ?? []) finishes.add(row.entry.finish);
        }
      }
      if (finishes.size !== 1) return { printingId: null, matchType: "unmatched", confidence: 0 };
      const finish = [...finishes][0] as "nonfoil" | "foil" | "etched";
      card = { ...card, finish, isFoil: finish !== "nonfoil" };
    }
    if (card.languageFromScryfallId) {
      // The source identifies the printing but not its language. The id is the
      // printing identity, so its language is evidence — not an English default.
      if (!card.scryfallId) return { printingId: null, matchType: "unmatched", confidence: 0 };
      const language = this.scryfallLanguage.get(card.scryfallId);
      // Unresolved evidence is not permission to guess a language.
      if (!language) return { printingId: null, matchType: "unmatched", confidence: 0 };
      // A source that states a language too is cross-checked: two authorities that
      // disagree identify nothing, so the listing stays unmatched.
      if (card.language && card.language !== language) return { printingId: null, matchType: "unmatched", confidence: 0 };
      card = { ...card, language, requireExactLanguage: true };
    }
    // The legacy pipeline relaxes a store's own Language label when set + collector
    // + finish resolve uniquely. That is a deliberate tolerance for mislabelled
    // English stock — but a listing whose language the source actually declares must
    // never take this shortcut, or the tolerance would silently override the
    // declaration. Strict sources therefore go straight to the exact pipeline.
    if (!exactPrinting && !card.requireExactLanguage && (card.language ?? "en") === "en" && !card.scryfallId && !card.requiredPromoType) return this.matchLegacy(card);
    if (isArtCard(card)) return { printingId: null, matchType: "unmatched", confidence: 0 };

    const namedSetCode = this.resolveSetLabel(card.setName);
    const resolvedSetCode = card.setCode ?? namedSetCode ?? null;

    const normalizedName = normalizeName(stripVariant(card.rawName));
    const finish = card.finish ?? (card.isFoil ? "foil" : "nonfoil");
    const language = card.language ?? "en";
    // A treatment is inferred from marketing words in a title ("Full Art", "Showcase"),
    // so it is the weakest signal here. Set + collector + finish + language already
    // identify exactly one printing, which means applying a guessed treatment on top
    // can only reject a correct match — it can never add information. It is therefore
    // not part of this predicate; `byTreatment` is only used to break a remaining tie.
    const treatmentMatches = card.treatment ? byTreatment(card.treatment) : () => true;
    const compatible = (entry: IndexEntry) =>
      entry.language === language && entry.finish === finish && matchesFoilTreatment(entry, card) &&
      (!resolvedSetCode || entry.setCode === resolvedSetCode) &&
      (!card.scryfallId || entry.printingId.split("_")[0] === card.scryfallId) &&
      (!card.requiredPromoType || entry.promoTypes.includes(card.requiredPromoType)) &&
      treatmentMatches(entry);
    const unmatched: MatchResult = { printingId: null, matchType: "unmatched", confidence: 0 };
    const requireExactName = exactPrinting || language !== "en" || !!card.scryfallId;

    if (!normalizedName || (!resolvedSetCode && (card.setName || card.collectorNumber || requireExactName))) {
      return unmatched;
    }

    const named = this.nameIndex.get(normalizedName);
    const front = this.frontFaceIndex.get(normalizedName);
    if (card.collectorNumber) {
      const collector = card.collectorNumber;
      const unpadded = collector.replace(/^0+(?=\d)/, "");
      /** Language-free lookup: set + collector + finish already identify the printing. */
      const byLanguageFree = (): { entry: IndexEntry; nameKey: string } | undefined => {
        for (const key of [`${resolvedSetCode}:${collector}:${finish}`, `${resolvedSetCode}:${unpadded}:${finish}`]) {
          const rows = this.setCollectorFinishIndex.get(key);
          if (rows?.length === 1) return rows[0];
        }
        return undefined;
      };
      // A store's own Language option can disagree with the printing it is selling
      // (Crit Hit labels the Phyrexian-script Swamp "English"). Only when the exact
      // language lookup misses do we drop it — and then only if that leaves exactly
      // one printing, so this can never pick between two genuine language variants.
      let hit: { entry: IndexEntry; nameKey: string; frontKey?: string | null } | undefined =
        this.setCollectorIndex.get(`${resolvedSetCode}:${collector}:${finish}:${language}`)
        ?? this.setCollectorIndex.get(`${resolvedSetCode}:${unpadded}:${finish}:${language}`);
      if (card.scryfallId) {
        // Several records can share set/collector/finish/language. The ordinary
        // index keeps only one of them; use the supplied UUID to select from all
        // candidates before applying the usual identity and treatment checks.
        const candidates = [
          ...(this.setCollectorFinishIndex.get(`${resolvedSetCode}:${collector}:${finish}`) ?? []),
          ...(collector === unpadded ? [] : this.setCollectorFinishIndex.get(`${resolvedSetCode}:${unpadded}:${finish}`) ?? []),
        ].filter((row) => row.entry.language === language && row.entry.printingId.split("_")[0] === card.scryfallId);
        hit = candidates.length === 1 ? candidates[0] : undefined;
      }
      let relaxed = false;
      if ((!hit || !compatible(hit.entry)) && language === "en" && !card.requireExactLanguage) {
        // Only an English listing may fall back this way. A listing the store declares
        // as another language must keep matching on that language, or a Japanese
        // printing would silently resolve to the English one.
        const alt = byLanguageFree();
        // Everything compatible() checks except the language label and the treatment
        // guessed from the title.
        if (alt && matchesFoilTreatment(alt.entry, card) && alt.entry.finish === finish
          && (!resolvedSetCode || alt.entry.setCode === resolvedSetCode)
          && (!card.scryfallId || alt.entry.printingId.split("_")[0] === card.scryfallId)
          && (!card.requiredPromoType || alt.entry.promoTypes.includes(card.requiredPromoType))) {
          hit = alt;
          relaxed = true;
        }
      }
      if (!hit) return unmatched;
      if (!relaxed && !compatible(hit.entry)) return unmatched;

      const exactName = normalizedName === hit.nameKey || normalizedName === hit.frontKey;
      if (exactName) return { printingId: hit.entry.printingId, matchType: "set_collector", confidence: 1 };

      // A reskin prints its own name: the card page shows that name, the store lists
      // it, and the printing records it as flavor_name. Requiring the oracle name here
      // would reject the one offer that is provably the same printing.
      if (!named && !front && (requireExactName
        ? agreesExactly(normalizedName, hit.entry, hit.nameKey, hit.frontKey ?? null)
        : agreesWithName(normalizedName, hit.entry, hit.nameKey, hit.frontKey ?? null))) {
        return { printingId: hit.entry.printingId, matchType: "set_collector", confidence: 1 };
      }
      if (requireExactName) return unmatched;
    }

    const byName = named ?? front;
    if (byName) {
      const candidates = byName.filter(compatible);
      if (candidates.length !== 1) return unmatched;
      return {
        printingId: candidates[0].printingId,
        matchType: named ? (resolvedSetCode ? "exact" : "name_foil") : "front_face",
        confidence: resolvedSetCode ? 1 : card.treatment ? 0.95 : 0.85,
      };
    }
    if (requireExactName) return unmatched;

    let bestDist = 3;
    let bestCandidates: IndexEntry[] = [];
    for (const [key, entries] of this.nameIndex) {
      if (Math.abs(key.length - normalizedName.length) > bestDist) continue;
      const distance = levenshteinDistance(normalizedName, key);
      if (distance > 2 || distance > bestDist) continue;
      const candidates = entries.filter(compatible);
      if (candidates.length === 0) continue;
      if (distance < bestDist) {
        bestDist = distance;
        bestCandidates = [];
      }
      bestCandidates.push(...candidates);
    }
    if (bestCandidates.length !== 1) return unmatched;
    return { printingId: bestCandidates[0].printingId, matchType: "fuzzy", confidence: 1 - bestDist * 0.2 };
  }

  /** Opt-in conversion for a source's generic promo category, never name-only. */
  matchSourceCollector(card: ScrapedCard): MatchResult {
    const unmatched: MatchResult = { printingId: null, matchType: "unmatched", confidence: 0 };
    if (!card.resolveSetFromCollector || card.setCode || !card.collectorNumber) return unmatched;
    const key = normalizeName(stripVariant(card.rawName));
    const finish = card.finish ?? (card.isFoil ? "foil" : "nonfoil");
    const family = (entry: IndexEntry) => {
      if (card.setName === "Prerelease Cards") return entry.promoTypes.includes("prerelease");
      if (card.setName === "Buy-A-Box Promos") return entry.promoTypes.includes("buyabox");
      if (card.setName === "FNM Promos") return /^f(?:\d{2}|nm)$/.test(entry.setCode);
      if (card.setName === "Game Day & Store Championship Promos") return entry.promoTypes.some((p) => /^(gameday|storechampionship)$/.test(p));
      return false;
    };
    const candidates = (this.nameIndex.get(key) ?? this.frontFaceIndex.get(key) ?? []).filter((entry) =>
      entry.collectorNumber.toLowerCase() === card.collectorNumber!.toLowerCase() &&
      entry.language === (card.language ?? "en") && entry.finish === finish &&
      family(entry) &&
      (!card.treatment || byTreatment(card.treatment)(entry)));
    if (candidates.length !== 1) return unmatched;
    return this.match({ ...card, setCode: candidates[0].setCode, setName: null }, true);
  }

  /** Good Games catalogue spelling differences; never a name-only/fuzzy match. */
  matchCatalogueName(card: ScrapedCard): MatchResult {
    const unmatched: MatchResult = { printingId: null, matchType: "unmatched", confidence: 0 };
    if (!card.sourceNameCleanup || !card.collectorNumber || isArtCard(card)) return unmatched;
    const set = card.setCode ?? this.resolveSetLabel(card.setName) ?? null;
    if (!set) return unmatched;
    const finish = card.finish ?? (card.isFoil ? "foil" : "nonfoil");
    let target = this.setCollectorIndex.get(`${set}:${card.collectorNumber}:${finish}:${card.language ?? "en"}`);
    if (!target && set === "plst" && /^\d+[a-z]?$/i.test(card.collectorNumber)) {
      // Some catalogues retain the original number but omit The List's set-code
      // prefix. Require one exact name/number/finish/language candidate in PLST.
      const name = normalizeName(card.rawName).replace(/\s/g, "");
      const candidates = (this.listCollectorIndex.get(card.collectorNumber) ?? []).filter(({ entry, nameKey, frontKey }) =>
        entry.setCode === "plst" && entry.finish === finish && entry.language === (card.language ?? "en") &&
        entry.collectorNumber.split("-").at(-1) === card.collectorNumber &&
        [nameKey, frontKey].some((key) => key?.replace(/\s/g, "") === name));
      if (candidates.length === 1) target = candidates[0];
    }
    if (!target) return unmatched;
    // Verified catalogue suffixes are metadata, including Bob Ross land titles.
    // Apostrophes may be omitted by the source ("Garruks", "Cant", "Smugglers").
    const compact = (name: string) => normalizeName(name).replace(/\s/g, "");
    const names = [card.rawName, ...(card.alternateName ? card.rawName.split(" // ") : [])];
    const expected = [target.nameKey, ...(target.frontKey ? [target.frontKey] : [])];
    if (target.entry.flavorName) expected.push(normalizeName(target.entry.flavorName), normalizeName(`${target.entry.flavorName} ${target.nameKey}`));
    const clean = (name: string) => name
      .replace(/\s+(?:Extended Art|Borderless)(?:\s+(?:Surge\s+)?Foil)?$/i, "")
      .replace(/\s+Stained Glass$/i, "")
      .replace(/\s+(?:\d+\s+)?Bob Ross$/i, "");
    const key = expected.find((candidate) => names.some((name) => compact(clean(name)) === compact(candidate)));
    return key ? this.match({ ...card, sourceTitle: card.sourceTitle ?? card.rawName, rawName: target.nameKey, setCode: set, setName: null,
      collectorNumber: target.entry.collectorNumber }, true) : unmatched;
  }

  /**
   * Explain an unmatched listing without changing what matched.
   *
   * Reads the same indexes the matcher used, so the cause is derived from the
   * evidence the source actually supplied. It deliberately does not re-run the
   * fallback pipeline: a listing that reached this point is unmatched, and the
   * question is which input was missing or contradictory.
   */
  diagnose(card: ScrapedCard): UnmatchedReason {
    if (card.unmatchedReason) return "source_incomplete";
    if (isArtCard(card)) return "art_card";
    const normalizedName = normalizeName(stripVariant(card.rawName));
    if (!normalizedName) return "parser_failure";

    const language = card.language ?? "en";
    const finish = card.finish ?? (card.isFoil ? "foil" : "nonfoil");
    const named = this.nameIndex.get(normalizedName) ?? this.frontFaceIndex.get(normalizedName) ?? [];

    const label = card.setName;
    const resolved = card.setCode ?? this.resolveSetLabel(label) ?? null;
    if (!card.setCode && label && this.resolveSetLabel(label) === undefined) return "unknown_set";

    if (!card.collectorNumber) return named.length ? "missing_collector" : "unknown_name";
    if (!/^[a-z0-9-]+$/i.test(card.collectorNumber)) return "collector_format";
    if (!named.length) return "unknown_name";

    const inLanguage = named.filter((entry) => entry.language === language);
    if (!inLanguage.length) return "unsupported_language";
    const inSet = resolved ? inLanguage.filter((entry) => entry.setCode === resolved) : inLanguage;
    // A known card name that has no printing in the set the source named is the
    // "promo abbreviation" case: the set is the unreliable part, not the name.
    if (resolved && inSet.length === 0) return "unknown_set";
    if (inSet.length > 0 && !inSet.some((entry) => entry.finish === finish)) return "finish_mismatch";
    const inFinish = inSet.filter((entry) => entry.finish === finish);
    if (card.treatment && inFinish.length > 0 && !inFinish.some(byTreatment(card.treatment!))) return "alternate_treatment";
    if (inFinish.length > 1) return "ambiguous_printing";
    return "no_exact_printing";
  }

  private matchLegacy(card: ScrapedCard): MatchResult {
    if (isArtCard(card)) return { printingId: null, matchType: "unmatched", confidence: 0 };

    const resolvedSetCode = card.setCode ?? this.resolveSetLabel(card.setName) ?? null;

    const normalizedName = normalizeName(stripVariant(card.rawName));

    // ── L0: set + collector + finish ─────────────────────────────────────────
    // A collector number that points at a different card is contradictory evidence,
    // not a correction. Token products carry numbers that collide with real cards
    // ("Beast Token // Thopter Token (008)" in Double Masters is Avacyn, Angel of
    // Hope 2XM #8), and a store can file the wrong SKU beside a correct title. Only
    // a name that agrees with the printing — including its printed flavor name for
    // reskins — may take the collector number's word for it.
    if (resolvedSetCode && card.collectorNumber) {
      const cardFinish = card.finish ?? (card.isFoil ? "foil" : "nonfoil");
      const unpadded = card.collectorNumber.replace(/^0+(?=\d)/, "");
      // A store's own Language option can disagree with the printing it is selling
      // (Crit Hit labels the Phyrexian-script Swamp "English"). The language-free
      // index is only consulted when the exact lookup misses, only for a listing that
      // did not declare its language, and only when it resolves uniquely.
      let hit = this.setCollectorIndex.get(`${resolvedSetCode}:${card.collectorNumber}:${cardFinish}:en`)
        ?? this.setCollectorIndex.get(`${resolvedSetCode}:${unpadded}:${cardFinish}:en`);
      if (!hit && !card.requireExactLanguage) {
        for (const key of [`${resolvedSetCode}:${card.collectorNumber}:${cardFinish}`, `${resolvedSetCode}:${unpadded}:${cardFinish}`]) {
          const rows = this.setCollectorFinishIndex.get(key);
          if (rows?.length === 1) {
            hit = { entry: rows[0].entry, nameKey: rows[0].nameKey, frontKey: null };
            break;
          }
        }
      }
      if (hit && !matchesFoilTreatment(hit.entry, card)) {
        return { printingId: null, matchType: "unmatched", confidence: 0 };
      }
      if (hit && agreesWithName(normalizedName, hit.entry, hit.nameKey, hit.frontKey)) {
        return { printingId: hit.entry.printingId, matchType: "set_collector", confidence: 1.0 };
      }
      if (hit) {
        log.debug(
          { set: resolvedSetCode, collector_number: card.collectorNumber, scraped_name: normalizedName },
          "Collector number points at a different card — using name match",
        );
      }
    }

    return this.matchByName(card, normalizedName, resolvedSetCode);
  }

  /** Name-driven levels: exact name, DFC front face, then fuzzy. */
  private matchByName(card: ScrapedCard, normalizedName: string, resolvedSetCode: string | null): MatchResult {
    // ── Name lookup ───────────────────────────────────────────────────────────
    const byName = this.nameIndex.get(normalizedName)?.filter((e) => e.language === "en" && matchesFoilTreatment(e, card));

    if (byName?.length) {
      return this.eliminationMatch(byName, card, resolvedSetCode, "exact", "name_foil");
    }

    // ── Front-face fallback (DFC) ─────────────────────────────────────────────
    const byFrontFace = this.frontFaceIndex.get(normalizedName)?.filter((e) => e.language === "en" && matchesFoilTreatment(e, card));
    if (byFrontFace?.length) {
      return this.eliminationMatch(byFrontFace, card, resolvedSetCode, "front_face", "front_face");
    }

    // ── Fuzzy fallback (Levenshtein ≤ 2) ─────────────────────────────────────
    let bestDist = 3;
    let bestCandidates: IndexEntry[] | null = null;
    for (const [key, entries] of this.nameIndex) {
      if (Math.abs(key.length - normalizedName.length) >= bestDist) continue;
      const dist = levenshteinDistance(normalizedName, key);
      if (dist < bestDist) {
        const english = entries.filter((e) => e.language === "en" && matchesFoilTreatment(e, card));
        if (!english.length) continue;
        bestDist = dist;
        bestCandidates = english;
      }
    }
    if (bestCandidates) {
      const byFoil = card.finish
        ? bestCandidates.filter((c) => c.finish === card.finish)
        : bestCandidates.filter((c) => c.isFoil === card.isFoil);
      const match = byFoil.sort(byCollectorNumber)[0] ?? bestCandidates.sort(byCollectorNumber)[0];
      return { printingId: match.printingId, matchType: "fuzzy", confidence: Math.max(0.5, 1 - bestDist * 0.2) };
    }

    return { printingId: null, matchType: "unmatched", confidence: 0 };
  }

  /**
   * Elimination pipeline: narrow a candidate pool using every available signal,
   * never zeroing out. Returns the best match with a confidence score.
   *
   * matchTypeWithSet / matchTypeWithoutSet control what matchType is reported
   * so callers can distinguish exact (name+set) from front_face paths.
   */
  private eliminationMatch(
    candidates: IndexEntry[],
    card: ScrapedCard,
    resolvedSetCode: string | null,
    matchTypeWithSet: MatchResult["matchType"],
    matchTypeWithoutSet: MatchResult["matchType"],
  ): MatchResult {
    const initial = candidates.length;
    let pool = candidates.filter((entry) => matchesFoilTreatment(entry, card)).sort(byCollectorNumber);

    // 1. Narrow by set. A code the index does not know is a store's own abbreviation
    // (a Buy-a-Box promo filed under its own SKU prefix, say), not evidence — so the
    // pool is left intact and the set never corroborates the result.
    let setKnown = false;
    if (resolvedSetCode !== null) {
      const bySet = pool.filter((e) => e.setCode === resolvedSetCode);
      if (bySet.length > 0) {
        pool = bySet;
        setKnown = true;
      }
    }

    // 2. Narrow by finish/foil
    pool = narrow(pool, card.finish
      ? (e) => e.finish === card.finish
      : (e) => e.isFoil === card.isFoil,
    );

    // 3. Narrow by the collector number the store printed.
    //
    // This runs before treatment on purpose: a treatment is inferred from marketing
    // words in a title ("Full Art", "Showcase"), and a mis-inferred one could hide the
    // only correct printing. A number the store actually printed is better evidence.
    //
    // One card name is printed by many sets, and a reskin set reprints the card under a
    // new printed name while keeping the oracle name, so a candidate's position in the
    // pool means nothing — only a collector hit is evidence.
    const collectorApplied = card.collectorNumber
      ? (() => {
          const wanted = unpaddedCollector(card.collectorNumber!);
          const byCollector = pool.filter((e) => unpaddedCollector(e.collectorNumber) === wanted);
          if (byCollector.length === 0) return false;
          pool = byCollector;
          return true;
        })()
      : false;

    // 4. Narrow by treatment (borderless / showcase / extendedart / fullart), which can
    // only break a remaining tie.
    const treatment = card.treatment;
    if (treatment) {
      pool = narrow(pool, byTreatment(treatment));
    }

    // 5. A store that named a set we cannot resolve has not said which printing it
    // means once the same name exists in more than one set. Picking the first
    // candidate put a Spotlight Series promo on a The Hobbit extended-art offer and
    // a Star Trek surge foil on an Apocalypse foil. Where the name leaves one set,
    // there is nothing to guess.
    if (resolvedSetCode === null && card.setName && new Set(pool.map((e) => e.setCode)).size > 1) {
      return { printingId: null, matchType: "unmatched", confidence: 0 };
    }

    // 6. A store that named a set we cannot resolve and gave a collector number that
    // matches no printing has told us nothing verifiable. Refusing is the whole point:
    // taking the first candidate put a Throne of Eldraine promo on a Star Trek
    // reprint, because that reprint happened to have the lowest collector number.
    if (pool.length !== 1 && resolvedSetCode !== null && !setKnown) {
      return { printingId: null, matchType: "unmatched", confidence: 0 };
    }

    // 7. Everything else keeps the stores' existing fallback: an unambiguous set, or a
    // name/list that carries no set at all, resolves to the best candidate as before.
    const pick = pool[0];
    if (!pick) return { printingId: null, matchType: "unmatched", confidence: 0 };

    if (!setKnown && collectorApplied) {
      // Name + finish + the store's own collector number, set unverified.
      return { printingId: pick.printingId, matchType: "name_only", confidence: 0.9 };
    }
    const matchType = setKnown ? matchTypeWithSet : matchTypeWithoutSet === "front_face" ? "front_face" : "name_foil";
    const confidence = scoreConfidence(initial, pool.length, { set: setKnown, treatment: treatment !== undefined });

    return { printingId: pick.printingId, matchType, confidence };
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Hard constraint across exact, legacy, fuzzy and catalogue fallback paths.
// A source that only says "Foil" cannot silently price a Surge Foil printing.
function matchesFoilTreatment(entry: IndexEntry, card: ScrapedCard): boolean {
  const surge = isSurgeFoil(card.sourceTitle ?? card.rawName);
  return entry.finish === (card.finish ?? (card.isFoil ? "foil" : "nonfoil"))
    && entry.promoTypes.includes("surgefoil") === surge && (!surge || entry.finish === "foil");
}

/** "040" and "40" are the same collector number; "12a" keeps its suffix. */
function unpaddedCollector(collector: string): string {
  return collector.replace(/^0+(?=\d)/, "").toLowerCase();
}

function withoutFoil(normalized: string): string {
  return normalized.replace(/\bfoil\b/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Returns a filter that matches a printing's visual treatment against a
 * canonical treatment tag extracted from the store title.
 */
function byTreatment(treatment: string): (e: IndexEntry) => boolean {
  return (e: IndexEntry) => {
    if (treatment === "borderless")  return e.borderColor === "borderless";
    if (treatment === "showcase")    return e.frameEffects.includes("showcase");
    if (treatment === "extendedart") return e.frameEffects.includes("extendedart");
    if (treatment === "fullart")     return e.frameEffects.includes("fullart");
    if (treatment === "silverscroll") return e.promoTypes.includes("silverscroll");
    return true; // unknown treatment → don't filter
  };
}

function byCollectorNumber(a: IndexEntry, b: IndexEntry): number {
  const an = parseInt(a.collectorNumber, 10);
  const bn = parseInt(b.collectorNumber, 10);
  if (isNaN(an) && isNaN(bn)) return 0;
  if (isNaN(an)) return 1;
  if (isNaN(bn)) return -1;
  return an - bn;
}

/**
 * Apply filter to candidates — if the result would be empty, return the
 * original pool unchanged. This ensures we never zero out by over-filtering.
 */
function narrow(candidates: IndexEntry[], filter: (e: IndexEntry) => boolean): IndexEntry[] {
  const filtered = candidates.filter(filter);
  return filtered.length > 0 ? filtered : candidates;
}


function scoreConfidence(
  initial: number,
  final: number,
  signals: { set: boolean; treatment: boolean },
): number {
  if (final === 1) {
    if (signals.set) return 1.0;   // set+finish narrowed to a unique printing — unambiguous
    if (signals.treatment) return 0.95; // treatment alone narrowed without set
    return 0.85; // name + finish uniquely identified one printing, no set signal
  }
  // Multiple candidates remain — grade by reduction and signals used
  if (signals.set) return final <= 3 ? 0.75 : 0.65;
  const reduction = 1 - final / initial;
  return Math.max(0.5, 0.6 + reduction * 0.1);
}
