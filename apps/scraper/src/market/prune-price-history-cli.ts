import { prunePriceHistory } from "./prune-price-history.js";
import { PRICE_HISTORY_RETENTION_DAYS } from "../lib/config.js";
import { logger } from "../lib/logger.js";

const rawDays = process.argv[2];
const retentionDays = rawDays === undefined ? PRICE_HISTORY_RETENTION_DAYS : Number(rawDays);

prunePriceHistory({ retentionDays })
  .then((pruned) => {
    logger.info({ pruned, retention_days: retentionDays }, "Raw price history retention applied");
    process.exit(0);
  })
  .catch((err) => {
    logger.error({ err }, "Raw price history retention failed");
    process.exit(1);
  });
