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
  SCHEDULE_DEFAULT_INTERVAL_MINUTES,
  SCHEDULE_DUE_TOLERANCE_MINUTES,
  SCHEDULE_ENABLED,
  SOURCE_INTERVAL_MINUTES,
} from "./config.js";
import { db } from "./db.js";

/** Cadence for a source: explicit override, else the global default. */
export function intervalMinutesFor(storeId: string): number {
  return SOURCE_INTERVAL_MINUTES[storeId] ?? SCHEDULE_DEFAULT_INTERVAL_MINUTES;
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

/** Mark a run completed, extending the next due time from the completion. */
export async function recordSourceRun(storeId: string, status: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO source_schedule(store_id, interval_minutes, next_due_at, last_completed_at, last_status, updated_at)
    VALUES (${storeId}, ${intervalMinutesFor(storeId)},
      now() + (${intervalMinutesFor(storeId)})::int * INTERVAL '1 minute', now(), ${status}, now())
    ON CONFLICT(store_id) DO UPDATE SET
      interval_minutes = excluded.interval_minutes,
      next_due_at = excluded.next_due_at,
      last_completed_at = now(),
      last_status = excluded.last_status,
      updated_at = now()
  `);
}
