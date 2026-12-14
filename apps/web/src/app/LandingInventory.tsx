import { getAvailableInventory } from "@/lib/db";
import { logger, plural } from "@/lib/utils";

export async function LandingInventory() {
  let description = <>Scry before you buy — <b>Actual prices</b> from Australian stores, updated daily</>;
  try {
    const inventory = await getAvailableInventory();
    if (inventory.currentOfferCount > 0) {
      const total = inventory.currentOfferCount;
      const count = total >= 1_000_000
        ? `${(total / 1_000_000).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} million`
        : total.toLocaleString("en-AU");
      description = <>
        Compare MTG prices of {count} current listings across {plural(inventory.currentRetailerCount, "retailer")}.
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
