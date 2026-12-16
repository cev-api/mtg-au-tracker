import { NextRequest, NextResponse } from "next/server";
import sql from "@/lib/db/client";
import { withApiGuard } from "@/lib/api-helpers";

const ICON_MAX_BYTES = 256 * 1024;
const PAGE_MAX_BYTES = 300 * 1024;
const ICON_TTL_MS = 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 60 * 60 * 1000;
const STORE_ID = /^[a-z0-9_]{1,64}$/;
const USER_AGENT = "MTGMarket/1.0 (+https://mtgmarket.net)";

type Icon = { type: string; body: ArrayBuffer };
const icons = new Map<string, { until: number; icon: Icon | null }>();
const pending = new Map<string, Promise<Icon | null>>();

/** Serve only recognized raster containers, never active SVG/XML or a claimed MIME type. */
function rasterType(body: ArrayBuffer): string | null {
  const bytes = Buffer.from(body);
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.length >= 6 && bytes.readUInt32LE(0) === 0x00010000 && bytes.readUInt16LE(4) > 0) return "image/x-icon";
  return null;
}

/**
 * Read at most `limit` bytes. The store page is truncated (its <head> is far inside the
 * first chunk); an icon that overflows the cap is rejected rather than served truncated.
 */
async function readLimited(response: Response, limit: number, truncate = false): Promise<ArrayBuffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      if (!truncate) return null;
      break;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(Math.min(total, limit));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, bytes.byteLength - offset);
    if (take <= 0) break;
    bytes.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return bytes.buffer as ArrayBuffer;
}

/** Shopify resizes theme assets in place; a fallback logo is displayed at 18px. */
function shrinkLogo(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.pathname.startsWith("/cdn/shop/")) {
      parsed.searchParams.set("width", "64");
      parsed.searchParams.set("height", "64");
      parsed.searchParams.set("crop", "center");
    }
    return parsed.href;
  } catch {
    return url;
  }
}

// Store-controlled HTML may only point to the registered origin or Shopify's CDN.
// Redirects are disabled: an allowed URL must not redirect the server to an internal host.
function allowedIconUrl(url: string, origin: URL): boolean {
  try {
    const candidate = new URL(url);
    return candidate.protocol === "https:" && !candidate.username && !candidate.password &&
      (candidate.origin === origin.origin || candidate.origin === "https://cdn.shopify.com");
  } catch { return false; }
}

async function fetchImage(url: string, origin: URL): Promise<Icon | null> {
  if (!allowedIconUrl(url, origin)) return null;
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { "User-Agent": USER_AGENT, Accept: "image/*" },
    });
    if (!response.ok) return null;
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!type || !["image/png", "image/jpeg", "image/gif", "image/webp", "image/x-icon", "image/vnd.microsoft.icon", "application/octet-stream"].includes(type)) {
      await response.body?.cancel();
      return null;
    }
    const body = await readLimited(response, ICON_MAX_BYTES);
    const detected = body && rasterType(body);
    return body && detected ? { type: detected, body } : null;
  } catch {
    return null;
  }
}

/**
 * Retailer icons. Shopify (and most stores) return 404 for /favicon.ico but declare the
 * real icon in the page <head>, so the home page is checked first, then the conventional
 * paths, then the store's registered logo. Page links are restricted to the store origin or Shopify CDN, and redirects are rejected.
 */
async function loadIcon(baseUrl: string, logoUrl: string | null): Promise<Icon | null> {
  const origin = new URL(baseUrl);
  if (origin.protocol !== "https:" || origin.username || origin.password) return null;
  const candidates: string[] = [];
  try {
    const page = await fetch(origin, {
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
    });
    if (page.ok) {
      const bytes = await readLimited(page, PAGE_MAX_BYTES, true);
      const html = bytes ? new TextDecoder().decode(bytes) : "";
      const links = [...html.matchAll(/<link\b[^>]*>/gi)]
        .map((match) => match[0])
        .filter((tag) => /\brel\s*=\s*["'][^"']*icon/i.test(tag));
      // The touch icon is usually the largest source available.
      links.sort((a, b) => Number(/apple-touch/i.test(b)) - Number(/apple-touch/i.test(a)));
      for (const tag of links) {
        const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
        if (href) candidates.push(new URL(href, page.url || origin).href);
      }
    }
  } catch {
    // Fall through to the conventional paths.
  }
  candidates.push(new URL("/apple-touch-icon.png", origin).href, new URL("/favicon.ico", origin).href);
  for (const url of candidates) {
    const icon = await fetchImage(url, origin);
    if (icon) return icon;
  }
  // Stores without a theme favicon still have their registered logo.
  return logoUrl && /^https?:\/\//i.test(logoUrl) ? fetchImage(shrinkLogo(logoUrl), origin) : null;
}

function iconFor(id: string, baseUrl: string, logoUrl: string | null): Promise<Icon | null> {
  const cached = icons.get(id);
  if (cached && cached.until > Date.now()) return Promise.resolve(cached.icon);
  const running = pending.get(id);
  if (running) return running;
  const load = loadIcon(baseUrl, logoUrl)
    .catch(() => null)
    .then((icon) => {
      icons.set(id, { until: Date.now() + (icon ? ICON_TTL_MS : MISS_TTL_MS), icon });
      return icon;
    })
    .finally(() => pending.delete(id));
  pending.set(id, load);
  return load;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // No IP limit: one product page can have dozens of offers, and the upstream work is
  // one cached fetch per store per day, restricted to registered storefronts.
  return withApiGuard(req, () => true, "store-icon", async () => {
    const { id } = await params;
    if (!STORE_ID.test(id)) return new NextResponse(null, { status: 404 });
    const rows = await sql`SELECT base_url, logo_url FROM stores WHERE id = ${id} LIMIT 1`;
    const store = rows[0] as { base_url?: string; logo_url?: string | null } | undefined;
    if (!store?.base_url) return new NextResponse(null, { status: 404 });
    const icon = await iconFor(id, store.base_url, store.logo_url ?? null);
    if (!icon) return new NextResponse(null, { status: 404, headers: { "Cache-Control": "public, max-age=3600" } });
    return new NextResponse(icon.body, {
      headers: {
        "Content-Type": icon.type,
        "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  });
}
