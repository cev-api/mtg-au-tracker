import { NextRequest, NextResponse } from "next/server";
import sql from "@/lib/db";
import { withApiGuard } from "@/lib/api-helpers";
import { createRateLimiter } from "@/lib/rate-limit";
import { MAX_BULK_CARDS, MAX_CARD_QTY, RATE_LIMIT_BULK_LOOKUP_PER_MINUTE } from "@/lib/config";
import { freshListing } from "@/lib/db/freshness";

const checkRateLimit = createRateLimiter(RATE_LIMIT_BULK_LOOKUP_PER_MINUTE, 60 * 1000);

// ── Types ─────────────────────────────────────────────────────────────────────

/** Structured card input — set+collector gives an exact Scryfall printing match */
export type BulkLookupInput = {
  name: string;
  setCode?: string;       // e.g. "drc"
  collectorNumber?: string; // e.g. "144"
  qty?: number;           // for display; buy list adds one item per line
};

export type BulkLookupResult = {
  inputName: string;
  qty: number;
  cardId: string | null;
  cardSlug: string | null;
  cardName: string | null;
  imageUri: string | null;
  cheapest: {
    printingId: string;
    setName: string;
    setCode: string;
    rarity: string;
    isFoil: boolean;
    storeId: string;
    storeName: string;
    priceAud: number;
    shippingAud: number | null;
    condition: string | null;
    url: string | null;
  } | null;
};

// ── Shared result row shape from DB ──────────────────────────────────────────

type ResultRow = {
  card_id: string;
  card_slug: string | null;
  card_name: string;
  image_uri: string | null;
  printing_id: string;
  set_name: string;
  set_code: string;
  rarity: string;
  is_foil: boolean;
  store_id: string;
  store_name: string;
  price_aud: string;
  shipping_aud: string | null;
  condition: string | null;
  url: string | null;
};

function rowToResult(inputName: string, qty: number, row: ResultRow): BulkLookupResult {
  return {
    inputName,
    qty,
    cardId: row.card_id,
    cardSlug: row.card_slug,
    cardName: row.card_name,
    imageUri: row.image_uri,
    cheapest: {
      printingId: row.printing_id,
      setName: row.set_name,
      setCode: row.set_code,
      rarity: row.rarity,
      isFoil: row.is_foil,
      storeId: row.store_id,
      storeName: row.store_name,
      priceAud: parseFloat(row.price_aud),
      shippingAud: row.shipping_aud ? parseFloat(row.shipping_aud) : null,
      condition: row.condition,
      url: row.url,
    },
  };
}

// ── Lookup helpers ────────────────────────────────────────────────────────────

/** Exact match via set code + collector number — the specific printing */
async function lookupBySetCollector(
  inputName: string,
  qty: number,
  setCode: string,
  collectorNumber: string,
  cardId: string | null,
): Promise<BulkLookupResult> {
  const rows = await sql<ResultRow[]>`
    SELECT
      c.id AS card_id,
      c.slug AS card_slug,
      c.name AS card_name,
      (
        SELECT p2.image_uri FROM printings p2
        WHERE p2.card_id = c.id AND p2.image_uri IS NOT NULL AND p2.is_foil = false
        ORDER BY p2.released_at DESC LIMIT 1
      ) AS image_uri,
      p.id AS printing_id,
      p.set_name,
      p.set_code,
      p.rarity,
      p.is_foil,
      s.id AS store_id,
      s.name AS store_name,
      sp.price_aud,
      sp.shipping_aud,
      sp.condition,
      sp.url
    FROM printings p
    JOIN cards c ON c.id = p.card_id
    JOIN card_listings sp ON sp.card_id = p.card_id AND sp.printing_id = p.id AND NOT sp.suppressed
      AND sp.in_stock = true
      AND sp.price_type = 'sell'
    JOIN stores s ON s.id = sp.store_id
    WHERE LOWER(p.set_code) = ${setCode.toLowerCase()}
      AND p.collector_number = ${collectorNumber}
    ORDER BY (${freshListing("sp")}) DESC, sp.price_aud::numeric ASC
    LIMIT 1
  `;

  if (rows.length > 0) return rowToResult(inputName, qty, rows[0]);

  // Specific printing has no price — fall back to cheapest of same card name
  return lookupByName(inputName, qty, cardId);
}

function missing(inputName: string, qty: number): BulkLookupResult {
  return { inputName, qty, cardId: null, cardSlug: null, cardName: null, imageUri: null, cheapest: null };
}

