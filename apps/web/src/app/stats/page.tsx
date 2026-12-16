import { CardThumb } from "@/app/CardThumb";
import {
  STATISTICS,
  getStatistics,
  getMarketReports,
  getMarketUpdated,
  type Statistic,
  type StatsFilters,
  type StatsRow,
} from "@/lib/db/stats";
import { cardHref, fmtAUD } from "@/lib/utils";
import { getSearchActivity } from "@/lib/db/stats-searches";

export const metadata = {
  title: "Market statistics | MTGMarket",
  description:
    "Explore Australian MTG asking prices, retailer availability, collector variants and affordable sets.",
};
const tabs = [
  ["overview", "Overview"],
  ["movements", "Price movements"],
  ["deals", "Best deals"],
  ["availability", "Availability"],
  ["collectors", "Collectors"],
  ["sets", "Sets"],
  ["retailers", "Retailers"],
  ["searches", "Search activity"],
];
const input = "w-full rounded border border-subtle bg-surface p-2 text-sm";
const money = (value: unknown) => (value == null ? "—" : fmtAUD(Number(value)));
function Sparkline({ points }: { points: StatsRow["points"] }) {
  if (points.length < 2) return null;
  const min = Math.min(...points.map((p) => p.price)),
    max = Math.max(...points.map((p) => p.price));
  const path = points
    .map(
      (p, i) =>
        `${i ? "L" : "M"}${((p.day + 90) / 90) * 100},${26 - ((p.price - min) / (max - min || 1)) * 24}`,
    )
    .join(" ");
  return (
    <svg
      viewBox="0 0 100 28"
      className="h-8 w-24 text-accent-light"
      role="img"
      aria-label="Recorded comparable daily minimum prices over up to 90 days"
    >
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}
function Results({ rows, metric }: { rows: StatsRow[]; metric: Statistic }) {
  if (!rows.length)
    return (
      <p className="rounded-lg border border-subtle bg-surface p-6 text-cream-dim">
        No qualifying observations for these filters yet. Try a shorter period or fewer filters. Retailer changes require a verified
        before-and-after price on a currently available offer. Market minimums
        need matching daily observations from the same tracked retailers.
      </p>
    );
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {rows.map((r) => (
        <article
          key={`${r.printing_id}:${r.retailer_key ?? "market"}`}
          className="rounded-lg border border-subtle bg-surface p-3 flex gap-3"
        >
          <a
            href={cardHref(r.slug, r.card_id, { printing: r.printing_id })}
            className="shrink-0"
          >
            <CardThumb
              uri={r.image_uri}
              foil={r.finish !== "nonfoil"}
              className="w-16"
            />
          </a>
          <div className="min-w-0 flex-1">
            <a
              className="font-semibold text-accent-light"
              href={cardHref(r.slug, r.card_id, { printing: r.printing_id })}
            >
              {r.name}
            </a>
            <p className="text-xs text-cream-dim">
              {r.set_name} #{r.collector_number} · {r.finish} ·{" "}
              {r.language.toUpperCase()} · {r.condition}
            </p>
            <p className="mt-1 text-price font-semibold">
              {r.current == null ? "Unavailable" : money(r.current)}{" "}
              <span className="text-xs font-normal text-cream-dim">
                {r.retailer_name ? "retailer asking price" : "minimum asking price"}
              </span>
            </p>
            <p className="text-xs text-cream-dim">
              {r.retailers} independent retailers
              {r.previous_retailers != null &&
                ` · previously ${r.previous_retailers}`}
            </p>
            {r.retailer_name && (
              <p className="mt-1 text-sm font-medium">{r.retailer_name}</p>
            )}
            {r.retailer_name && r.reference != null && (
              <p className={`mt-1 text-sm font-semibold ${Number(r.delta) < 0 ? "text-price" : "text-accent-light"}`}>
                <del className="text-cream-dim font-normal">{money(r.reference)}</del>
                {" → "}{money(r.current)} · {Number(r.percent) > 0 ? "+" : ""}{Number(r.percent).toFixed(1)}%
                {" · "}{money(Math.abs(Number(r.delta)))} {Number(r.delta) < 0 ? "less" : "more"}
              </p>
            )}
            {r.changed_at && (
              <p className="text-xs text-cream-dim">
                Last price change observed {new Date(r.changed_at).toLocaleString("en-AU", { timeZone: "Australia/Brisbane" })} AEST
              </p>
            )}
            {r.reference != null && !r.retailer_name && (
              <p className="text-xs">
                Reference {money(r.reference)} ·{" "}
                {r.current == null
                  ? "No current offer"
                  : `${Number(r.percent).toFixed(1)}% · ${money(r.delta)} change`}
              </p>
            )}
            {["low", "new_low"].includes(metric) && (
              <p className="text-xs">
                Prior recorded low {money(r.low)} · {r.samples} observed days in
                the preceding 90 days
              </p>
            )}
            {metric === "new_high" && (
              <p className="text-xs">
                Prior highest daily minimum {money(r.high)} · {r.samples}{" "}
                observed days
              </p>
            )}
            {metric === "volatile" && (
              <p className="text-xs">
                {(Number(r.volatility) * 100).toFixed(1)}% relative daily
                variability · {r.samples} observed days
              </p>
            )}
            {r.comparison != null && (
              <p className="text-xs">
                Comparable alternative {money(r.comparison)} ·{" "}
                {Number(r.value).toFixed(2)}×
              </p>
            )}
            {["discount", "savings", "spread"].includes(metric) && (
              <p className="text-xs">
                Current retailer median {money(r.median)}
                {metric === "discount" &&
                  ` · ${(Number(r.value) * 100).toFixed(1)}% below median`}
                {metric === "spread" && ` · ${money(r.value)} spread`}
              </p>
            )}
            {metric === "advertised" && (
              <p className="text-xs">
                Retailer-advertised reduction {money(r.value)}
              </p>
            )}
            {["restocked", "reappeared", "changing"].includes(metric) && (
              <p className="text-xs">
                {r.value} qualifying retailer/event/day observations
              </p>
            )}
            <p className="text-xs text-cream-dim">
              {r.current == null
                ? "No current delivered price"
                : r.shipping == null
                  ? "Postage unknown"
                  : `${money(r.delivered)} including known postage for one card`}
            </p>
            <Sparkline
              points={
                r.current == null
                  ? r.points
                  : [...r.points, { day: 0, price: Number(r.current) }]
              }
            />
          </div>
        </article>
      ))}
    </div>
  );
}
export default async function StatsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const get = (key: string) =>
    typeof query[key] === "string" ? (query[key] as string).slice(0, 100) : "";
  const n = (key: string, fallback: number) =>
    get(key) !== "" && Number.isFinite(Number(get(key)))
      ? Math.max(0, Number(get(key)))
      : fallback;
  const tab = tabs.find(([key]) => key === get("tab"))?.[0] ?? "overview";
  const selected = get("metric") as Statistic;
  const metric: Statistic =
    selected in STATISTICS && STATISTICS[selected].tab === tab
      ? selected
      : ((Object.entries(STATISTICS).find(
          ([, s]) => s.tab === tab,
        )?.[0] as Statistic) ?? "discount");
  const filters: StatsFilters = {
    metric,
    days: [1, 3, 7, 14, 30, 60, 90].includes(n("days", 7)) ? n("days", 7) : 7,
    min: n("min", 1),
    minChange: Math.max(0.01, n("change", 0.50)),
    max: get("max") ? n("max", 0) : null,
    retailers: Math.min(100, Math.floor(n("retailers", 1))),
    set: get("set").toLowerCase(),
    rarity: get("rarity"),
    color: get("color"),
    format: get("format"),
    finish: get("finish"),
    treatment: get("treatment"),
    condition: get("condition") || "NM",
    language: get("language") || "en",
  };
  const updated = await getMarketUpdated();
  const isCards = ["movements", "deals", "availability", "collectors"].includes(
    tab,
  );
  const rows = isCards ? await getStatistics(filters) : [];
  const overviewChanges = tab === "overview" ? await Promise.all([
    getStatistics({ ...filters, metric: "retailer_down" }),
    getStatistics({ ...filters, metric: "retailer_up" }),
  ]) : null;
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Market statistics</h1>
        <p className="mt-2 text-cream-dim">
          Find affordable cards, compare collector variants and follow asking
          prices across Australian retailers.
        </p>
        <p className="mt-2 text-xs text-cream-dim">
          {updated
            ? `Updated ${new Date(updated).toLocaleString("en-AU", { timeZone: "Australia/Brisbane" })} AEST`
            : "Waiting for the first healthy market refresh"}{" "}
          · AUD · Asking prices, not confirmed sales · Postage separate unless
          stated
        </p>
      </div>
      <nav aria-label="Statistics" className="flex flex-wrap gap-2">
        {tabs.map(([key, label]) => (
          <a
            key={key}
            href={`?tab=${key}`}
            aria-current={key === tab ? "page" : undefined}
            className={`rounded-lg border px-3 py-2 text-sm ${key === tab ? "border-accent-border bg-accent text-white" : "border-subtle bg-surface text-cream-dim"}`}
          >
            {label}
          </a>
        ))}
      </nav>
      {tab === "overview" && (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            {tabs.slice(1, 7).map(([key, label]) => (
              <a
                key={key}
                href={`?tab=${key}`}
                className="rounded-lg border border-subtle bg-surface p-5 hover:border-accent-border"
              >
                <h2 className="font-semibold text-accent-light">{label} →</h2>
                <p className="mt-2 text-sm text-cream-dim">
                  {
                    (
                      {
                        movements:
                          "Find recorded retailer price cuts and increases, with before-and-after asking prices.",
                        deals:
                          "Compare asking prices with independent retailer medians.",
                        availability:
                          "Explore retailer breadth, restocks and observable market changes.",
                        collectors:
                          "Find affordable foils, special treatments and original releases.",
                        sets: "Compare collection costs alongside availability and basket definitions.",
                        retailers:
                          "Compare catalogue breadth and normalized pricing.",
                      } as Record<string, string>
                    )[key]
                  }
                </p>
              </a>
            ))}
          </div>
          {overviewChanges && (
            <div className="space-y-6">
              {(["retailer_down", "retailer_up"] as const).map((ranking, index) => (
                <section key={ranking} className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-xl font-semibold">{index === 0 ? "Recent retailer price cuts" : "Recent retailer price increases"}</h2>
                    <a className="text-accent-light text-sm" href={`?tab=movements&metric=${ranking}&days=7`}>Explore changes →</a>
                  </div>
                  <p className="text-sm text-cream-dim">Recorded changes over the last 7 days on the same currently available English near-mint offer. At least 50¢; postage separate.</p>
                  <Results rows={overviewChanges[index].slice(0, 6)} metric={ranking} />
                </section>
              ))}
            </div>
          )}
          <h2 className="text-xl font-semibold">
            Below current retailer medians
          </h2>
          <p className="text-sm text-cream-dim">
            Identical English near-mint printings, at least three independent
            retailers, asking price from $1.
          </p>
          <Results
            rows={await getStatistics({ ...filters, metric: "discount" })}
            metric="discount"
          />
          <section className="rounded-lg border border-subtle p-4">
            <h2 className="font-semibold">Australian asking-price index</h2>
            <p className="text-sm text-cream-dim mt-2">
              A fixed sample of up to 500 English near-mint printings is frozen
              after 14 observed days, with at least 30 eligible printings and
              three retailers each. After seven more days, each segment is
              published only with complete coverage of its frozen printings and
              retailers. The equal-weight mean of price relatives starts at 100.
              Legalities are frozen at basket formation. This tracks a sample of
              asking prices, not the value of all Australian MTG cards.
            </p>
            <IndexHistory />
          </section>
        </>
      )}
      {isCards && (
        <>
          <form className="rounded-lg border border-subtle bg-muted p-4 grid gap-3 sm:grid-cols-3 lg:grid-cols-4">
            <input type="hidden" name="tab" value={tab} />
            <label className="sm:col-span-2">
              Ranking
              <select className={input} name="metric" defaultValue={metric}>
                {Object.entries(STATISTICS)
                  .filter(([, s]) => s.tab === tab)
                  .map(([key, s]) => (
                    <option key={key} value={key}>
                      {s.label}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Comparison period
              <select className={input} name="days" defaultValue={filters.days}>
                {[1, 3, 7, 14, 30, 60, 90].map((d) => (
                  <option key={d} value={d}>
                    {d} days
                  </option>
                ))}
              </select>
            </label>
            {metric.startsWith("retailer_") && (
              <label>
                Minimum change (AUD)
                <input className={input} name="change" type="number" min="0.01" step="0.01" defaultValue={filters.minChange} />
              </label>
            )}
            <label>
              Minimum price
              <input
                className={input}
                type="number"
                min="0"
                step="0.01"
                name="min"
                defaultValue={filters.min}
              />
            </label>
            <label>
              Maximum price
              <input
                className={input}
                type="number"
                min="0"
                step="0.01"
                name="max"
                defaultValue={filters.max ?? ""}
              />
            </label>
            <label>
              Minimum retailers
              <input
                className={input}
                type="number"
                min="0"
                max="100"
                name="retailers"
                defaultValue={filters.retailers}
              />
            </label>
            <label>
              Set code
              <input
                className={input}
                name="set"
                defaultValue={filters.set}
                placeholder="e.g. mh3"
              />
            </label>
            <label>
              Rarity
              <select
                className={input}
                name="rarity"
                defaultValue={filters.rarity}
              >
                <option value="">Any</option>
                {["common", "uncommon", "rare", "mythic"].map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <label>
              Finish
              <select
                className={input}
                name="finish"
                defaultValue={filters.finish}
              >
                <option value="">Any</option>
                {["nonfoil", "foil", "etched"].map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <label>
              Treatment
              <select
                className={input}
                name="treatment"
                defaultValue={filters.treatment}
              >
                <option value="">Any</option>
                {[
                  "normal",
                  "borderless",
                  "extendedart",
                  "showcase",
                  "retro",
                  "fullart",
                  "serialized",
                ].map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <label>
              Condition
              <select
                className={input}
                name="condition"
                defaultValue={filters.condition}
              >
                {["NM", "LP", "MP", "HP", "DMG"].map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <label>
              Language
              <input
                className={input}
                name="language"
                defaultValue={filters.language}
              />
            </label>
            <label>
              Colour
              <select
                className={input}
                name="color"
                defaultValue={filters.color}
              >
                <option value="">Any</option>
                {["W", "U", "B", "R", "G"].map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <label>
              Format
              <select
                className={input}
                name="format"
                defaultValue={filters.format}
              >
                <option value="">Any</option>
                {[
                  "commander",
                  "standard",
                  "modern",
                  "pioneer",
                  "pauper",
                  "legacy",
                  "vintage",
                ].map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <button className="rounded bg-accent p-2 text-white self-end">
              Apply filters
            </button>
          </form>
          <div>
            <h2 className="text-xl font-semibold">
              {STATISTICS[metric].label}
            </h2>
            <p className="mt-2 text-sm text-cream-dim">
              {STATISTICS[metric].explanation}
            </p>
          </div>
          <Results rows={rows} metric={metric} />
        </>
      )}
      {tab === "sets" && <SetRankings query={query} />}
      {tab === "retailers" && <RetailerRankings query={query} />}
      {tab === "searches" && <SearchRankings query={query} />}
      <details className="text-sm text-cream-dim rounded border border-subtle p-4">
        <summary className="cursor-pointer">How these statistics work</summary>
        <p className="mt-3">
          Current rankings use fresh in-stock quotes, including existing
          catalogues before their first instrumented scrape. Historical
          comparisons require healthy, complete published runs; unverified
          legacy quotes never become historical stock observations. Comparisons
          use exact printing, condition and price type; languages and finishes
          are part of printing identity. Verified direct and marketplace
          identities count once. Unknown conditions and quantities cannot
          support comparable rankings. Medians count each retailer once.
          Source-cohort changes suppress historical comparisons until matching
          dates exist. A recorded low covers at most 90 days of prospective
          observations, not an all-time valuation. Legacy charts remain
          available on card pages and have different semantics.
        </p>
      </details>
    </div>
  );
}

type Query = Record<string, string | string[] | undefined>;
async function SetRankings({ query }: { query: Query }) {
  const period = [1, 3, 7, 14, 30, 60, 90].includes(Number(query.days))
    ? Number(query.days)
    : 7;
  const sort = String(query.sort ?? "cheap"),
    finish = String(query.finish ?? "nonfoil"),
    treatment = String(query.treatment ?? "normal"),
    type = String(query.type ?? ""),
    group = query.group === "1";
  let reports = (await getMarketReports(group ? "set_families" : "sets"))
    .map((r) => r.payload)
    .filter(
      (p) =>
        p.language === "en" &&
        p.finish === finish &&
        p.treatment === treatment &&
        (!type ||
          (type === "secret_lair"
            ? String(p.set_code).startsWith("sl")
            : p.set_type === type)),
    );
  const coverage = (p: (typeof reports)[number]) =>
    Number(p.available) / Math.max(1, Number(p.total));
  if (["foil_low", "foil_high"].includes(sort))
    reports = reports.filter((p) => p.foil_ratio != null);
  if (["up", "down"].includes(sort))
    reports = reports.filter((p) => Number(p[`basket_${period}`]) >= 5);
  if (sort.includes("mythic"))
    reports = reports.filter((p) => p.mythic_average != null);
  if (sort === "complete")
    reports = reports.filter((p) => Number(p.available) === Number(p.total));
  if (["cheap", "expensive", "complete"].includes(sort))
    reports = reports.filter((p) => p.cost != null);
  reports.sort((a, b) =>
    ["foil_low", "foil_high"].includes(sort)
      ? (sort === "foil_high" ? -1 : 1) *
        (Number(a.foil_ratio) - Number(b.foil_ratio))
      : ["up", "down"].includes(sort)
        ? (sort === "up" ? -1 : 1) *
          (Number(a[`change_${period}`]) - Number(b[`change_${period}`]))
        : sort === "coverage"
          ? coverage(b) - coverage(a)
          : sort === "scarce"
            ? coverage(a) - coverage(b)
            : sort.includes("mythic")
              ? (sort === "mythic_high" ? -1 : 1) *
                (Number(a.mythic_average ?? Infinity) -
                  Number(b.mythic_average ?? Infinity))
              : (sort === "expensive" ? -1 : 1) *
                (Number(a.cost ?? Infinity) - Number(b.cost ?? Infinity)),
  );
  return (
    <section className="space-y-4">
      <h2 className="text-xl font-semibold">Collection baskets</h2>
      <p className="text-sm text-cream-dim">
        One of every imported English physical printing in the selected finish
        and treatment, including basic lands. Unavailable cards remain in the
        denominator. Partial totals price only available printings; full
        completion cost is shown only at 100% coverage. Postage is excluded and
        multiple retailers may be required.
      </p>
      <form className="grid gap-3 sm:grid-cols-3">
        <input type="hidden" name="tab" value="sets" />
        <label>
          Rank by
          <select className={input} name="sort" defaultValue={sort}>
            {[
              ["cheap", "Lowest available subtotal"],
              ["complete", "Lowest complete collection cost"],
              ["expensive", "Highest available subtotal"],
              ["coverage", "Highest coverage"],
              ["scarce", "Lowest coverage"],
              ["mythic", "Lowest average mythic"],
              ["mythic_high", "Highest average mythic"],
              ["up", "Largest comparable price increase"],
              ["down", "Largest comparable price decrease"],
              ["foil_low", "Lowest foil / nonfoil ratio (select foil)"],
              ["foil_high", "Highest foil / nonfoil ratio (select foil)"],
            ].map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label>
          Finish
          <select className={input} name="finish" defaultValue={finish}>
            {["nonfoil", "foil", "etched"].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          Historical period
          <select className={input} name="days" defaultValue={period}>
            {[1, 3, 7, 14, 30, 60, 90].map((d) => (
              <option key={d} value={d}>
                {d} days
              </option>
            ))}
          </select>
        </label>
        <label>
          Treatment
          <select className={input} name="treatment" defaultValue={treatment}>
            {[
              "normal",
              "borderless",
              "showcase",
              "extendedart",
              "retro",
              "fullart",
              "serialized",
            ].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          Release type
          <select className={input} name="type" defaultValue={type}>
            <option value="">All types</option>
            {[
              "expansion",
              "core",
              "commander",
              "promo",
              "memorabilia",
              "secret_lair",
              "masterpiece",
              "masters",
              "draft_innovation",
            ].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            name="group"
            value="1"
            defaultChecked={group}
          />{" "}
          Group parent releases
        </label>
        <button className={input}>Update baskets</button>
      </form>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th className="text-left p-2">Release</th>
              <th>Coverage</th>
              <th>Available subtotal</th>
              <th>Completion cost</th>
              <th>Average available mythic</th>
              <th>Comparable basket change</th>
              <th>Exact foil / nonfoil ratio</th>
            </tr>
          </thead>
          <tbody>
            {reports.slice(0, 60).map((p) => (
              <tr key={String(p.set_code)} className="border-t border-subtle">
                <td className="p-2">
                  <a className="text-accent-light" href={`/sets/${p.set_code}`}>
                    {p.name}
                  </a>
                  <p className="text-xs text-cream-dim">{p.set_type}</p>
                </td>
                <td className="p-2 text-center">
                  {p.available}/{p.total} ({(coverage(p) * 100).toFixed(0)}%)
                </td>
                <td className="p-2 text-center">{money(p.cost)}</td>
                <td className="p-2 text-center">
                  {Number(p.available) === Number(p.total)
                    ? money(p.cost)
                    : "Incomplete coverage"}
                </td>
                <td className="p-2 text-center">{money(p.mythic_average)}</td>
                <td className="p-2 text-center">
                  {p[`change_${period}`] != null
                    ? `${Number(p[`change_${period}`]).toFixed(1)}% · ${p[`basket_${period}`]}/${p.total} identical printings`
                    : "Insufficient comparable history"}
                </td>
                <td className="p-2 text-center">
                  {p.foil_ratio == null
                    ? "—"
                    : `${Number(p.foil_ratio).toFixed(2)}×`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!reports.length && (
        <p>No observed collection baskets match these filters yet.</p>
      )}
    </section>
  );
}
async function RetailerRankings({ query }: { query: Query }) {
  const sort = String(query.sort ?? "competitive"),
    set = String(query.set ?? "")
      .slice(0, 20)
      .toLowerCase();
  const reports = (await getMarketReports(set ? "retailer_sets" : "retailers"))
    .map((r): Record<string, string | number | null> & { key: string } => ({
      ...r.payload,
      key: r.key,
    }))
    .filter(
      (p) =>
        (!set || p.set_code === set) &&
        (sort !== "competitive" || Number(p.basket) >= (set ? 10 : 30)) &&
        (sort !== "buylist_ratio" || Number(p.buylist_basket) >= 10),
    );
  reports.sort((a, b) =>
    sort === "competitive"
      ? Number(a.median_ratio) - Number(b.median_ratio)
      : Number(b[sort as keyof typeof b]) - Number(a[sort as keyof typeof a]),
  );
  return (
    <section className="space-y-4">
      <h2 className="text-xl font-semibold">Retailer comparisons</h2>
      <p className="text-sm text-cream-dim">
        Price competitiveness is the average asking-price/market-median ratio on
        comparable near-mint printings with at least 3 retailers and a $1
        median, requiring at least 30 eligible offers. Each printing has equal
        weight. Retailers have different catalogue mixes, so this is not a
        universal cheapest-store claim. Set comparisons require 10 eligible
        printings; buylist comparisons require 10 with at least 3 comparable
        buyers. Catalogue counts deduplicate verified direct and marketplace
        identities.
      </p>
      <form>
        <input type="hidden" name="tab" value="retailers" />
        <label>
          Rank by
          <select className={input} name="sort" defaultValue={sort}>
            {[
              ["competitive", "Pricing relative to market medians"],
              ["catalogue", "Unique in-stock printings"],
              ["sets", "Set coverage"],
              ["foils", "Foil selection"],
              ["exclusive", "Exclusive available printings"],
              [
                "buylist_ratio",
                "Highest buylist relative to comparable medians",
              ],
            ].map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label>
          Set code (optional)
          <input
            className={input}
            name="set"
            defaultValue={set}
            placeholder="e.g. mh3"
          />
        </label>
        <button className="mt-2 rounded bg-accent p-2 text-white">
          Compare retailers
        </button>
      </form>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th className="text-left p-2">Retailer</th>
              <th>Price / median</th>
              <th>Basket</th>
              <th>Printings</th>
              <th>Sets</th>
              <th>Foils</th>
              <th>Exclusives</th>
              <th>Buylist / median (basket)</th>
            </tr>
          </thead>
          <tbody>
            {reports.map((p) => (
              <tr key={p.key} className="border-t border-subtle">
                <td className="p-2">{p.name}</td>
                <td className="p-2 text-center">
                  {p.median_ratio == null
                    ? "—"
                    : `${Number(p.median_ratio).toFixed(2)}×`}
                </td>
                {["basket", "catalogue", "sets", "foils", "exclusive"].map(
                  (k) => (
                    <td key={k} className="p-2 text-center">
                      {p[k as keyof typeof p]}
                    </td>
                  ),
                )}
                <td className="p-2 text-center">
                  {p.buylist_ratio == null
                    ? "—"
                    : `${Number(p.buylist_ratio).toFixed(2)}× (${p.buylist_basket})`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!reports.length && <p>No retailers meet the coverage threshold yet.</p>}
    </section>
  );
}
async function SearchRankings({ query }: { query: Query }) {
  const mode = ["popular", "trending", "limited", "deals"].includes(
    String(query.activity),
  )
    ? String(query.activity)
    : "popular";
  const rows = await getSearchActivity(mode);
  return (
    <section className="space-y-4">
      <h2 className="text-xl font-semibold">MTGMarket search activity</h2>
      <form className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="tab" value="searches" />
        <label>
          Explore
          <select className={input} name="activity" defaultValue={mode}>
            <option value="popular">Most attributed searches</option>
            <option value="trending">Trending week over week</option>
            <option value="limited">
              Searched cards with at most 3 retailers
            </option>
            <option value="deals">
              Searched cards with a comparable printing 20% below median
            </option>
          </select>
        </label>
        <button className="rounded bg-accent p-2 text-white">
          Explore activity
        </button>
      </form>
      <p className="text-sm text-cream-dim">
        Attributed searches over 14 days, with a minimum of 10. The search
        system assigns a query to its top matching result, so broad queries can
        favour that card. Counts do not represent unique people or Australian
        sales volume. Trends require 10 attributed searches in each 7-day
        window. Raw queries are never shown.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {rows.map((r) => (
          <a
            key={r.id}
            href={`/cards/${r.slug ?? r.id}`}
            className="rounded border border-subtle bg-surface p-4"
          >
            <span className="text-accent-light">{r.name}</span>
            <p className="text-sm">
              {r.count} attributed searches · {r.retailers} retailers ·{" "}
              {money(r.price)}
            </p>
            <p className="text-xs text-cream-dim">
              {r.recent >= 10 && r.previous >= 10
                ? `${((r.recent / r.previous - 1) * 100).toFixed(0)}% versus prior week`
                : "Insufficient weekly samples for a trend"}
            </p>
          </a>
        ))}
      </div>
      {!rows.length && <p>Insufficient attributed search activity yet.</p>}
    </section>
  );
}
async function IndexHistory() {
  const reports = await getMarketReports("index");
  if (!reports.length) return null;
  return (
    <ul className="mt-3 text-sm">
      {reports.map((r) => (
        <li key={r.key}>
          {r.key}: {Number(r.payload.value).toFixed(2)} · {r.payload.members}{" "}
          fixed printings · {r.payload.date} · base 100
        </li>
      ))}
    </ul>
  );
}
