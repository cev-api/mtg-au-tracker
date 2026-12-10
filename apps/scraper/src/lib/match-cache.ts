/**
 * Persistent reuse of source-product → Scryfall-printing mappings.
 *
 * 2.2M offers are ingested nightly. Most of their identification inputs — name,
 * set, collector number, finish, language — did not move since yesterday, so
 * re-running the matcher over them is pure CPU. The source key (variant id, else
 * product id, else URL) says which upstream thing this is; the identity
 * fingerprint says whether the inputs that produced the cached answer still hold.
 *
 * Deliberately conservative:
 *
 *  - Only `set_collector` and `exact` results are reused. A name-only, front-face
 *    or fuzzy match is still re-derived every run; caching a guess as verified is
 *    how a wrong price becomes permanent.
 *  - An unmatched result is cached only as a *negative* with a short expiry, and
 *    is reconsidered daily because the Scryfall import can create the printing
 *    that was missing.
 *  - An entry is ignored when the matcher revision changes or the printing no
 *    longer exists, so a matching fix and a data refresh both take effect.
 */

import { sql } from "drizzle-orm";
import type { ScrapedCard } from "@mtg-au/shared";
import {
  MATCH_CACHE_ENABLED,
  MATCH_CACHE_MAX_ENTRIES,
  MATCH_CACHE_NEGATIVE_TTL_HOURS,
  parserRevisionFor,
} from "./config.js";
import { db } from "./db.js";
import { logger } from "./logger.js";
import { identityFingerprint, MATCHER_REVISION, sourceKeyFor } from "../matching/identity.js";
import type { MatchResult } from "../matching/card-matcher.js";

const log = logger.child({ component: "match-cache" });

export interface CachedMatch {
  printingId: string | null;
  matchType: MatchResult["matchType"];
  confidence: number;
  reason: string | null;
}

interface Entry extends CachedMatch {
  fingerprint: string;
  /**
   * True for an unmatched result with a short expiry. Loaded rows have already
   * been filtered by `expires_at > now()` in SQL, so no in-memory clock is needed.
   */
  negative: boolean;
}

/** Match types whose result is an unambiguous printing, not a guess. */
const REUSABLE_MATCH_TYPES = new Set<MatchResult["matchType"]>(["set_collector", "exact"]);

/** Causes worth remembering for a day; a parser failure is expected to be fixed sooner. */
const CACHEABLE_NEGATIVE_REASONS = new Set([
  "art_card", "unknown_set", "missing_collector", "collector_format", "unknown_name",
  "unsupported_language", "finish_mismatch", "alternate_treatment", "ambiguous_printing",
  "no_exact_printing",
]);

export class SourceMatchCache {
  private readonly entries: Map<string, Entry>;
  private readonly pending = new Map<string, Entry>();
  private readonly removed = new Set<string>();
  private hits = 0;
  private misses = 0;
  /** Measured cost, so the cache's own I/O can be compared with the CPU it saves. */
  private loadMs = 0;
  private persistMs = 0;
  private lookupMs = 0;
  private readonly parserRevision: number;

  private constructor(
    private readonly storeId: string,
    entries: Map<string, Entry>,
  ) {
    this.entries = entries;
    this.parserRevision = parserRevisionFor(storeId);
  }

