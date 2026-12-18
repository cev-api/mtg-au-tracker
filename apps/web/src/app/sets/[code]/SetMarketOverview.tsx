import { coveragePercent, summarizeSetMarket } from "@/lib/set-catalogue-view";
import { fmtAUD, fmtCents, plural } from "@/lib/utils";

type MarketStat = { label: string; value: string; detail: string; href?: string };

export function SetMarketOverview({ market, total, stale = false }: { market: ReturnType<typeof summarizeSetMarket>; total: number; stale?: boolean }) {
  const { available, lowestCombinedCents, mostExpensive, fewestSellers, fewestSellersTies } = market;
  const stats: MarketStat[] = [
    {
      label: "Market availability",
      value: total ? coveragePercent(available, total).label : "—",
      detail: `${available.toLocaleString()} / ${total.toLocaleString()} cards available for sale`,
    },
    {
      label: "Lowest combined cost",
      value: available ? fmtCents(lowestCombinedCents) : "—",
      detail: "Cheapest offers for available cards, excluding postage",
    },
    {
      label: "Most expensive card",
      value: mostExpensive ? fmtAUD(mostExpensive.price) : "—",
      detail: mostExpensive ? `${mostExpensive.name} · lowest offer` : "No in-stock offers",
      href: mostExpensive?.href,
    },
    {
      label: "Fewest sellers",
      value: fewestSellers?.name ?? "—",
      detail: fewestSellers
        ? `${plural(fewestSellers.sellerCount, "retailer")}${fewestSellersTies > 1 ? ` · ${fewestSellersTies} cards tied` : ""}`
        : "No in-stock offers",
      href: fewestSellers?.href,
    },
  ];
  const card = "block h-full rounded-lg border border-subtle bg-surface p-3 sm:p-4";
  return (
    <section aria-labelledby="market-heading" className="space-y-3">
      <h2 id="market-heading" className="text-lg font-semibold text-cream">Market overview</h2>
      {stale && <p role="status" className="rounded-lg border border-amber-700/40 bg-amber-900/20 px-3 py-2 text-sm text-amber-200">Some market prices are last known rather than freshly confirmed.</p>}
      <ul className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        {stats.map(({ label, value, detail, href }) => {
          const body = (
            <>
              <span className="block text-xs font-medium text-cream-dim">{label}</span>
              <span className="mt-1 block break-words text-lg font-semibold leading-tight text-cream tabular-nums">{value}</span>
              <span className="block text-xs text-cream-dim">{detail}</span>
              {href && <span className="mt-1 block text-xs font-medium text-accent-light">View card →</span>}
            </>
          );
          return (
            <li key={label}>
              {href ? (
                <a href={href} className={`${card} transition-colors hover:border-accent-border hover:bg-muted/40`}>{body}</a>
              ) : <div className={card}>{body}</div>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
