/** Resolve an exact printing without substituting another card, art or finish. */
export function resolvePrinting<T extends { id: string }>(printings: T[], printingId: string | null): T | null {
  return printings.find((printing) => printing.id === printingId) ?? null;
}

/**
 * The scoped path is authoritative so server rendering and hydration select the same
 * printing, even if a stale query names another one. Legacy card URLs use the query.
 */
export function requestedPrinting(urlPrinting: string | null, pathPrinting: string | null): string | null {
  return pathPrinting ?? urlPrinting;
}
