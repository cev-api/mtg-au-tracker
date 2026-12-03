import { NextRequest, NextResponse } from "next/server";
import { withApiGuard } from "@/lib/api-helpers";
import { CACHE_SEARCH_MAX_AGE, RATE_LIMIT_READ_PER_MINUTE, SEARCH_MIN_QUERY_LENGTH } from "@/lib/config";
import { sql } from "@/lib/db/client";
import { createRateLimiter } from "@/lib/rate-limit";
import { escapeLike } from "@/lib/search-v2/query";
import { getSetCatalog, getSetChecklist } from "@/lib/set-catalog";
import { filterCatalogue } from "@/lib/set-catalogue-view";

const checkRateLimit = createRateLimiter(RATE_LIMIT_READ_PER_MINUTE, 60_000);
const LIMIT = 7;

export async function GET(request: NextRequest) {
  return withApiGuard(request, checkRateLimit, "card-suggestions", async (req) => {
    const query = req.nextUrl.searchParams.get("q")?.trim().slice(0, 120) ?? "";
    if (query.length < SEARCH_MIN_QUERY_LENGTH) return NextResponse.json({ names: [] });

    const setCode = req.nextUrl.searchParams.get("set");
    let names: string[];
    if (setCode !== null) {
      const set = (await getSetCatalog()).find((entry) => entry.code === setCode);
      if (!set) return NextResponse.json({ names: [] });
      const { cards } = await getSetChecklist(set);
      const needle = query.toLowerCase();
      const matched = [...new Set(filterCatalogue(cards, query).map((card) => card.name))];
      names = matched.sort((a, b) => {
        const left = a.toLowerCase();
        const right = b.toLowerCase();
        return Number(right === needle) - Number(left === needle) ||
          Number(right.startsWith(needle)) - Number(left.startsWith(needle)) ||
          a.length - b.length || a.localeCompare(b);
      }).slice(0, LIMIT);
    } else {
      const prefix = `${escapeLike(query)}%`;
      const rows = await sql<{ name: string }[]>`
        SELECT name FROM cards
        WHERE name ILIKE ${`%${prefix}`}
        GROUP BY name
        ORDER BY (lower(name) = lower(${query})) DESC, (name ILIKE ${prefix}) DESC, length(name), name
        LIMIT ${LIMIT}
      `;
      names = rows.map((row) => row.name);
    }

    return NextResponse.json({ names }, {
      headers: { "Cache-Control": `public, max-age=60, s-maxage=${CACHE_SEARCH_MAX_AGE}` },
    });
  });
}
