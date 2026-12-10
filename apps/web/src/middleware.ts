import { NextRequest, NextResponse } from "next/server";

const CARD_PATH = /^\/cards\/([^/]+)\/?$/;
// Scryfall printing ids are a card UUID plus an optional foil suffix. Only redirect ids
// that can exist, so an arbitrary `?printing=` cannot create unbounded ISR cache entries.
const PRINTING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:_foil)?$/i;

/**
 * A card URL naming a printing is sent to its own path, `/cards/[slug]/printing/[printing]`.
 * That route is ISR-cached per printing and renders the scoped table on the server; the shared
 * `/cards/[slug]` page is cached per card and cannot see the query string, so it used to paint
 * every printing's sellers (59 listings across 33 stores on Farewell) before hydration narrowed
 * the table to the requested printing.
 *
 * A redirect rather than a middleware rewrite: behind nginx the request URL is the public HTTPS
 * origin, so `NextResponse.rewrite` treats it as an external proxy and fails with EPROTO.
 * `stock` is dropped here too — a selected printing now shows every offer for that exact
 * printing, so a legacy `?stock=all` link no longer opens a second version of the page.
 */
export function middleware(request: NextRequest) {
  const url = request.nextUrl;
  const match = CARD_PATH.exec(url.pathname);
  if (!match) return NextResponse.next();

  const printing = url.searchParams.get("printing");
  const scoped = printing !== null && PRINTING_ID.test(printing);
  if (!scoped && !url.searchParams.has("stock")) return NextResponse.next();

  const canonical = url.clone();
  canonical.searchParams.delete("stock");
  if (scoped) canonical.pathname = `/cards/${match[1]}/printing/${printing}`;

  // Next's internal URL can be localhost behind the production reverse proxy.
  const host = request.headers.get("host");
  const protocol = request.headers.get("x-forwarded-proto");
  const scheme = protocol === "https" || protocol === "http" ? protocol : canonical.protocol.slice(0, -1);
  const destination = host ? new URL(canonical.pathname + canonical.search, `${scheme}://${host}`) : canonical;
  return NextResponse.redirect(destination, 307);
}

export const config = { matcher: ["/cards/:slug"] };
