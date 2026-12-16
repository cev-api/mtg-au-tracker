import { getAvailableCardCount } from "@/lib/db";
import { formatCountdown, nextStoreScrapeAt } from "@/lib/scrape-schedule";
import { logger } from "@/lib/utils";
import { NextUpdateCountdown } from "./NextUpdateCountdown";

/**
 * The stats line under the landing search box: how much stock is being tracked and when it
 * next changes. Replaces the old notices strip, which mixed a hand-maintained promo line
 * and the latest changelog entry into the one place a first-time visitor looks.
 *
 * Hides this line when the database is unreachable. Unique cards read the stored
 * completed-scan snapshot, so the count does not fluctuate during a scrape.
 */
export async function LandingStats() {
  let cardCount = 0;
  try {
    // Distinct oracle-level cards with at least one in-stock sell offer — not
    // listings (~1.5M) and not printings (~141k). The label has to say "unique"
    // or a visitor reads the lowest number as the size of the whole catalogue.
    cardCount = await getAvailableCardCount();
  } catch (err) {
    logger.warn({ err }, "Landing stats unavailable — hiding the stats line");
    return null;
  }

  const target = nextStoreScrapeAt();
  const initial = formatCountdown(target.getTime() - Date.now());

  return (
    <p className="mt-4 text-center text-xs text-cream-dim">
      Last market scan found{" "}
      <span className="text-cream">{cardCount.toLocaleString("en-AU")}</span> unique cards
      {" · "}next scan in{" "}
      <span className="text-cream">
        <NextUpdateCountdown target={target.getTime()} initial={initial} />
      </span>
    </p>
  );
}
