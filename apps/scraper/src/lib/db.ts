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

// Reserve one session so manual runs and the scheduler share one lock.
// PostgreSQL releases it when the owning process disconnects.
export async function withStoreScrapeLock(work: () => Promise<void>): Promise<boolean> {
  const session = await client.reserve();
  let acquired = false;
  try {
    const [row] = await session<{ acquired: boolean }[]>`SELECT pg_try_advisory_lock(1935897197, 1) AS acquired`;
    acquired = row.acquired;
    if (!acquired) return false;
    await work();
    return true;
  } finally {
    try {
      if (acquired) await session`SELECT pg_advisory_unlock(1935897197, 1)`;
    } finally {
      session.release();
    }
  }
}