  /** Load the store's reusable mappings, or null when caching is off/oversized. */
  static async load(storeId: string): Promise<SourceMatchCache | null> {
    if (!MATCH_CACHE_ENABLED) return null;
    const started = performance.now();
    try {
      const countRows = await db.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM source_match_cache WHERE store_id = ${storeId}
      `);
      const count = countRows[0]?.count ?? 0;
      if (count > MATCH_CACHE_MAX_ENTRIES) {
        log.warn({ store: storeId, count, limit: MATCH_CACHE_MAX_ENTRIES },
          "Match cache exceeds the configured entry limit — matching without reuse this run");
        return null;
      }
      // A stale printing id is dropped here rather than at publication: a Scryfall
      // re-import may have removed it, and reusing it would fail the FK later.
      const rows = await db.execute<{
        source_key: string; identity_fingerprint: string; printing_id: string | null;
        match_type: string; confidence: string; unmatched_reason: string | null;
        negative: boolean;
      }>(sql`
        SELECT c.source_key, c.identity_fingerprint, c.printing_id, c.match_type, c.confidence::text,
               c.unmatched_reason, (c.expires_at IS NOT NULL) AS negative
        FROM source_match_cache c
        WHERE c.store_id = ${storeId}
          AND c.matcher_revision = ${MATCHER_REVISION}
          -- A parser or adapter option change can alter the result without touching
          -- any field the identity fingerprint covers, so the revision is stored per
          -- source and compared here rather than inferred.
          AND c.parser_revision = ${parserRevisionFor(storeId)}
          AND (c.expires_at IS NULL OR c.expires_at > now())
          AND (c.printing_id IS NULL OR EXISTS (SELECT 1 FROM printings p WHERE p.id = c.printing_id))
      `);
      const entries = new Map<string, Entry>();
      for (const row of rows) {
        entries.set(row.source_key, {
          printingId: row.printing_id,
          matchType: row.match_type as MatchResult["matchType"],
          confidence: Number(row.confidence),
          reason: row.unmatched_reason,
          fingerprint: row.identity_fingerprint,
          negative: row.negative,
        });
      }
      const cache = new SourceMatchCache(storeId, entries);
      cache.loadMs = performance.now() - started;
      log.info({ store: storeId, cached: entries.size, load_ms: Math.round(cache.loadMs) },
        "Loaded source match cache");
      return cache;
    } catch (err) {
      // A missing table (pre-migration) or a read failure must never stop a scrape.
      log.warn({ err, store: storeId }, "Match cache unavailable — matching every listing");
      return null;
    }
  }

  /** Reuse a mapping when the source key and every matching input still agree. */
  lookup(card: ScrapedCard, exactPrinting: boolean): CachedMatch | null {
    const started = performance.now();
    try {
      const key = sourceKeyFor(card);
      const entry = this.entries.get(key);
      if (!entry) { this.misses++; return null; }
      if (entry.fingerprint !== identityFingerprint(card, exactPrinting)) { this.misses++; return null; }
      this.hits++;
      return { printingId: entry.printingId, matchType: entry.matchType, confidence: entry.confidence, reason: entry.reason };
    } finally {
      this.lookupMs += performance.now() - started;
    }
  }

  /**
   * Remember a result, or queue removal of a mapping that no longer applies.
   * `reason` is the diagnosed cause for an unmatched result.
   */
  record(card: ScrapedCard, exactPrinting: boolean, result: MatchResult, reason?: string | null): void {
    const key = sourceKeyFor(card);
    const fingerprint = identityFingerprint(card, exactPrinting);
    const reusable = result.printingId !== null && REUSABLE_MATCH_TYPES.has(result.matchType);
    const negative = result.printingId === null && reason !== undefined && reason !== null
      && CACHEABLE_NEGATIVE_REASONS.has(reason);

    if (!reusable && !negative) {
      // The previous mapping is no longer valid (identity changed, or the matcher
      // now returns something weaker). Leaving it would revive a stale answer on a
      // fingerprint that happens to match again later.
      if (this.entries.delete(key) || this.pending.delete(key)) this.removed.add(key);
      return;
    }

    const next: Entry = reusable
      ? { printingId: result.printingId, matchType: result.matchType, confidence: result.confidence, reason: null, fingerprint, negative: false }
      : { printingId: null, matchType: "unmatched", confidence: 0, reason: reason ?? null, fingerprint, negative: true };

    const prior = this.entries.get(key);
    if (prior && prior.fingerprint === next.fingerprint && prior.printingId === next.printingId
      && prior.matchType === next.matchType && prior.reason === next.reason && prior.negative === next.negative) {
      return; // Nothing changed: no write.
    }
    this.entries.set(key, next);
    this.pending.set(key, next);
  }

  get stats(): {
    hits: number; misses: number; writes: number; hitsPercent: number;
    loadMs: number; persistMs: number; lookupMs: number;
  } {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      writes: this.pending.size + this.removed.size,
      hitsPercent: total === 0 ? 0 : Math.round((this.hits / total) * 1000) / 10,
      loadMs: Math.round(this.loadMs),
      persistMs: Math.round(this.persistMs),
      lookupMs: Math.round(this.lookupMs * 10) / 10,
    };
  }

  /**
   * Flush changed entries. Called after the store's publication transaction has
   * committed, so a cache write can only ever describe committed observations.
   */
  async persist(): Promise<void> {
    const removedKeys = [...this.removed];
    const changed = [...this.pending.entries()];
    if (removedKeys.length === 0 && changed.length === 0) return;
    const started = performance.now();
    try {
      for (let at = 0; at < removedKeys.length; at += 500) {
        const batch = removedKeys.slice(at, at + 500);
        await db.execute(sql`
          DELETE FROM source_match_cache
          WHERE store_id = ${this.storeId}
            AND source_key IN (${sql.join(batch.map((key) => sql`${key}`), sql`, `)})
        `);
      }
      for (let at = 0; at < changed.length; at += 500) {
        const batch = changed.slice(at, at + 500);
        await db.execute(sql`
          INSERT INTO source_match_cache(store_id, source_key, identity_fingerprint, printing_id,
            match_type, confidence, unmatched_reason, matcher_revision, parser_revision,
            last_verified_at, expires_at)
          VALUES ${sql.join(batch.map(([key, entry]) => sql`(${this.storeId}, ${key}, ${entry.fingerprint},
            ${entry.printingId}, ${entry.matchType}, ${entry.confidence}, ${entry.reason},
            ${MATCHER_REVISION}, ${this.parserRevision}, now(),
            ${entry.negative ? sql`now() + (${MATCH_CACHE_NEGATIVE_TTL_HOURS})::int * INTERVAL '1 hour'` : sql`NULL`})`), sql`, `)}
          ON CONFLICT(store_id, source_key) DO UPDATE SET
            identity_fingerprint = excluded.identity_fingerprint,
            printing_id = excluded.printing_id,
            match_type = excluded.match_type,
            confidence = excluded.confidence,
            unmatched_reason = excluded.unmatched_reason,
            matcher_revision = excluded.matcher_revision,
            parser_revision = excluded.parser_revision,
            last_verified_at = excluded.last_verified_at,
            expires_at = excluded.expires_at
          WHERE source_match_cache.identity_fingerprint IS DISTINCT FROM excluded.identity_fingerprint
             OR source_match_cache.printing_id IS DISTINCT FROM excluded.printing_id
             OR source_match_cache.match_type IS DISTINCT FROM excluded.match_type
             OR source_match_cache.unmatched_reason IS DISTINCT FROM excluded.unmatched_reason
             OR source_match_cache.matcher_revision IS DISTINCT FROM excluded.matcher_revision
             -- Without this a parser bump would be defeated by identical cached values
             -- and the source would re-match on every run forever.
             OR source_match_cache.parser_revision IS DISTINCT FROM excluded.parser_revision
             OR source_match_cache.expires_at IS DISTINCT FROM excluded.expires_at
        `);
      }
      this.persistMs = performance.now() - started;
      log.info({ store: this.storeId, written: changed.length, removed: removedKeys.length,
        hits: this.hits, misses: this.misses, persist_ms: Math.round(this.persistMs) },
        "Persisted source match cache");
    } catch (err) {
      // Cache writes are an optimisation. Losing them costs the next run CPU, not data.
      log.warn({ err, store: this.storeId }, "Could not persist source match cache");
    } finally {
      this.persistMs = performance.now() - started;
      this.pending.clear();
      this.removed.clear();
    }
  }
}

/** Expire old mappings. Bounded by an index, safe to run nightly. */
export async function pruneMatchCache(retentionDays: number): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM source_match_cache
    WHERE last_verified_at < now() - (${retentionDays})::int * INTERVAL '1 day'
       OR (expires_at IS NOT NULL AND expires_at < now() - INTERVAL '1 day')
  `);
  return result.count ?? 0;
}
