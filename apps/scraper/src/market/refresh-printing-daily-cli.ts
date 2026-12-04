import { refreshPrintingDaily } from "./refresh-printing-daily.js";
import { logger } from "../lib/logger.js";

const rawDays = process.argv[2];
refreshPrintingDaily(rawDays === undefined ? {} : { days: Number(rawDays) })
  .then(() => process.exit(0))
  .catch((err) => { logger.error({ err }, "Printing history refresh failed"); process.exit(1); });
