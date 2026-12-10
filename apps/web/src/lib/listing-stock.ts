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
 * Keep available offers above unavailable ones while preserving the caller's
 * chosen price order inside each group. Only used when every stock state is shown.
 */
export function compareListings<T extends { inStock: boolean }>(
  a: T,
  b: T,
  compare: (a: T, b: T) => number,
): number {
  if (a.inStock !== b.inStock) return a.inStock ? -1 : 1;
  return compare(a, b);
}
