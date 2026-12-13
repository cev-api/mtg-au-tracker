import { sql } from "./client";
import { LISTING_FRESHNESS_HOURS, SEALED_FRESHNESS_HOURS } from "../config";

/**
 * The predicate every current-stock read must apply to `card_listings`.
 *
 * `card_listings` keeps the last observation of every offer, so a source that
 * stops publishing (disabled, failing, or removed) would otherwise keep quoting
 * a price forever. Past this window the row is history, not stock.
 *
 * The window is configured on the server only. Client components must not
 * recompute it from their own environment or clock: `fresh` is returned by the
 * query so the browser and the server agree on what is current.
 */
export function freshListing(alias: string) {
  return sql`${sql(assertAlias(alias))}.scraped_at >= now() - (${LISTING_FRESHNESS_HOURS} * interval '1 hour')`;
}

/** The same rule for sealed listings, whose sources are refreshed less often. */
export function freshSealedListing(alias: string) {
  return sql`${sql(assertAlias(alias))}.observed_at >= now() - (${SEALED_FRESHNESS_HOURS} * interval '1 hour')`;
}

function assertAlias(alias: string): string {
  if (!/^[a-z][a-z0-9_]*$/i.test(alias)) throw new Error("Invalid SQL alias");
  return alias;
}

