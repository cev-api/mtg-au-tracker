export type ListingStock = "in" | "out" | "all";

/**
 * A selected printing is compared across every offer for that exact printing,
 * including stores that are out of stock, so both its plain URL and its legacy
 * `stock=all` URL show the same sellers. The card-wide view keeps the site's
 * default in-stock filter (and its remembered preferences).
 */
export function initialListingStock(hasPrinting: boolean): ListingStock | null {
  return hasPrinting ? "all" : null;
}

/**
 * Prefer fresh observations; if there are none, fall back to the last-known rows
 * instead of rendering nothing. `stale` says the fallback happened (and only when
 * there was something stale to show).
 */
export function preferFresh<T extends { fresh: boolean }>(rows: T[]): { rows: T[]; stale: boolean } {
  const fresh = rows.filter((row) => row.fresh);
  if (fresh.length > 0) return { rows: fresh, stale: false };
  return { rows, stale: rows.length > 0 };
}

/**
 * Keep available offers above unavailable ones while preserving the caller's
 * chosen price order inside each group. Only used when every stock state is shown.
 *
 * Three ranks, not two: an offer the source has not re-confirmed inside the
 * freshness window (`stale`) is not current stock, but it is also not a delisting,
 * so it sits between the two rather than claiming either.
 */
export function compareListings<T extends { inStock: boolean; stale?: boolean }>(
  a: T,
  b: T,
  compare: (a: T, b: T) => number,
): number {
  const rank = (row: T) => row.inStock ? (row.stale ? 1 : 0) : 2;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  return compare(a, b);
}
