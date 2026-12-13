import { getAvailableInventory, getStores } from "@/lib/db";
import { logger, plural } from "@/lib/utils";

export async function LandingInventory() {
  let description = <>Scry before you buy — <b>Actual prices</b> from Australian stores, updated daily</>;
  try {
    const [{ offerCount, recordedInStockCount }, stores] = await Promise.all([getAvailableInventory(), getStores()]);
    const retailerCount = stores.filter((store) => store.id !== "ebay_au").length;
    if (offerCount > 0) {
      const count = recordedInStockCount >= 1_000_000
        ? `${(recordedInStockCount / 1_000_000).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} million`
        : recordedInStockCount.toLocaleString("en-AU");
      description = <>
        Compare MTG prices of {count} current listings across {plural(retailerCount, "retailer")}.
      </>;
    }
  } catch (err) {
    logger.warn({ err }, "Landing inventory unavailable — showing the standard introduction");
  }
  return (
    <p className="text-sm sm:text-base text-cream-dim mb-6 sm:mb-10 max-w-md text-balance">
      {description}
    </p>
  );
}
