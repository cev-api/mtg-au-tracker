import { fileURLToPath } from "node:url";
import { refreshMechanics } from "../scryfall/refresh-mechanics.js";
import { refreshMarket } from "./refresh-market.js";
import { logger } from "../lib/logger.js";
import { db } from "../lib/db.js";
import { sql } from "drizzle-orm";

/** Local derived-data initialization only: no HTTP, retailer crawl or raw-history backfill. */
export async function initializeDiscovery(): Promise<void> {
  // Each pass can recover independently, so an indexing error never hides existing quotes.
  const failures: unknown[] = [];
  for (const [name, refresh] of [
    ["mechanics", refreshMechanics],
    ["market", refreshMarket],
  ] as const) {
    try {
      if (name === "market") {
        const [state] = await db.execute<{ ready: boolean }>(sql`
          SELECT EXISTS(SELECT 1 FROM market_reports WHERE kind='initialization' AND key='market'
            AND updated_at >= now()-INTERVAL '15 minutes') AS ready
        `);
        // Deployment prepares this before the swap; restarting must not repeat a full current-catalogue pass.
        if (state.ready) continue;
      }
      await refresh();
    } catch (err) {
      logger.error({ err, phase: name }, "Discovery initialization failed");
      failures.push(err);
    }
  }
  if (failures.length)
    throw new AggregateError(failures, "Discovery initialization incomplete");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  initializeDiscovery()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}
