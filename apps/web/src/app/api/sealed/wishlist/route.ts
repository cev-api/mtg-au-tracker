import sql from "@/lib/db/client";
import { NextRequest, NextResponse } from "next/server";
export const dynamic = "force-dynamic";
export async function GET(request: NextRequest) {
  const ids = (request.nextUrl.searchParams.get("ids") ?? "").split(",").filter((id) => /^[a-zA-Z0-9-]{1,80}$/.test(id)).slice(0, 100);
  if (!ids.length) return NextResponse.json([]);
  const rows = await sql`SELECT p.id, min(l.price_aud) FILTER (WHERE l.in_stock = true AND l.observed_at >= now() - interval '48 hours') AS cheapest,
    (array_agg(l.image_url ORDER BY l.in_stock DESC NULLS LAST, l.observed_at DESC) FILTER (WHERE l.image_url IS NOT NULL))[1] AS image_url
    FROM sealed_products p LEFT JOIN sealed_listings l ON l.product_id = p.id
    WHERE p.id IN ${sql(ids)} GROUP BY p.id`;
  return NextResponse.json(rows);
}
