/** Revalidate an explicitly selected set of sources, then publish derived data once. */
import { withStoreScrapeLock } from "../lib/db.js";
import { STORE_CONCURRENCY } from "../lib/config.js";
import { mapWithConcurrency } from "../lib/utils.js";
import { CardMatcher } from "../matching/card-matcher.js";
import { SCRAPERS, runStore } from "./run-all.js";
import { seedStores } from "../seed.js";
import { refreshCardPrices } from "../market/refresh-card-aggregates.js";
import { publishCardListings } from "../market/card-listings.js";
import { refreshMarket } from "../market/refresh-market.js";
import { refreshInventorySnapshot } from "../market/inventory-snapshot.js";
import { requestWebRevalidation } from "../lib/web-revalidate.js";

async function main() {
  const ids = [...new Set(process.argv.slice(2))];
  if (!ids.length || ids.some((id) => !SCRAPERS[id])) throw new Error("Supply enabled store IDs explicitly");
  let failed = false;
  const acquired = await withStoreScrapeLock(async () => {
    await seedStores();
    const matcher = new CardMatcher(); await matcher.build();
    const results = await mapWithConcurrency(ids, STORE_CONCURRENCY, async (id) => {
      const scraper = SCRAPERS[id]();
      try { return await runStore(id, scraper, matcher); }
      catch (error) { failed = true; console.error(JSON.stringify({store:id,error:String(error)})); return {storeId:id,error:String(error)}; }
      finally { await scraper.close(); }
    });
    const affected = [...new Set(results.flatMap((result) => ("affectedCardIds" in result ? result.affectedCardIds ?? [] : [])))];
    await refreshCardPrices(affected.length > 0 ? { cardIds: affected } : { storeIds: ids });
    await publishCardListings(affected, "finish-revalidation-batch");
    if (affected.length > 0) await requestWebRevalidation("finish-revalidation-batch");
    await refreshInventorySnapshot().catch((err) =>
      console.error(JSON.stringify({ error: "inventory-snapshot", detail: String(err) })));
    await refreshMarket();
    console.log(JSON.stringify({kind:"finish-revalidation-complete",results}));
  });
  if (!acquired) throw new Error("Another store scrape is running");
  if (failed) throw new Error("Some sources failed revalidation; their previous inventory was retained");
}
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
