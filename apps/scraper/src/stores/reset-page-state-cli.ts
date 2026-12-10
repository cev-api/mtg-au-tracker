/**
 * Forget a source's page schedule, forcing the next run to re-verify every page.
 *
 * The incremental scheduler is correct by construction, but operators still need a
 * way to say "verify the whole catalogue now" after a parsing fix or a suspected
 * bad import. Clearing the state makes every target due; `GL_MAX_PAGES_PER_RUN`
 * still bounds a single run, so the next few runs warm the schedule rather than
 * hammering the origin in one night.
 *
 *   tsx src/stores/reset-page-state-cli.ts [store_id]   (default game_locker)
 */

import { clearPageState } from "../lib/page-state.js";
import { logger } from "../lib/logger.js";

const log = logger.child({ component: "reset-page-state" });

async function main() {
  const storeId = process.argv[2] ?? "game_locker";
  await clearPageState(storeId);
  log.info({ store: storeId }, "Page schedule cleared — every target is due on the next run");
  process.exit(0);
}

main().catch((err) => {
  log.error({ err }, "Could not clear page state");
  process.exit(1);
});
