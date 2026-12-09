import { derivedCache, getMarketGeneration } from "./market-generation";
import sql from "./client";

export const STATISTICS = {
  up: {
    tab: "movements",
    label: "Largest percentage increases",
    explanation:
      "Change in the minimum comparable asking price. Same printing, finish, language, condition and source cohort; at least 3 retailers on both dates and a 50¢ move.",
  },
  down: {
    tab: "movements",
    label: "Largest percentage decreases",
    explanation:
      "Minimum comparable asking price decreases against the exact selected reference date.",
  },
  dollar_up: {
    tab: "movements",
    label: "Largest dollar increases",
    explanation: "Current minimum asking price minus the reference minimum.",
  },
  dollar_down: {
    tab: "movements",
    label: "Largest dollar decreases",
    explanation: "Reference minimum asking price minus the current minimum.",
  },
  low: {
    tab: "movements",
    label: "Near recorded lows",
    explanation:
      "Within 5% of the lowest recorded comparable minimum in the preceding 90 days; at least 7 observed days.",
  },
  new_low: {
    tab: "movements",
    label: "New recorded lows",
    explanation:
      "Below all recorded comparable daily minima in the preceding 90 days; at least 7 observed days.",
  },
  new_high: {
    tab: "movements",
    label: "New recorded highs",
    explanation:
      "Above all recorded comparable daily minima in the preceding 90 days; at least 7 observed days.",
  },
  volatile: {
    tab: "movements",
    label: "Most variable asking prices",
    explanation:
      "Standard deviation divided by mean of comparable daily minimum asking prices over up to 90 days; at least 7 days.",
  },
  discount: {
    tab: "deals",
    label: "Below the current market median",
    explanation:
      "Discount of the cheapest asking price against the median of at least 3 independent retailers for the same printing and condition. Each retailer contributes one price.",
  },
  savings: {
    tab: "deals",
    label: "Largest savings against median",
    explanation:
      "Current retailer median minus the minimum asking price; at least 3 retailers. Postage is separate.",
  },
  historical: {
    tab: "deals",
    label: "Below recent asking prices",
    explanation:
      "The largest percentage decreases against the selected date, within an unchanged source cohort.",
  },
  spread: {
    tab: "deals",
    label: "Largest retailer price differences",
    explanation:
      "Maximum minus minimum comparable current asking price; at least 3 retailers.",
  },
  advertised: {
    tab: "deals",
    label: "Retailer-advertised discounts",
    explanation:
      "Compare-at price supplied by the cheapest retailer minus its asking price. This is retailer advertising, not an independent valuation.",
  },
  one: {
    tab: "availability",
    label: "Only one retailer",
    explanation:
      "Exactly one independent tracked retailer currently stocks this printing and condition. This does not measure sales.",
  },
  few: {
    tab: "availability",
    label: "Few retailers",
    explanation:
      "Printings stocked by at most 3 independent retailers, ordered by breadth then price.",
  },
  declining: {
    tab: "availability",
    label: "Declining retailer availability",
    explanation:
      "Retailer count has fallen against the selected date with an identical source cohort. Missing, partial and anomalous crawls cannot supply reference comparisons.",
  },
  increasing: {
    tab: "availability",
    label: "Increasing retailer availability",
    explanation: "Retailer count has risen within the same source cohort.",
  },
  restocked: {
    tab: "availability",
    label: "Recently restocked",
    explanation:
      "Explicit out-of-stock offers subsequently observed in stock in healthy published runs. Initial catalogue observations are excluded; duplicate retailer/event/day observations count once.",
  },
  reappeared: {
    tab: "availability",
    label: "Offers that reappeared",
    explanation:
      "Previously disappeared offers observed again. A disappearance is not a confirmed sale.",
  },
  newly_available: {
    tab: "availability",
    label: "Newly available in the tracked cohort",
    explanation:
      "No retailers on the reference date, with stock now, using the same source cohort. Initial retailer onboarding is excluded.",
  },
  changing: {
    tab: "availability",
    label: "Repeated availability changes",
    explanation:
      "Sum of reliable restock, explicit stock-loss and disappearance events over the selected period. Each canonical retailer, event type and day counts once; this does not measure units sold.",
  },
  momentum: {
    tab: "availability",
    label: "Rising prices, declining availability",
    explanation:
      "Minimum asking price rose while independent retailer availability fell within a consistent source cohort. Observable components only; no prediction or demand score.",
  },
  cooling: {
    tab: "availability",
    label: "Falling prices, increasing availability",
    explanation:
      "Minimum asking price fell while retailer breadth increased within a consistent source cohort.",
  },
  foil: {
    tab: "collectors",
    label: "Affordable foil upgrades",
    explanation:
      "Foil versus the exact same Scryfall printing's nonfoil version, with identical condition and language. At most a 10% premium; smallest foil/nonfoil price ratio first.",
  },
  foil_cheaper: {
    tab: "collectors",
    label: "Foils cheaper than nonfoils",
    explanation:
      "Foil minimum below its exact nonfoil physical counterpart; etched finishes excluded.",
  },
  foil_premium: {
    tab: "collectors",
    label: "Largest foil premiums",
    explanation:
      "Largest foil/nonfoil price ratio for exact physical counterparts.",
  },
  borderless: {
    tab: "collectors",
    label: "Affordable borderless alternatives",
    explanation:
      "Borderless asking price relative to the cheapest standard printing of the same oracle card, set, language and finish. At the same price or cheaper; artwork may differ.",
  },
  extendedart: {
    tab: "collectors",
    label: "Affordable extended-art alternatives",
    explanation:
      "Extended-art price relative to the cheapest standard counterpart in the same set, finish and language; at most a 25% premium; artwork may differ.",
  },
  showcase: {
    tab: "collectors",
    label: "Affordable showcase alternatives",
    explanation:
      "Showcase price versus a standard alternative in the same set, finish and language; at most a 25% premium; artwork may differ.",
  },
  secret_lair: {
    tab: "collectors",
    label: "Affordable Secret Lair printings",
    explanation: "Lowest asking prices among printings in Secret Lair sets.",
  },
  mythic: {
    tab: "collectors",
    label: "Affordable mythic rares",
    explanation: "Cheapest in-stock mythic printings under your filters.",
  },
  rare_variants: {
    tab: "collectors",
    label: "Affordable rare collector variants",
    explanation: "Cheapest rare printings with nonstandard artwork treatments.",
  },
  original: {
    tab: "collectors",
    label: "Cheapest original printings",
    explanation:
      "Lowest asking prices among cards' earliest release date printings, including same-day variants.",
  },
  original_premium: {
    tab: "collectors",
    label: "Original printing premiums",
    explanation:
      "Earliest-release minimum versus the cheapest later reprint in the same language, finish and condition. Artwork can differ.",
  },
  expensive: {
    tab: "collectors",
    label: "Premium artwork prices",
    explanation: "Highest minimum asking prices among nonstandard treatments.",
  },
  scarce_variants: {
    tab: "collectors",
    label: "Hard-to-find collector variants",
    explanation:
      "Nonstandard printings ordered by independent retailer breadth.",
  },
  playable: {
    tab: "collectors",
    label: "Premium cards with affordable alternatives",
    explanation:
      "Premium price at least twice a standard alternative costing at most $10. Premium minimum divided by the cheapest standard alternative for the same oracle card, language and finish across sets. Artwork can differ.",
  },
} as const;
export type Statistic = keyof typeof STATISTICS;
export type StatsFilters = {
  metric: Statistic;
  days: number;
  min: number;
  max: number | null;
  retailers: number;
  set: string;
  rarity: string;
  color: string;
  format: string;
  finish: string;
  treatment: string;
  condition: string;
  language: string;
};
export type StatsRow = {
  printing_id: string;
  card_id: string;
  name: string;
  slug: string | null;
  image_uri: string | null;
  set_code: string;
  set_name: string;
  collector_number: string;
  finish: string;
  condition: string;
  language: string;
  current: string | null;
  median: string | null;
  reference: string | null;
  percent: string | null;
  delta: string | null;
  retailers: number;
  previous_retailers: number | null;
  shipping: string | null;
  delivered: string | null;
  comparison: string | null;
  low: string | null;
  high: string | null;
  samples: number;
  volatility: string | null;
  value: string;
  points: { day: number; price: number }[];
};

