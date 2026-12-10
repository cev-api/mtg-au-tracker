/** Audit every stored source; --apply repairs only explicit, recognized SKU contradictions. */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { db, withStoreScrapeLock } from "../lib/db.js";
import { parseSkuData } from "./sku-parser.js";
import { refreshCardPrices } from "../market/refresh-card-aggregates.js";
import { rebuildCardListings } from "../market/card-listings.js";
import { refreshMarket } from "../market/refresh-market.js";

type RawOffer = { id: number; store_id: string; printing_id: string; condition: string | null;
  price_type: string; seller_id: string | null; url: string | null; source_metadata: { sku?: string; title?: string } | null } & Record<string, unknown>;
type Finding = { original: RawOffer; target: string | null; slug: string | null };

export async function auditStoredFinishes(apply = false, backupPath?: string) {
  if (apply && !backupPath) throw new Error("--apply requires an explicit backup path");
  const result = await db.transaction(async (tx) => {
    // Coordinate with each store publication, including single-store runs.
    const sources = await tx.execute<{ store_id: string; offers: number; sku_offers: number }>(sql`
      SELECT store_id,count(*)::int AS offers,count(*) FILTER(WHERE source_metadata->>'sku' IS NOT NULL)::int AS sku_offers
      FROM store_prices GROUP BY store_id ORDER BY store_id
    `);
    if (apply) for (const source of sources) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('offer-source'),hashtext(${source.store_id}))`);
    }
    // SQL is a broad prefilter only. The shared, anchored SKU parser verifies every finding.
    const candidates = await tx.execute<{ original: RawOffer; is_foil: boolean; finish: string; slug: string | null }>(sql`
      SELECT to_jsonb(sp) AS original,p.is_foil,p.finish,c.slug FROM store_prices sp
      JOIN printings p ON p.id=sp.printing_id JOIN cards c ON c.id=p.card_id
      WHERE (p.is_foil AND sp.source_metadata->>'sku' ~* '(^|-)(NF|NONFOIL|NON-FOIL)(-|$)|-N$')
        OR (NOT p.is_foil AND sp.source_metadata->>'sku' ~* '(^|-)(F|FO|FOIL|ETCHED)(-|$)')
        OR (p.finish <> 'etched' AND sp.source_metadata->>'sku' ~* '(^|-)ETCHED(-|$)')
    `);
    const findings: Finding[] = [];
    for (const row of candidates) {
      const sku = row.original.source_metadata?.sku ?? "";
      const parsed = parseSkuData(sku);
      if (parsed.isFoil === null) continue;
      const etched = /(?:^|-)ETCHED(?:-|$)/i.test(sku);
      if (parsed.isFoil === row.is_foil && (!etched || row.finish === "etched")) continue;
      const finish = parsed.isFoil ? (etched ? "etched" : "foil") : "nonfoil";
      const base = row.original.printing_id.split("_")[0];
      const targets = await tx.execute<{ id: string }>(sql`
        SELECT id FROM printings WHERE split_part(id,'_',1)=${base} AND finish=${finish}
      `);
      const title = String(row.original.source_metadata?.title ?? "");
      const saysFoil = /(?:Near Mint|Lightly Played|NM) (?:Etched )?Foil$/i.test(title) || /[\[(](?:Etched )?Foil[\])]/i.test(title);
      const saysNonfoil = /\bnon[ -]?foil\b/i.test(title);
      const conflict = parsed.isFoil ? saysNonfoil : saysFoil && !saysNonfoil;
      findings.push({ original: row.original, target: !conflict && targets.length === 1 ? targets[0].id : null, slug: row.slug });
    }
    const byStore: Record<string, number> = {};
    for (const f of findings) byStore[f.original.store_id] = (byStore[f.original.store_id] ?? 0) + 1;
    const summary = { applied: apply, sources: sources.length, sourcesWithSku: sources.filter((s) => s.sku_offers > 0).length,
      offers: sources.reduce((n,s) => n+s.offers,0), findings: findings.length, byStore,
      slugs: [...new Set(findings.map((f) => f.slug).filter((s): s is string => !!s))], coverage: sources };
    if (!apply || !findings.length) return summary;
    const originalIds = findings.map((f) => f.original.id);
    const targetIds = [...new Set(findings.map((f) => f.target).filter((s): s is string => !!s))];
    const textArray = (values: string[]) => sql`ARRAY[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`;
    const targetRows = targetIds.length ? await tx.execute(sql`
      SELECT * FROM store_prices WHERE printing_id=ANY(${textArray(targetIds)})
        AND store_id=ANY(${textArray(Object.keys(byStore))})
    `) : [];
    const stateBackup = await tx.execute(sql`
      SELECT * FROM offer_state WHERE store_id=ANY(${textArray(Object.keys(byStore))})
        AND printing_id=ANY(${textArray([...new Set(findings.map((f) => f.original.printing_id))])})
    `);
    // The recovery file is written before any mutation. Historical price/event tables are untouched.
    writeFileSync(backupPath!, JSON.stringify({ createdAt: new Date(), summary, findings, targetRows, stateBackup }, null, 2), { flag: "wx", mode: 0o600 });
    await tx.execute(sql`DELETE FROM store_prices WHERE id=ANY(ARRAY[${sql.join(originalIds.map((id) => sql`${id}`), sql`, `)}]::int[])`);
    for (const finding of findings) {
      const old = finding.original;
      // Retire the invalid classification without recording a sale, stock loss or disappearance event.
      await tx.execute(sql`UPDATE offer_state SET in_stock=false,availability='disappeared'
        WHERE store_id=${old.store_id} AND printing_id=${old.printing_id}
          AND condition IS NOT DISTINCT FROM ${old.condition} AND price_type=${old.price_type}
          AND seller_id IS NOT DISTINCT FROM ${old.seller_id}
          AND source_metadata->>'sku'=${old.source_metadata!.sku!}`);
      if (!finding.target) {
        await tx.execute(sql`INSERT INTO unmatched_cards(store_id,raw_name,raw_price,source_url)
          VALUES(${old.store_id},${`Finish audit: ${old.source_metadata!.sku}`},${String(old.price_aud)},${old.url})`);
        continue;
      }
      const corrected = { ...old, printing_id: finding.target };
      await tx.execute(sql`
        INSERT INTO store_prices SELECT * FROM jsonb_populate_record(NULL::store_prices,${JSON.stringify(corrected)}::jsonb)
        ON CONFLICT (printing_id,store_id,price_type,(COALESCE(condition,'')),(COALESCE(seller_id,'')))
        DO UPDATE SET price_aud=EXCLUDED.price_aud,shipping_aud=EXCLUDED.shipping_aud,
          seller_name=EXCLUDED.seller_name,in_stock=EXCLUDED.in_stock,url=EXCLUDED.url,scraped_at=EXCLUDED.scraped_at,
          inventory_quantity=EXCLUDED.inventory_quantity,original_price=EXCLUDED.original_price,source_metadata=EXCLUDED.source_metadata
        WHERE (EXCLUDED.in_stock AND NOT store_prices.in_stock)
          OR (EXCLUDED.in_stock=store_prices.in_stock AND EXCLUDED.price_aud::numeric < store_prices.price_aud::numeric)
      `);
    }
    return summary;
  });
  if (apply && result.findings) {
    await refreshCardPrices();
    await rebuildCardListings("finish-audit");
    await refreshMarket();
  }
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const apply = process.argv.includes("--apply");
  const backup = process.argv.find((s) => s.startsWith("--backup="))?.slice(9);
  const main = async () => console.log(JSON.stringify(await auditStoredFinishes(apply, backup)));
  (apply ? withStoreScrapeLock(main).then((acquired) => { if (!acquired) throw new Error("A store scrape is running; retry after it completes"); }) : main())
    .then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
}
