/**
 * Database connection.
 * Reads DATABASE_URL from the environment and creates a Drizzle client.
 */

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";
import { DATABASE_URL } from "./config.js";

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is not set");
}

// Create the raw postgres connection
const client = postgres(DATABASE_URL);

// Wrap it with Drizzle — this is what we import everywhere else
export const db = drizzle(client, { schema });
export { schema };

// Reserve a session per lock so manual runs and the scheduler share one lock.
// PostgreSQL releases it when the owning process disconnects.
async function withAdvisoryLock(key: number, work: () => Promise<void>): Promise<boolean> {
  const session = await client.reserve();
  let acquired = false;
  try {
    const [row] = await session<{ acquired: boolean }[]>`SELECT pg_try_advisory_lock(${key}, 1) AS acquired`;
    acquired = row.acquired;
    if (!acquired) return false;
    await work();
    return true;
  } finally {
    try {
      if (acquired) await session`SELECT pg_advisory_unlock(${key}, 1)`;
    } finally {
      session.release();
    }
  }
}

/**
 * One lock across all sources. Still used where a caller genuinely needs the
 * whole box quiet (an apply-mode data repair). Ordinary scraping now uses the
 * per-source lock below, so a long Game Locker crawl cannot block the fast lane.
 */
export async function withStoreScrapeLock(work: () => Promise<void>): Promise<boolean> {
  return withAdvisoryLock(1935897197, work);
}

/**
 * Lock for one source's scrape. Keyed by store id, so two invocations may run
 * different sources concurrently but can never write the same source's rows at
 * once. The publication transaction already takes a per-source xact lock; this
 * one covers the network crawl that precedes it, which that lock cannot.
 */
export async function withSourceScrapeLock(storeId: string, work: () => Promise<void>): Promise<boolean> {
  const session = await client.reserve();
  let acquired = false;
  try {
    const [row] = await session<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_lock(1935897198, hashtext(${storeId})) AS acquired`;
    acquired = row.acquired;
    if (!acquired) return false;
    await work();
    return true;
  } finally {
    try {
      if (acquired) await session`SELECT pg_advisory_unlock(1935897198, hashtext(${storeId}))`;
    } finally {
      session.release();
    }
  }
}
