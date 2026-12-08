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
import { normalizeName, normalizeSetName, stripVariant, levenshteinDistance } from "@mtg-au/shared";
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
  private setCollectorFinishIndex = new Map<string, { entry: IndexEntry; nameKey: string }[]>();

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

    // Set name → code (e.g. "FINAL FANTASY" → "fin")
    const setNameKey = normalizeSetName(setName);
    const indexedSet = this.setNameIndex.get(setNameKey);
    this.setNameIndex.set(setNameKey, indexedSet === undefined || indexedSet === setCode ? setCode : null);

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
    scf.push({ entry, nameKey });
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
   * Match a scraped card to a printing in the index.
   * Returns the best match found, or { printingId: null, matchType: "unmatched" }.
   */
  match(card: ScrapedCard, exactPrinting = false): MatchResult {
    if (!exactPrinting && (card.language ?? "en") === "en" && !card.scryfallId) return this.matchLegacy(card);
    if (isArtCard(card)) return { printingId: null, matchType: "unmatched", confidence: 0 };

    const setAliases: Record<string, string> = {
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
    };
    const namedSetCode = card.setName ? this.setNameIndex.get(normalizeSetName(card.setName)) : undefined;
    const resolvedSetCode = card.setCode ?? (namedSetCode === undefined && card.setName
      ? setAliases[card.setName] ?? null
      : namedSetCode ?? null);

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
      entry.language === language && entry.finish === finish &&
      (!resolvedSetCode || entry.setCode === resolvedSetCode) &&
      (!card.scryfallId || entry.printingId.split("_")[0] === card.scryfallId) &&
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
      let relaxed = false;
      if ((!hit || !compatible(hit.entry)) && language === "en") {
        // Only an English listing may fall back this way. A listing the store declares
        // as another language must keep matching on that language, or a Japanese
        // printing would silently resolve to the English one.
        const alt = byLanguageFree();
        // Everything compatible() checks except the language label and the treatment
        // guessed from the title.
        if (alt && alt.entry.finish === finish
          && (!resolvedSetCode || alt.entry.setCode === resolvedSetCode)
          && (!card.scryfallId || alt.entry.printingId.split("_")[0] === card.scryfallId)) {
          hit = alt;
          relaxed = true;
        }
      }
      if (!hit) return unmatched;
      if (!relaxed && !compatible(hit.entry)) return unmatched;

      const exactName = normalizedName === hit.nameKey || normalizedName === hit.frontKey;
      if (exactName) return { printingId: hit.entry.printingId, matchType: "set_collector", confidence: 1 };
      if (requireExactName) return unmatched;

      // A store may prefix a flavor name or insert “foil” into the name.
      const scraped = withoutFoil(normalizedName);
      const indexed = withoutFoil(hit.nameKey);
      const indexedFront = hit.frontKey && withoutFoil(hit.frontKey);
      if (!named && !front && indexed && (levenshteinDistance(scraped, indexed) <= 2 || ` ${scraped} `.includes(` ${indexed} `) ||
        (indexedFront && ` ${scraped} `.includes(` ${indexedFront} `)))) {
        return { printingId: hit.entry.printingId, matchType: "set_collector", confidence: 1 };
      }
      // A known card name can expose a faulty collector number. Allow a
      // correction only when the other printing details leave one candidate.
      if (!named && !front) return { printingId: hit.entry.printingId, matchType: "set_collector", confidence: 0.9 };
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
    const set = card.setCode ?? (card.setName ? this.setNameIndex.get(normalizeSetName(card.setName)) : null);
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
    return key ? this.match({ ...card, rawName: target.nameKey, setCode: set, setName: null,
      collectorNumber: target.entry.collectorNumber }, true) : unmatched;
  }

  private matchLegacy(card: ScrapedCard): MatchResult {
    if (isArtCard(card)) return { printingId: null, matchType: "unmatched", confidence: 0 };

    const resolvedSetCode = card.setCode
      ?? (card.setName ? (this.setNameIndex.get(normalizeSetName(card.setName)) ?? null) : null);

    const normalizedName = normalizeName(stripVariant(card.rawName));

    // ── L0: set + collector + finish ─────────────────────────────────────────
    // A hit whose name disagrees is held back rather than discarded: it only loses
    // if the name identifies some other card below. Listings titled by flavour name
    // alone ("Godzilla, King of the Monsters" for Zilortha) name nothing in the
    // index — printings carry no flavor_name — so the collector number is then the
    // best evidence we have.
    let disputedHit: string | null = null;
    if (resolvedSetCode && card.collectorNumber) {
      const cardFinish = card.finish ?? (card.isFoil ? "foil" : "nonfoil");
      const unpadded = card.collectorNumber.replace(/^0+(?=\d)/, "");
      // Set + collector + finish already identify one printing, so a store's own
      // Language label is not allowed to hide it: Crit Hit files the Phyrexian-script
      // Swamp as "English", which used to leave only the other Swamps in the set and
      // price a ~$100 card at the common one's cost. The language-free index is only
      // consulted when the exact lookup misses, and only when it resolves uniquely.
      let hit = this.setCollectorIndex.get(`${resolvedSetCode}:${card.collectorNumber}:${cardFinish}:en`)
        ?? this.setCollectorIndex.get(`${resolvedSetCode}:${unpadded}:${cardFinish}:en`);
      if (!hit) {
        for (const key of [`${resolvedSetCode}:${card.collectorNumber}:${cardFinish}`, `${resolvedSetCode}:${unpadded}:${cardFinish}`]) {
          const rows = this.setCollectorFinishIndex.get(key);
          if (rows?.length === 1) {
            hit = { entry: rows[0].entry, nameKey: rows[0].nameKey, frontKey: null };
            break;
          }
        }
      }
      if (hit) {
        // Distance ≤ 2 tolerates store typos/punctuation, same as the fuzzy fallback.
        // Whole-word containment covers listings that prefix a flavour name to the
        // real one ("Tidus, Zanarkand Fayth Thrasios, Triton Hero") and DFCs listed
        // by front face. "foil" is dropped from both sides: stores inject it mid-name
        // ("Herald of Eternal Foil Dawn"), and it can't be stripped at parse time
        // because some real names contain it ("Lavinia, Foil to Conspiracy").
        const scraped = withoutFoil(normalizedName);
        const indexed = withoutFoil(hit.nameKey);
        const front = hit.frontKey && withoutFoil(hit.frontKey);
        const nameAgrees = levenshteinDistance(scraped, indexed) <= 2
          || ` ${scraped} `.includes(` ${indexed} `)
          || (front !== null && ` ${scraped} `.includes(` ${front} `));
        if (nameAgrees) {
          return { printingId: hit.entry.printingId, matchType: "set_collector", confidence: 1.0 };
        }
        disputedHit = hit.entry.printingId;
      }
    }

    const result = this.matchByName(card, normalizedName, resolvedSetCode);
    if (disputedHit) {
      if (result.printingId) {
        log.debug(
          { set: resolvedSetCode, collector_number: card.collectorNumber, scraped_name: normalizedName },
          "Collector number points at a different card — using name match",
        );
        return result;
      }
      return { printingId: disputedHit, matchType: "set_collector", confidence: 0.9 };
    }
    return result;
  }

  /** Name-driven levels: exact name, DFC front face, then fuzzy. */
  private matchByName(card: ScrapedCard, normalizedName: string, resolvedSetCode: string | null): MatchResult {
    // ── Name lookup ───────────────────────────────────────────────────────────
    const byName = this.nameIndex.get(normalizedName)?.filter((e) => e.language === "en");

    if (byName?.length) {
      return this.eliminationMatch(byName, card, resolvedSetCode, "exact", "name_foil");
    }

    // ── Front-face fallback (DFC) ─────────────────────────────────────────────
    const byFrontFace = this.frontFaceIndex.get(normalizedName)?.filter((e) => e.language === "en");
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
        const english = entries.filter((e) => e.language === "en");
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
    let pool = [...candidates].sort(byCollectorNumber);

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

    // 5. A store that named a set we cannot resolve and gave a collector number that
    // matches no printing has told us nothing verifiable. Refusing is the whole point:
    // taking the first candidate put a Throne of Eldraine promo on a Star Trek
    // reprint, because that reprint happened to have the lowest collector number.
    if (pool.length !== 1 && resolvedSetCode !== null && !setKnown) {
      return { printingId: null, matchType: "unmatched", confidence: 0 };
    }

    // 6. Everything else keeps the stores' existing fallback: an unambiguous set, or a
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
