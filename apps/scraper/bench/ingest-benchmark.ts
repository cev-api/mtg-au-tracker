/**
 * Before/after ingestion benchmark.
 *
 * Runs the SAME workload through whichever implementation is in the repo it is
 * copied into, and measures what the database actually did: tuples written, WAL,
 * relation growth, temp bytes and wall clock. Both sides get an identical
 * schema-shaped database, an identical offer stream (same N, same 0/1/10/100%
 * change sets) and the same scraper/matcher doubles, so the only variable is the
 * implementation.
 *
 * The workload always observes every offer in the catalogue — i.e. it deliberately
 * gives the new implementation no scheduling advantage — so the numbers compare
 * publication cost like for like.
 *
 *   pnpm --filter @mtg-au/scraper bench:ingest <label> <small|large> <out.json>
 *
 * Points at an isolated database (DATABASE_URL), never production. Compare implementations by
 * copying this file into a checkout of the other revision and running it there; the numbers in
 * docs/scraper-performance.md §6.3 were produced that way.
 */
import { writeFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { db } from "../src/lib/db.js";
import { runStore } from "../src/stores/run-all.js";

const [label, scale, out] = process.argv.slice(2);
const sizes = scale === "large" ? [10_000, 100_000, 400_000] : [10_000];

class FixtureScraper {
  crawlComplete = true;
  constructor(private readonly rows: { printing: string; price: string; url: string }[]) {}
  async *scrapeAll() {
    for (const row of this.rows) {
      yield {
        rawName: row.printing,
        setCode: "tst",
        setName: "Test",
        collectorNumber: row.printing,
        price: row.price,
        priceType: "sell" as const,
        condition: "NM",
        isFoil: false,
        inStock: true,
        sourceUrl: row.url,
        sourceProductId: row.url,
      };
    }
  }
  async close() {}
}

const matcher = {
  match: (card: { rawName: string }) => ({ printingId: card.rawName, matchType: "exact" as const, confidence: 1 }),
} as never;

type Row = Record<string, unknown>;
const query = async <T extends Row = Row>(statement: ReturnType<typeof sql>): Promise<T[]> =>
  (await db.execute(statement)) as unknown as T[];

const lsnValue = (lsn: string) => {
  const [hi, lo] = lsn.split("/");
  return BigInt(`0x${hi}`) * 0x1_0000_0000n + BigInt(`0x${lo}`);
};

async function snapshot() {
  const [lsn] = await query<{ lsn: string }>(sql`SELECT pg_current_wal_lsn()::text AS lsn`);
  const [stats] = await query(sql`
    SELECT
      (SELECT coalesce(sum(n_tup_ins),0)::bigint FROM pg_stat_user_tables) AS ins,
      (SELECT coalesce(sum(n_tup_upd),0)::bigint FROM pg_stat_user_tables) AS upd,
      (SELECT coalesce(sum(n_tup_del),0)::bigint FROM pg_stat_user_tables) AS del,
      (SELECT coalesce(sum(pg_relation_size(relid)),0)::bigint FROM pg_stat_user_tables) AS heap,
      (SELECT coalesce(sum(pg_indexes_size(relid)),0)::bigint FROM pg_stat_user_tables) AS idx,
      (SELECT coalesce(max(temp_bytes),0)::bigint FROM pg_stat_database WHERE datname = current_database()) AS temp
  `);
  return { lsn: lsn.lsn, ...stats };
}

async function tables(): Promise<string[]> {
  const rows = await query<{ table_name: string }>(sql`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
  `);
  return rows.map((row) => row.table_name);
}

async function reset(cards: number) {
  const names = await tables();
  await db.execute(sql`TRUNCATE ${sql.raw(names.map((name) => `"${name}"`).join(", "))} CASCADE`);
  await db.execute(sql`INSERT INTO stores(id, name, base_url) VALUES ('a', 'Store A', 'https://a.test')`);
  await db.execute(sql`
    INSERT INTO cards(id, name, slug, type_line) SELECT 'c'||i, 'Card '||i, 'card-'||i, 'Artifact' FROM generate_series(1, ${cards}) i
  `);
  await db.execute(sql`
    INSERT INTO printings(id, card_id, set_code, set_name, language, collector_number, rarity, scryfall_uri)
    SELECT 'p'||i, 'c'||i, 'tst', 'Test', 'en', i::text, 'rare', 'https://scryfall.test/'||i FROM generate_series(1, ${cards}) i
  `);
  await db.execute(sql`ANALYZE`);
}

/**
 * Every offer is a distinct printing, so `n` observed offers are `n` distinct
 * offer slots and `changed` is exactly the number of slots whose price moved.
 *
 * The price must depend on the slot alone: if a repeated observation of one slot
 * carried a different price, the cheapest-variant dedupe would silently decide
 * which one wins and the nominal change set would not be the effective one.
 */
function offers(n: number, changed: number) {
  return Array.from({ length: n }, (_, index) => {
    const slot = index + 1;
    return {
      printing: `p${slot}`,
      price: slot <= changed ? "9.99" : (5 + (slot % 100) / 100).toFixed(2),
      url: `https://a.test/p${slot}`,
    };
  });
}

const TRACKED = ["store_prices", "offer_state", "offer_events", "price_history", "scrape_stage_offers", "scrape_stage_pages", "scrape_runs", "unmatched_cards"];

async function perTable() {
  const rows = await query<{ relname: string; ins: string; upd: string; del: string }>(sql`
    SELECT relname, n_tup_ins::text AS ins, n_tup_upd::text AS upd, n_tup_del::text AS del
    FROM pg_stat_user_tables WHERE relname IN ('store_prices','offer_state','offer_events','price_history','scrape_stage_offers','scrape_stage_pages','scrape_runs','unmatched_cards')
  `);
  const map: Record<string, { ins: number; upd: number; del: number }> = {};
  for (const name of TRACKED) map[name] = { ins: 0, upd: 0, del: 0 };
  for (const row of rows) map[row.relname] = { ins: Number(row.ins), upd: Number(row.upd), del: Number(row.del) };
  return map;
}

async function timeRun(n: number, changed: number, name: string) {
  const before = await snapshot();
  const beforeTables = await perTable();
  const started = performance.now();
  const health = await runStore("a", new FixtureScraper(offers(n, changed)) as never, matcher);
  const wallMs = Math.round(performance.now() - started);
  const after = await snapshot();
  const afterTables = await perTable();
  const writes: Record<string, { ins: number; upd: number; del: number }> = {};
  for (const name of TRACKED) {
    const delta = {
      ins: afterTables[name].ins - beforeTables[name].ins,
      upd: afterTables[name].upd - beforeTables[name].upd,
      del: afterTables[name].del - beforeTables[name].del,
    };
    if (delta.ins || delta.upd || delta.del) writes[name] = delta;
  }
  const [counts] = await query(sql`
    SELECT
      (SELECT count(*)::int FROM store_prices) AS stored,
      (SELECT count(*)::int FROM store_prices WHERE in_stock) AS in_stock,
      (SELECT count(*)::int FROM offer_events) AS events,
      (SELECT count(*)::int FROM price_history) AS history
  `);
  return {
    case: name,
    offersObserved: n,
    offersChanged: changed,
    wallMs,
    walBytes: Number(lsnValue(after.lsn) - lsnValue(before.lsn)),
    tuplesInserted: Number(after.ins) - Number(before.ins),
    tuplesUpdated: Number(after.upd) - Number(before.upd),
    tuplesDeleted: Number(after.del) - Number(before.del),
    tableBytesDelta: Number(after.heap) - Number(before.heap),
    indexBytesDelta: Number(after.idx) - Number(before.idx),
    tempBytes: Number(after.temp),
    matched: health.matched,
    affectedCards: health.affectedCardIds?.length ?? null,
    writes,
    ...counts,
  };
}

async function main() {
  const results: unknown[] = [];
  for (const n of sizes) {
    await reset(n);
    results.push(await timeRun(n, 0, "initial-fill"));
    results.push(await timeRun(n, 0, "unchanged-0pct"));
    results.push(await timeRun(n, Math.round(n * 0.01), "changed-1pct"));
    results.push(await timeRun(n, Math.round(n * 0.1), "changed-10pct"));
    results.push(await timeRun(n, n, "changed-100pct"));
  }
  writeFileSync(out, JSON.stringify({ label, scale, sizes, results }, null, 2));
  console.log(JSON.stringify({ label, runs: results.length }));
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});




