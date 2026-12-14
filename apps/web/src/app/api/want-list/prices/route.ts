import { NextRequest, NextResponse } from "next/server";
import sql from "@/lib/db";
import { withApiGuard } from "@/lib/api-helpers";
import { createRateLimiter } from "@/lib/rate-limit";
import { RATE_LIMIT_READ_PER_MINUTE } from "@/lib/config";
import { freshListing } from "@/lib/db/freshness";

const checkRateLimit = createRateLimiter(RATE_LIMIT_READ_PER_MINUTE, 60 * 1000);

type RequestItem = { id: string; printingId: string; storeId: string; condition: string | null };

function requestItems(body: unknown): RequestItem[] {
  const input = body && typeof body === "object" && Array.isArray((body as { items?: unknown }).items)
    ? (body as { items: unknown[] }).items : [];
  return input.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.printingId !== "string" || typeof item.storeId !== "string") return [];
    return [{
      id: item.id,
      printingId: item.printingId,
      storeId: item.storeId,
      condition: typeof item.condition === "string" && item.condition ? item.condition : null,
    }];
  }).slice(0, 500);
}

/**
 * Current price for each want-list listing the client already holds. Matching is
 * by printing + store (+ condition), so it survives a changed offer URL, and the
 * window is the same freshness rule the card page uses.
 */
export async function POST(req: NextRequest) {
  return withApiGuard(req, checkRateLimit, "want-list-prices", async (req) => {
    const body = await req.json().catch(() => null);
    const items = requestItems(body);
    if (items.length === 0) return NextResponse.json([], { headers: { "Cache-Control": "no-store" } });

    const ids = items.map((item) => item.id);
    const printingIds = items.map((item) => item.printingId);
    const storeIds = items.map((item) => item.storeId);
    const conditions = items.map((item) => item.condition);

    const rows = await sql<{ id: string; price_aud: string | null; in_stock: boolean }[]>`
      SELECT x.id,
        MIN(l.price_aud) FILTER (WHERE l.in_stock AND ${freshListing("l")}) AS price_aud,
        COALESCE(bool_or(l.in_stock AND ${freshListing("l")}), false) AS in_stock
      FROM unnest(${ids}::text[], ${printingIds}::text[], ${storeIds}::text[], ${conditions}::text[])
        AS x(id, printing_id, store_id, condition)
      LEFT JOIN card_listings l
        ON l.printing_id = x.printing_id AND l.store_id = x.store_id
        AND l.price_type = 'sell' AND NOT l.suppressed
        AND (x.condition IS NULL OR l.condition IS NULL OR l.condition = x.condition)
        AND EXISTS (SELECT 1 FROM stores s WHERE s.id = l.store_id AND s.scraper_enabled)
      GROUP BY x.id
    `;

    return NextResponse.json(
      rows.map((row) => ({ id: row.id, priceAud: row.price_aud === null ? null : Number(row.price_aud), inStock: row.in_stock })),
      { headers: { "Cache-Control": "no-store" } },
    );
  });
}
