/**
 * Durable per-source refresh schedule.
 *
 * Before this, every invocation scraped every source. Two consequences:
 *
 *  - A Game Locker crawl still running at 5 AM made the whole next run a no-op,
 *    so eighty fast retailers went a second day without a refresh because one
 *    slow one had not finished.
 *  - Every source's cadence was coupled to the cron, even though a Shopify store
 *    costs a few hundred requests and a bespoke HTML crawl costs thousands.
 *
 * A schedule row is advisory: it decides what a scheduled run *considers*, never
 * what is correct. A manual `run-store <id>` always runs its source, and a source
 * whose schedule row is missing is due immediately (first run after deploy).
 */

import { sql } from "drizzle-orm";
import {
  FAST_SOURCE_INTERVAL_MINUTES,
  SCHEDULE_DEFAULT_INTERVAL_MINUTES,
  SCHEDULE_DUE_TOLERANCE_MINUTES,
  SCHEDULE_ENABLED,
  SOURCE_RETRY_BASE_MINUTES,
  SOURCE_RETRY_MAX_MINUTES,
  SOURCE_STALE_GRACE_MINUTES,
  SOURCE_INTERVAL_MINUTES,
} from "./config.js";
import { db } from "./db.js";
import { STORE_REGISTRY } from "../stores/stores.config.js";

const FAST_SOURCE_IDS = new Set(
  STORE_REGISTRY
    .filter((store) => store.scraperEnabled && !store.singlesScrapingDisabled && store.shopify)
    .map((store) => store.id),
);

/** Cadence for a source: explicit override, fast-store setting, else the global default. */
export function intervalMinutesFor(storeId: string): number {
  const explicit = SOURCE_INTERVAL_MINUTES[storeId];
  if (explicit !== undefined) return explicit;
  if (FAST_SOURCE_IDS.has(storeId)) return FAST_SOURCE_INTERVAL_MINUTES;
  return SCHEDULE_DEFAULT_INTERVAL_MINUTES;
}

/** A run is retried sooner unless it succeeded or was an explicit manual run. */
export function sourceStatusIsFailure(status: string): boolean {
  return status !== "ok" && status !== "manual";
}

/** 60m, 120m, 240m... capped by both the max retry delay and the source cadence. */
export function retryDelayMinutes(consecutiveFailures: number, intervalMinutes: number): number {
  const exponent = Math.min(Math.max(0, Math.floor(consecutiveFailures) - 1), 10);
  const delay = SOURCE_RETRY_BASE_MINUTES * 2 ** exponent;
  return Math.max(1, Math.min(delay, SOURCE_RETRY_MAX_MINUTES, intervalMinutes));
}

/** A cooldown is a hard gate, even for forced/manual runs. */
export async function sourceInCooldown(storeId: string): Promise<boolean> {
  if (storeId !== "heretics_haven") return false;
  const rows = await db.execute<{ active: boolean }>(sql`
    SELECT cooldown_until > now() AS active FROM source_schedule WHERE store_id = ${storeId}
  `);
  return rows[0]?.active === true;
}