/** Only catalogue-resolved card IDs reach the listings query; names are never LIKE patterns. */
async function lookupByName(inputName: string, qty: number, cardId: string | null): Promise<BulkLookupResult> {
  if (!cardId) return missing(inputName, qty);
  const rows = await sql<ResultRow[]>`
    SELECT
      c.id AS card_id,
      c.slug AS card_slug,
      c.name AS card_name,
      (
        SELECT p2.image_uri FROM printings p2
        WHERE p2.card_id = c.id AND p2.image_uri IS NOT NULL AND p2.is_foil = false
        ORDER BY p2.released_at DESC LIMIT 1
      ) AS image_uri,
      p.id AS printing_id,
      p.set_name,
      p.set_code,
      p.rarity,
      p.is_foil,
      s.id AS store_id,
      s.name AS store_name,
      sp.price_aud,
      sp.shipping_aud,
      sp.condition,
      sp.url
    FROM cards c
    JOIN printings p ON p.card_id = c.id
    JOIN card_listings sp ON sp.card_id = p.card_id AND sp.printing_id = p.id AND NOT sp.suppressed
      AND sp.in_stock = true
      AND sp.price_type = 'sell'
    JOIN stores s ON s.id = sp.store_id
    WHERE c.id = ${cardId}
    ORDER BY (${freshListing("sp")}) DESC, sp.price_aud::numeric ASC
    LIMIT 1
  `;

  if (rows.length > 0) return rowToResult(inputName, qty, rows[0]);
  return missing(inputName, qty);
}

// ── Route handler ─────────────────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  return withApiGuard(request, checkRateLimit, "bulk-lookup", async (request) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    // Accept either { cards: BulkLookupInput[] } (new) or { names: string[] } (legacy)
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
    }
    const b = body as Record<string, unknown>;

    let raw: unknown[];
    if (Array.isArray(b.cards)) {
      raw = b.cards;
    } else if (Array.isArray(b.names)) {
      raw = b.names.map((name) => ({ name }));
    } else {
      return NextResponse.json({ error: "Expected { cards: BulkLookupInput[] }" }, { status: 400 });
    }

    if (raw.length > MAX_BULK_CARDS) {
      return NextResponse.json({ error: `At most ${MAX_BULK_CARDS} cards may be looked up at once` }, { status: 400 });
    }
    const text = (v: unknown, max: number): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
    const cards: BulkLookupInput[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return NextResponse.json({ error: "Each card must be an object" }, { status: 400 });
      const c = entry as Record<string, unknown>;
      if (!text(c.name, 300) || (c.setCode !== undefined && (typeof c.setCode !== "string" || !/^[a-z0-9]{1,12}$/i.test(c.setCode))) ||
          (c.collectorNumber !== undefined && !text(c.collectorNumber, 40)) ||
          (c.qty !== undefined && (typeof c.qty !== "number" || !Number.isSafeInteger(c.qty) || c.qty < 1))) {
        return NextResponse.json({ error: "Invalid card name, printing or quantity" }, { status: 400 });
      }
      cards.push({ name: c.name.trim().normalize("NFC"), setCode: c.setCode as string | undefined,
        collectorNumber: c.collectorNumber as string | undefined, qty: Math.min(c.qty as number ?? 1, MAX_CARD_QTY) });
    }

    if (cards.length === 0) {
      return NextResponse.json({ results: [] });
    }

    // Validate all names in one cheap local Scryfall-catalogue query before touching prices.
    const names = [...new Set(cards.map((c) => c.name.toLowerCase()))];
    const known = await sql<{ id: string; name: string }[]>`SELECT id, name FROM cards WHERE lower(name) = ANY(${names}::text[])`;
    const ids = new Map(known.map((c) => [c.name.toLowerCase(), c.id]));
    const key = (c: BulkLookupInput) => JSON.stringify([c.name.toLowerCase(), c.setCode?.toLowerCase() ?? "", c.collectorNumber ?? ""]);
    const jobs = [...new Map(cards.map((c) => [key(c), c])).values()];
    const found = new Map<string, BulkLookupResult>();
    let next = 0;
    // Keep room in the shared five-connection pool for ordinary page requests.
    await Promise.all(Array.from({ length: Math.min(2, jobs.length) }, async () => {
      while (next < jobs.length) {
        const card = jobs[next++];
        const cardId = ids.get(card.name.toLowerCase()) ?? null;
        const result = card.setCode && card.collectorNumber
          ? await lookupBySetCollector(card.name, 1, card.setCode, card.collectorNumber, cardId)
          : await lookupByName(card.name, 1, cardId);
        found.set(key(card), result);
      }
    }));
    const results = cards.map((card) => ({ ...found.get(key(card))!, inputName: card.name, qty: card.qty ?? 1 }));
    return NextResponse.json({ results });
  });
}
