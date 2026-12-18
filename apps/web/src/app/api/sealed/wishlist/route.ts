import sql from "@/lib/db/client";
import { freshSealedListing } from "@/lib/db/freshness";
import { NextRequest, NextResponse } from "next/server";
export const dynamic = "force-dynamic";
export async function GET(request: NextRequest) {
  const ids = (request.nextUrl.searchParams.get("ids") ?? "").split(",").filter((id) => /^[a-zA-Z0-9-]{1,80}$/.test(id)).slice(0, 100);
  if (!ids.length) return NextResponse.json([]);
  const rows = await sql`WITH scoped AS MATERIALIZED (
      SELECT p.id, l.product_id, l.price_aud, l.in_stock, l.image_url, l.observed_at,
        (${freshSealedListing("l")}) AS fresh
      FROM sealed_products p LEFT JOIN sealed_listings l ON l.product_id = p.id
      WHERE p.id IN ${sql(ids)}
    )
    SELECT id,
      CASE WHEN COALESCE(BOOL_OR(fresh), false)
        THEN MIN(price_aud) FILTER (WHERE in_stock = true AND fresh)
        ELSE MIN(price_aud) FILTER (WHERE in_stock = true)
      END AS cheapest,
      (array_agg(image_url ORDER BY in_stock DESC NULLS LAST, observed_at DESC) FILTER (WHERE image_url IS NOT NULL))[1] AS image_url,
      (COUNT(product_id) > 0 AND NOT COALESCE(BOOL_OR(fresh), false)) AS stale
    FROM scoped GROUP BY id`;
  return NextResponse.json(rows);
}