export const getStatistics = derivedCache(
  "market",
  async (f: StatsFilters) => {
    const historical = [
      "up",
      "down",
      "dollar_up",
      "dollar_down",
      "historical",
      "momentum",
      "cooling",
    ].includes(f.metric);
    const ascending = [
      "down",
      "dollar_down",
      "historical",
      "declining",
      "cooling",
      "foil",
      "foil_cheaper",
      "borderless",
      "extendedart",
      "showcase",
      "few",
      "one",
      "scarce_variants",
      "secret_lair",
      "mythic",
      "rare_variants",
      "original",
    ].includes(f.metric);
    // SQL fragments are selected from a closed registry, never built from user input.
    const criteria = {
      up: sql`delta > 0`,
      down: sql`delta < 0`,
      dollar_up: sql`delta > 0`,
      dollar_down: sql`delta < 0`,
      historical: sql`delta < 0`,
      low: sql`samples >= 7 AND current <= low * 1.05`,
      new_low: sql`samples >= 7 AND current < low`,
      new_high: sql`samples >= 7 AND current > high`,
      volatile: sql`samples >= 7`,
      discount: sql`retailers >= 3 AND current < median`,
      savings: sql`retailers >= 3 AND current < median`,
      spread: sql`retailers >= 3`,
      advertised: sql`original_price > current`,
      one: sql`retailers = 1`,
      few: sql`retailers BETWEEN 1 AND 3`,
      declining: sql`previous_retailers > retailers`,
      increasing: sql`previous_retailers < retailers`,
      newly_available: sql`previous_retailers = 0 AND retailers > 0`,
      restocked: sql`restocked > 0`,
      reappeared: sql`reappeared > 0`,
      changing: sql`changes >= 2`,
      momentum: sql`delta > 0 AND previous_retailers > retailers`,
      cooling: sql`delta < 0 AND previous_retailers < retailers`,
      foil: sql`finish = 'foil' AND comparison > 0 AND current <= comparison * 1.10`,
      foil_cheaper: sql`finish = 'foil' AND current < comparison`,
      foil_premium: sql`finish = 'foil' AND comparison > 0`,
      borderless: sql`treatment = 'borderless' AND comparison > 0 AND current <= comparison`,
      extendedart: sql`treatment = 'extendedart' AND comparison > 0 AND current <= comparison * 1.25`,
      showcase: sql`treatment = 'showcase' AND comparison > 0 AND current <= comparison * 1.25`,
      secret_lair: sql`set_code LIKE 'sl%'`,
      mythic: sql`rarity = 'mythic'`,
      rare_variants: sql`rarity = 'rare' AND treatment <> 'normal'`,
      original: sql`original`,
      original_premium: sql`original AND comparison > 0`,
      expensive: sql`treatment <> 'normal'`,
      scarce_variants: sql`treatment <> 'normal'`,
      playable: sql`treatment <> 'normal' AND comparison > 0 AND comparison <= 10 AND current >= comparison * 2`,
    }[f.metric];
    const score = ["up", "down", "historical"].includes(f.metric)
      ? sql`percent`
      : ["dollar_up", "dollar_down", "momentum", "cooling"].includes(f.metric)
        ? sql`delta`
        : ["discount"].includes(f.metric)
          ? sql`(median - current) / NULLIF(median, 0)`
          : f.metric === "savings"
            ? sql`median - current`
            : f.metric === "spread"
              ? sql`maximum - current`
              : f.metric === "advertised"
                ? sql`original_price - current`
                : f.metric === "volatile"
                  ? sql`volatility`
                  : ["increasing", "declining", "newly_available"].includes(
                        f.metric,
                      )
                    ? sql`retailers - previous_retailers`
                    : ["one", "few", "scarce_variants"].includes(f.metric)
                      ? sql`retailers`
                      : f.metric === "restocked"
                        ? sql`restocked`
                        : f.metric === "reappeared"
                          ? sql`reappeared`
                          : f.metric === "changing"
                            ? sql`changes`
                            : [
                                  "foil",
                                  "foil_cheaper",
                                  "foil_premium",
                                  "borderless",
                                  "extendedart",
                                  "showcase",
                                  "original_premium",
                                  "playable",
                                ].includes(f.metric)
                              ? sql`current / NULLIF(comparison, 0)`
                              : sql`current`;
    const filterPrice =
      STATISTICS[f.metric].tab === "availability"
        ? sql`COALESCE(mc.min_price,(mc.metrics->'days'->${String(f.days)}->>'price')::numeric,0)`
        : sql`mc.min_price`;
    const needComparison =
      STATISTICS[f.metric].tab === "collectors" &&
      [
        "foil",
        "foil_cheaper",
        "foil_premium",
        "borderless",
        "extendedart",
        "showcase",
        "original_premium",
        "playable",
      ].includes(f.metric);
    const rows = await sql<StatsRow[]>`
    WITH base AS (
      SELECT mc.printing_id, c.id AS card_id, c.name, c.slug, p.image_uri, p.set_code, p.set_name,
        p.collector_number, p.finish, p.language, p.rarity, p.treatment, mc.condition,
        mc.min_price AS current, mc.median_price AS median, mc.max_price AS maximum, mc.original_price, mc.shipping,
        mc.min_price + mc.shipping AS delivered, mc.retailers, (mc.metrics -> 'days' -> ${String(f.days)} ->> 'price')::numeric AS reference,
        (mc.metrics -> 'days' -> ${String(f.days)} ->> 'retailers')::int AS previous_retailers,
        (mc.metrics ->> 'low')::numeric AS low, (mc.metrics ->> 'high')::numeric AS high,
        (mc.metrics ->> 'volatility')::numeric AS volatility, (mc.metrics ->> 'samples')::int AS samples,
        COALESCE((mc.metrics -> 'events' -> ${String(f.days)} ->> 'restocked')::int,0) AS restocked,
        COALESCE((mc.metrics -> 'events' -> ${String(f.days)} ->> 'reappeared')::int,0) AS reappeared,
        COALESCE((mc.metrics -> 'events' -> ${String(f.days)} ->> 'restocked')::int,0)
          + COALESCE((mc.metrics -> 'events' -> ${String(f.days)} ->> 'losses')::int,0) AS changes,
        mc.metrics -> 'days' AS days,
        NOT EXISTS(SELECT 1 FROM printings early WHERE early.card_id = p.card_id AND early.released_at < p.released_at) AS original,
        comparison.price AS comparison
      FROM market_current mc JOIN printings p ON p.id = mc.printing_id JOIN cards c ON c.id = p.card_id
      LEFT JOIN LATERAL (
        SELECT min(other.min_price) AS price FROM market_current other JOIN printings op ON op.id = other.printing_id
        WHERE ${needComparison} AND op.card_id = p.card_id AND op.language = p.language
          AND other.condition = mc.condition AND other.price_type = mc.price_type AND op.id <> p.id
          AND CASE WHEN ${f.metric.startsWith("foil")} THEN op.id = regexp_replace(p.id, '_foil$', '') AND op.finish = 'nonfoil'
            WHEN ${f.metric === "original_premium"} THEN op.finish = p.finish AND op.released_at > p.released_at
            ELSE op.finish = p.finish AND op.treatment = 'normal' AND (${f.metric === "playable"} OR op.set_code = p.set_code) END
      ) comparison ON true
      WHERE mc.price_type = 'sell' AND mc.condition = ${f.condition} AND mc.updated_at >= now() - INTERVAL '1 day'
        AND ${filterPrice} >= ${f.min} AND (${f.max}::numeric IS NULL OR ${filterPrice} <= ${f.max}::numeric)
        AND mc.retailers >= ${f.retailers} AND p.language = ${f.language}
        AND (${f.set} = '' OR p.set_code = ${f.set}) AND (${f.rarity} = '' OR p.rarity = ${f.rarity})
        AND (${f.finish} = '' OR p.finish = ${f.finish}) AND (${f.treatment} = '' OR p.treatment = ${f.treatment})
        AND (${f.color} = '' OR c.colors @> ARRAY[${f.color}]::text[])
        AND (${f.format} = '' OR c.legalities ->> ${f.format} = 'legal')
    ), measured AS (
      SELECT *, current - reference AS delta, 100 * (current - reference) / NULLIF(reference,0) AS percent
      FROM base
    ) SELECT *, ${score} AS value FROM measured WHERE ${criteria}
      AND (${!historical} OR (reference >= 1 AND retailers >= 3 AND previous_retailers >= 3 AND abs(delta) >= 0.50))
    ORDER BY ${score} ${ascending ? sql`ASC` : sql`DESC`} NULLS LAST, printing_id LIMIT 48
  `;
    // Only the returned printings reach the daily chart table (at most 48 x 91 rows).
    const charts = rows.length
      ? await sql<{ printing_id: string; age: number; price: string }[]>`
      SELECT d.printing_id, ((now() AT TIME ZONE 'Australia/Brisbane')::date-d.recorded_at)::int AS age,
        d.min_price::text AS price FROM market_daily d
      JOIN market_current c ON c.printing_id=d.printing_id AND c.condition=d.condition AND c.price_type=d.price_type
      WHERE d.printing_id = ANY(${rows.map((r) => r.printing_id)}::text[]) AND d.condition=${f.condition} AND d.price_type='sell'
        AND d.recorded_at >= (now() AT TIME ZONE 'Australia/Brisbane')::date-90
        AND d.recorded_at < (now() AT TIME ZONE 'Australia/Brisbane')::date
        AND d.cohort=c.metrics->>'cohort' AND d.min_price IS NOT NULL
      ORDER BY d.printing_id,d.recorded_at
    `
      : [];
    return [...rows].map((r) => ({
      ...r,
      points: charts
        .filter((p) => p.printing_id === r.printing_id)
        .map((p) => ({ day: -p.age, price: Number(p.price) })),
    }));
  },
  "market-statistics-v2",
  900,
);

export const getMarketReports = derivedCache(
  "market",
  async (kind: string) => {
    return await sql<
      {
        key: string;
        payload: Record<string, string | number | null>;
        updated_at: string;
      }[]
    >`
    SELECT key, payload, updated_at::text FROM market_reports WHERE kind = ${kind} AND updated_at >= now() - INTERVAL '1 day' ORDER BY key`;
  },
  "market-reports-v2",
  900,
);
export const getMarketUpdated = () => getMarketGeneration("market");
