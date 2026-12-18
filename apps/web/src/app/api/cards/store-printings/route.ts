import { NextRequest, NextResponse } from "next/server";
import sql from "@/lib/db";
import { withApiGuard } from "@/lib/api-helpers";
import { createRateLimiter } from "@/lib/rate-limit";
import { RATE_LIMIT_READ_PER_MINUTE } from "@/lib/config";
import { mapListingRow, type StoreListingRow } from "@/lib/store-listing";
import { freshListing } from "@/lib/db/freshness";

const checkRateLimit = createRateLimiter(RATE_LIMIT_READ_PER_MINUTE, 60 * 1000);

export async function GET(req: NextRequest) {
  return withApiGuard(req, checkRateLimit, "store-printings", async (req) => {
    const cardId = req.nextUrl.searchParams.get("cardId");

    if (!cardId) {
      return NextResponse.json({ error: "cardId required" }, { status: 400 });
    }

    const rows = await sql<(StoreListingRow & { collector_number: string })[]>`
      WITH candidates AS MATERIALIZED (
        SELECT DISTINCT ON (p.id, sp.store_id)
          p.id AS printing_id,
          p.set_name,
          p.set_code,
          p.collector_number,
          p.rarity,
          p.is_foil,
          p.finish,
          p.border_color,
          p.frame_effects, p.promo_types,
          p.image_uri,
          sp.price_aud,
          sp.shipping_aud,
          sp.condition,
          sp.url,
          sp.store_id,
          s.name AS store_name,
          (${freshListing("sp")}) AS fresh
        FROM printings p
        JOIN card_listings sp ON sp.card_id = p.card_id AND sp.printing_id = p.id AND NOT sp.suppressed
        -- Disabled stores' last scrape lingers in the listings; don't offer it.
        JOIN stores s ON s.id = sp.store_id AND s.scraper_enabled = true
        WHERE p.card_id = ${cardId}
          AND sp.in_stock = true
          AND sp.price_type = 'sell'
        -- sp.id breaks equal-price ties, so the listing shown doesn't depend on row order on disk.
        ORDER BY p.id, sp.store_id, sp.price_aud::numeric ASC, sp.id
      ), scoped AS MATERIALIZED (
        SELECT *, COALESCE(BOOL_OR(fresh) OVER (), false) AS has_fresh
        FROM candidates
      )
      SELECT printing_id, set_name, set_code, collector_number, rarity, is_foil, finish,
        border_color, frame_effects, promo_types, image_uri, price_aud, shipping_aud,
        condition, url, store_id, store_name
      FROM scoped
      WHERE fresh OR NOT has_fresh
      ORDER BY printing_id, store_id, price_aud::numeric ASC
    `;

    return NextResponse.json(
      rows.map((r) => ({ ...mapListingRow(r), collectorNumber: r.collector_number })),
      { headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120" } }
    );
  });
}