export function cooldownDelayMs(consecutive: number, retryAfterMs?: number): number {
  const configured = Number(process.env.HERETICS_COOLDOWN_MINUTES ?? 45);
  const minutes = Number.isFinite(configured) && configured > 0 ? configured : 45;
  const backoff = minutes * 60_000 * 2 ** Math.min(Math.max(consecutive - 1, 0), 5);
  return Math.max(backoff, retryAfterMs && Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
}

export async function recordRateLimit(storeId: string, retryAfterMs?: number): Promise<void> {
  if (storeId !== "heretics_haven") return;
  await ensureSchedules([storeId]);
  const rows = await db.execute<{ consecutive_rate_limits: number }>(sql`
    SELECT consecutive_rate_limits FROM source_schedule WHERE store_id = ${storeId}
  `);
  const count = (rows[0]?.consecutive_rate_limits ?? 0) + 1;
  const delay = cooldownDelayMs(count, retryAfterMs);
  await db.execute(sql`UPDATE source_schedule SET consecutive_rate_limits = ${count},
    cooldown_until = now() + ${delay} * INTERVAL '1 millisecond', last_status = 'rate_limited', updated_at = now()
    WHERE store_id = ${storeId}`);
}

export async function clearSourceCooldown(storeId: string): Promise<void> {
  if (storeId !== "heretics_haven") return;
  await db.execute(sql`UPDATE source_schedule SET consecutive_rate_limits = 0, cooldown_until = NULL,
    updated_at = now() WHERE store_id = ${storeId}`);
}

/** Ensure a row exists for every currently enabled source. */
export async function ensureSchedules(storeIds: readonly string[]): Promise<void> {
  if (storeIds.length === 0) return;
  await db.execute(sql`
    INSERT INTO source_schedule(store_id, interval_minutes, next_due_at)
    VALUES ${sql.join(storeIds.map((id) => sql`(${id}, ${intervalMinutesFor(id)}, now())`), sql`, `)}
    ON CONFLICT(store_id) DO UPDATE SET interval_minutes = excluded.interval_minutes
  `);
}

/** Filter a set of sources down to those due now, in one query. */
export async function dueSources(storeIds: readonly string[]): Promise<Set<string>> {
  if (!SCHEDULE_ENABLED) return new Set(storeIds);
  if (storeIds.length === 0) return new Set();
  const rows = await db.execute<{ store_id: string }>(sql`
    SELECT s.store_id FROM source_schedule s
    WHERE s.store_id IN (${sql.join(storeIds.map((id) => sql`${id}`), sql`, `)})
      AND s.next_due_at <= now() + (${SCHEDULE_DUE_TOLERANCE_MINUTES})::int * INTERVAL '1 minute'
  `);
  return new Set(rows.map((row) => row.store_id));
}

/**
 * Mark a run started. Pushing `next_due_at` forward at the start (not the end)
 * means a crash cannot cause a hot retry loop, and an overrunning crawl cannot
 * be started again by a second scheduler before it finishes. The per-source
 * advisory lock is the second line of defence.
 */
export async function recordSourceStart(storeId: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO source_schedule(store_id, interval_minutes, next_due_at, last_started_at, updated_at)
    VALUES (${storeId}, ${intervalMinutesFor(storeId)},
      now() + (${intervalMinutesFor(storeId)})::int * INTERVAL '1 minute', now(), now())
    ON CONFLICT(store_id) DO UPDATE SET
      interval_minutes = excluded.interval_minutes,
      next_due_at = excluded.next_due_at,
      last_started_at = now(),
      updated_at = now()
  `);
}

/**
 * Mark a run completed.
 *
 * Successful runs are anchored to the run's start, not its completion, so a
 * daily source that takes longer than the cron's due tolerance does not skip
 * the next firing and leave a 48-hour gap. Failed or partial runs get a short
 * exponential retry instead of waiting a full day for stale prices.
 */
export async function recordSourceRun(storeId: string, status: string): Promise<void> {
  const interval = intervalMinutesFor(storeId);
  const failure = sourceStatusIsFailure(status);
  const firstRetry = retryDelayMinutes(1, interval);
  await db.execute(sql`
    INSERT INTO source_schedule(store_id, interval_minutes, next_due_at, last_completed_at,
      last_status, consecutive_failures, updated_at)
    VALUES (${storeId}, ${interval}, now() + ${failure ? firstRetry : interval}::int * INTERVAL '1 minute',
      now(), ${status}, ${failure ? 1 : 0}, now())
    ON CONFLICT(store_id) DO UPDATE SET
      interval_minutes = excluded.interval_minutes,
      next_due_at = CASE WHEN ${failure} THEN
        now() + LEAST(
          ${SOURCE_RETRY_BASE_MINUTES}::int * power(2, LEAST(source_schedule.consecutive_failures, 10)),
          ${SOURCE_RETRY_MAX_MINUTES}::int,
          excluded.interval_minutes
        )::int * INTERVAL '1 minute'
      ELSE
        COALESCE(source_schedule.last_started_at, now())
          + excluded.interval_minutes * INTERVAL '1 minute'
      END,
      consecutive_failures = CASE WHEN ${failure}
        THEN source_schedule.consecutive_failures + 1 ELSE 0 END,
      last_completed_at = now(),
      last_status = excluded.last_status,
      updated_at = now()
  `);
}

export type StaleSourceStatus = {
  storeId: string;
  intervalMinutes: number;
  lastStatus: string | null;
  consecutiveFailures: number;
  lastCompletedAt: string | null;
  nextDueAt: string;
  overdueMinutes: number;
};

/**
 * Sources that failed, are overdue, or have not completed inside their cadence
 * plus the stale grace period. Used by the scheduler warning and diagnostics.
 */
export async function listStaleSources(): Promise<StaleSourceStatus[]> {
  const rows = await db.execute<{
    store_id: string;
    interval_minutes: number;
    last_status: string | null;
    consecutive_failures: number;
    last_completed_at: string | null;
    next_due_at: string;
    overdue_minutes: number;
  }>(sql`
    SELECT store_id, interval_minutes, last_status, consecutive_failures,
      last_completed_at::text AS last_completed_at, next_due_at::text AS next_due_at,
      GREATEST(0, extract(epoch FROM (now() - next_due_at)) / 60)::int AS overdue_minutes
    FROM source_schedule
    WHERE consecutive_failures > 0
      OR next_due_at < now() - ${SOURCE_STALE_GRACE_MINUTES}::int * INTERVAL '1 minute'
      OR (last_completed_at IS NOT NULL
        AND last_completed_at < now() - (interval_minutes + ${SOURCE_STALE_GRACE_MINUTES}::int) * INTERVAL '1 minute')
      OR (last_completed_at IS NULL AND last_started_at IS NOT NULL
        AND last_started_at < now() - INTERVAL '1 hour')
    ORDER BY overdue_minutes DESC, store_id
  `);
  return rows.map((row) => ({
    storeId: row.store_id,
    intervalMinutes: row.interval_minutes,
    lastStatus: row.last_status,
    consecutiveFailures: row.consecutive_failures,
    lastCompletedAt: row.last_completed_at,
    nextDueAt: row.next_due_at,
    overdueMinutes: row.overdue_minutes,
  }));
}
