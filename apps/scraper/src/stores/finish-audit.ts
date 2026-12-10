import type { ScrapedCard } from "@mtg-au/shared";
export type PublishedFinish = { url: string | null; price: string; inStock: boolean; condition: string | null; finish: string };
/** Compare only unchanged, unambiguous source quotes. Equal-priced mixed finishes are inconclusive. */
export function findPublishedFinishConflicts(offers: ScrapedCard[], published: PublishedFinish[]) {
  const base = (url: string) => url.split("?")[0];
  return published.flatMap((row) => {
    if (!row.url) return [];
    const matching = offers.filter((o) => !o.unmatchedReason && base(o.sourceUrl) === base(row.url!)
      && Number(o.price) === Number(row.price) && o.inStock === row.inStock && o.condition === row.condition);
    const finishes = [...new Set(matching.map((o) => o.finish ?? (o.isFoil ? "foil" : "nonfoil")))];
    return finishes.length === 1 && finishes[0] !== row.finish
      ? [{ url: row.url, price: row.price, publishedFinish: row.finish, sourceFinish: finishes[0] }] : [];
  });
}
