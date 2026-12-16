import { timingSafeEqual } from "node:crypto";
import { revalidatePath } from "next/cache";
import { NextRequest, NextResponse } from "next/server";

const REVALIDATED_ON_DEMAND = [
  "/cards/[slug]",
  "/cards/[slug]/printing/[printing]",
];

function secretsMatch(expected: string, provided: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The scraper calls this after publishing prices. Card routes are on-demand ISR
 * pages, so invalidating their route patterns marks cached entries stale and
 * the next visitor gets regenerated prices instead of waiting for the hour TTL.
 *
 * Protected by a shared secret when configured; otherwise only direct loopback
 * requests without proxy headers are accepted (the native VPS setup).
 */
function isAuthorized(request: NextRequest): boolean {
  const secret = process.env.INTERNAL_REVALIDATE_SECRET?.trim();
  if (secret) {
    const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const provided = request.headers.get("x-revalidate-secret") ?? bearer;
    return secret ? secretsMatch(secret, provided) : false;
  }
  const host = (request.headers.get("host") ?? new URL(request.url).host).split(":")[0].toLowerCase();
  // "web" is the compose service name; an external request through the tunnel
  // carries proxy headers and is rejected unless it presents the shared secret.
  const internalHost = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1" || host === "web";
  const proxied = request.headers.has("x-forwarded-for")
    || request.headers.has("x-real-ip")
    || request.headers.has("cf-connecting-ip");
  return internalHost && !proxied;
}

export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) {
    const configured = Boolean(process.env.INTERNAL_REVALIDATE_SECRET?.trim());
    return NextResponse.json(
      { ok: false, error: configured ? "unauthorized" : "revalidation secret not configured" },
      { status: configured ? 401 : 503 },
    );
  }
  for (const path of REVALIDATED_ON_DEMAND) revalidatePath(path, "page");
  return NextResponse.json({ ok: true, revalidated: REVALIDATED_ON_DEMAND });
}
