/** Print failed/overdue source schedules as JSON for diagnostics and monitoring. */
import { listStaleSources } from "../lib/scheduling.js";
import { logger } from "../lib/logger.js";

async function main() {
  const stale = await listStaleSources();
  const payload = { checked_at: new Date().toISOString(), stale };
  console.log(JSON.stringify(payload, null, 2));
  if (stale.length > 0) {
    logger.warn({ count: stale.length, stale }, "Failed or stale scrape sources");
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(JSON.stringify({ error: String(err) }));
    process.exit(1);
  });
