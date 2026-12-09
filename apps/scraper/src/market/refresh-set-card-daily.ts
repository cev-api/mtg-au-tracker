/**
 * Manual entry point for the set_card_daily backfill.
 *
 * Exists separately from compute-market-stats.ts's CLI entry point because that one
 * runs all four passes, including the two whole-table ones that are paused for good
 * reason. This runs only the incremental pass.
 *
 * Cold starts only process yesterday/today. An explicit --days=N requests a bounded,
 * date-at-a-time, idempotent legacy backfill. Existing rows are preserved. Scheduled
 * refreshes resume from the latest summary rather than scanning all history.
 */

import { refreshSetCardDaily } from "./compute-market-stats.js";
import { logger } from "../lib/logger.js";

const log = logger.child({ component: "refresh-set-card-daily" });

const arg = process.argv.find((value) => value.startsWith("--days="));
refreshSetCardDaily({ days: arg ? Number(arg.slice(7)) : undefined })
  .then(() => process.exit(0))
  .catch((err) => {
    log.error({ err }, "set_card_daily refresh failed");
    process.exit(1);
  });
