import { derivedCache } from "./market-generation";
import sql from "./client";
export const getSearchActivity = derivedCache(
  "market",
  async (mode = "popular") => [
    ...(await sql<
      {
        id: string;
        slug: string | null;
        name: string;
        count: number;
        recent: number;
        previous: number;
        price: string | null;
        retailers: number;
      }[]
    >`SELECT c.id, c.slug, c.name, (r.payload->>'count')::int AS count,
  (r.payload->>'recent')::int AS recent, (r.payload->>'previous')::int AS previous,
  priced.min_price AS price, COALESCE(priced.retailers,0)::int AS retailers
  FROM market_reports r JOIN cards c ON c.id = r.key
  LEFT JOIN discovery_prices priced ON priced.card_id=c.id AND priced.updated_at >= now() - INTERVAL '1 day' WHERE r.kind = 'searches' AND r.updated_at >= now() - INTERVAL '1 day'
  AND (${mode !== "trending"} OR ((r.payload->>'recent')::int >= 10 AND (r.payload->>'previous')::int >= 10))
  AND (${mode !== "limited"} OR COALESCE(priced.retailers,0) <= 3)
  AND (${mode !== "deals"} OR EXISTS(SELECT 1 FROM market_current m JOIN printings p ON p.id=m.printing_id
    WHERE p.card_id=c.id AND m.price_type='sell' AND m.condition='NM' AND p.language='en'
      AND m.retailers >= 3 AND m.min_price >= 1 AND m.min_price <= m.median_price*0.8
      AND m.updated_at >= now()-INTERVAL '1 day'))
  ORDER BY ${mode === "trending" ? sql`(r.payload->>'recent')::numeric / NULLIF((r.payload->>'previous')::numeric,0)` : sql`(r.payload->>'count')::numeric`} DESC,
    (r.payload->>'count')::int DESC, c.id LIMIT 48`),
  ],
  "market-searches-v2",
  900,
);
