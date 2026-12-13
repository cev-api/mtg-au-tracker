import { syncAustralianHighlander } from "./sync.js";

syncAustralianHighlander().then(() => process.exit(0)).catch((error) => {
  console.error("Australian Highlander sync failed; previous data was retained:", error);
  process.exit(1);
});
