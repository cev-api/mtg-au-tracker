/** Optional real PostgreSQL-engine tests. Set MARKET_TEST_PGLITE_PATH to an installed
 * @electric-sql/pglite package for an isolated, disposable database; no server or product dependency. */
import {
  beforeAll,
  beforeEach,
  afterAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { sql } from "drizzle-orm";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import type { ScrapedCard } from "@mtg-au/shared";

const state = vi.hoisted(() => ({
  db: null as unknown,
  sql: null as unknown,
  lastQuery: "",
  lastParams: [] as unknown[],
  rankingQuery: "",
  rankingParams: [] as unknown[],
}));
vi.mock("../src/lib/db.js", async (original) => ({
  ...(await original<typeof import("../src/lib/db.js")>()),
  get db() {
    return state.db;
  },
}));
vi.mock("../../web/src/lib/db/client", () => {
  const sql = (...args: unknown[]) => typeof args[0] === "string"
    ? { strings: [`"${args[0].replaceAll('"', '""')}"`], values: [] }
    : (state.sql as (...args: unknown[]) => unknown)(...args);
  return { default: sql, sql };
});
vi.mock("next/cache", () => ({
  unstable_cache: (fn: unknown) => fn,
}));
const enabled = Boolean(process.env.MARKET_TEST_PGLITE_PATH);
type Engine = {
  exec: (s: string) => Promise<unknown>;
  query: <T>(s: string, args?: unknown[]) => Promise<{ rows: T[] }>;
  close: () => Promise<void>;
  transaction: <T>(fn: (tx: Engine) => Promise<T>) => Promise<T>;
};
let pg: Engine;
async function rows<T = Record<string, unknown>>(s: string, args?: unknown[]) {
  return (await pg.query<T>(s, args)).rows;
}
const card = (
  printing = "p1",
  fields: Partial<ScrapedCard> = {},
): ScrapedCard => ({
  rawName: printing,
  setCode: "tst",
  setName: "Test",
  collectorNumber: "1",
  price: "5.00",
  priceType: "sell",
  condition: "NM",
  isFoil: false,
  inStock: true,
  sourceUrl: `https://example.test/${printing}`,
  ...fields,
});
async function scrape(
  source: string,
  cards: ScrapedCard[],
  complete = true,
  fail: boolean | Error = false,
) {
  const { runStore } = await import("../src/stores/run-all.js");
  return runStore(
    source,
    {
      crawlComplete: complete,
      async *scrapeAll() {
        yield* cards;
        // A specific error lets a test choose the recoverable (transient) or the
        // systemic branch of the publication rules.
        if (fail) throw fail === true ? new Error("failed page") : fail;
      },
    } as never,
    {
      match: (card: ScrapedCard) => ({
        printingId: card.rawName,
        matchType: "exact",
        confidence: 1,
      }),
    } as never,
  );
}

type MatcherDouble = {
  match: (card: ScrapedCard) => { printingId: string | null; matchType: string; confidence: number };
  diagnose?: (card: ScrapedCard) => string;
};

/** Run a store with explicit incremental controls, for the reconciliation tests. */
async function scrapeFlexible(
  source: string,
  cards: ScrapedCard[],
  options: {
    matcher?: MatcherDouble;
    observations?: {
      pageKey: string; pageUrl: string; verified: boolean; offers: number;
      fingerprint: string | null; error?: string; retired?: boolean;
    }[];
    schedule?: boolean;
    complete?: boolean;
  } = {},
) {
  const { runStore } = await import("../src/stores/run-all.js");
  let pending = [...(options.observations ?? [])];
  return runStore(
    source,
    {
      crawlComplete: options.complete ?? true,
      pageSchedule: options.schedule
        ? {
            changedHours: 24, stableHours: 48, emptyHours: 168, maxAgeHours: 72,
            failureRetryMinutes: 30, restockHours: 48, demandHours: 24,
          }
        : null,
      pageObservations: pending,
      takePageObservations() {
        const observations = pending;
        pending = [];
        return observations;
      },
      async *scrapeAll() { yield* cards; },
    } as never,
    (options.matcher ?? {
      match: (card: ScrapedCard) => ({ printingId: card.rawName, matchType: "exact", confidence: 1 }),
    }) as never,
  );
}
const GAME_LOCKER_FELL_ID = "47aea8b8-07dc-4df9-977c-b662dd47e953";
const GAME_LOCKER_FELL_URL = `https://gamelocker.co/cards/magic-the-gathering/bloomburrow/fell/${GAME_LOCKER_FELL_ID}`;
const gameLockerFixture = (name: string) =>
  readFileSync(new URL(`../src/stores/fixtures/${name}`, import.meta.url), "utf8");

async function insertGameLockerPageState(url: string, due: "now" | "later") {
  await pg.query(
    `INSERT INTO source_page_state(store_id, page_key, page_url, classification, next_due_at,
       offer_count, last_verified_at, verifications)
     VALUES ('game_locker', $1, $1, 'stable', ${due === "now" ? "now()" : "now() + INTERVAL '2 days'"}, 1,
       now() - INTERVAL '1 hour', 1)`,
    [url],
  );
}

describe.skipIf(!enabled)("prospective market PostgreSQL integration", () => {
  beforeAll(async () => {
    const { PGlite } = createRequire(import.meta.url)(
      process.env.MARKET_TEST_PGLITE_PATH!,
    );
    pg = new PGlite() as Engine;
    type Fragment = {
      strings: TemplateStringsArray;
      values: unknown[];
      then: (
        resolve: (v: unknown) => unknown,
        reject: (e: unknown) => unknown,
      ) => Promise<unknown>;
    };
    state.sql = (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Fragment => ({
      strings,
      values,
      then: async (resolve, reject) => {
        const params: unknown[] = [];
        const compile = (f: Fragment): string =>
          f.strings.reduce((s, part, i) => {
            if (!i) return part;
            const v = f.values[i - 1];
            return (
              s +
              (v && typeof v === "object" && "strings" in v
                ? compile(v as Fragment)
                : (params.push(v), `$${params.length}`)) +
              part
            );
          }, "");
        try {
          const query = compile({ strings, values } as Fragment);
          state.lastQuery = query;
          state.lastParams = params;
          if (query.includes("WITH base AS")) {
            state.rankingQuery = query;
            state.rankingParams = params;
          }
          return resolve((await pg.query(query, params)).rows);
        } catch (e) {
          return reject(e);
        }
      },
    });
    const { drizzle } = await import("drizzle-orm/postgres-js");
    // Feed the production Drizzle driver a tiny postgres-js transport backed by the
    // isolated PostgreSQL engine. The optional package can live outside the workspace.
    const makeClient = (engine: Engine): object => ({
      options: { parsers: {}, serializers: {} },
      unsafe: (query: string, params: unknown[]) => {
        const result = engine
          .query<Record<string, unknown>>(query, params)
          .then((r) => r.rows);
        return Object.assign(result, {
          values: async () => (await result).map((r) => Object.values(r)),
        });
      },
      begin: async (fn: (client: object) => Promise<unknown>) =>
        engine.transaction((tx) => fn(makeClient(tx))),
      savepoint: async (fn: (client: object) => Promise<unknown>) => {
        await engine.exec("SAVEPOINT nested_drizzle");
        try {
          const result = await fn(makeClient(engine));
          await engine.exec("RELEASE SAVEPOINT nested_drizzle");
          return result;
        } catch (err) {
          await engine.exec("ROLLBACK TO SAVEPOINT nested_drizzle");
          throw err;
        }
      },
    });
    state.db = drizzle(makeClient(pg) as never);
    await pg.exec(`CREATE TABLE cards(id text PRIMARY KEY, name text, slug text, oracle_text text, type_line text,
      mana_cost text, legalities jsonb DEFAULT '{}', colors text[] DEFAULT '{}', color_identity text[] DEFAULT '{}',
      facets text[] DEFAULT '{}', primary_image_uri text, cheapest_price_aud numeric, cheapest_printing_id text, updated_at timestamp DEFAULT now(), in_stock_store_count int DEFAULT 0);
      CREATE TABLE printings(id text PRIMARY KEY, card_id text, set_code text, set_name text, language text DEFAULT 'en',
        collector_number text, rarity text, is_foil boolean DEFAULT false, finish text DEFAULT 'nonfoil',
        treatment text DEFAULT 'normal', released_at date DEFAULT '2020-01-01', image_uri text,
        flavor_name text, border_color text, frame_effects text[] DEFAULT '{}', promo_types text[] DEFAULT '{}');
      CREATE TABLE stores(id text PRIMARY KEY, name text, flat_shipping_aud text);
      CREATE TABLE store_prices(id serial PRIMARY KEY, printing_id text, store_id text, seller_id text, seller_name text,
        price_aud text NOT NULL, shipping_aud text, price_type text, condition text, in_stock boolean, url text,
        scraped_at timestamp DEFAULT now());
      CREATE UNIQUE INDEX store_prices_offer_key ON store_prices(printing_id,store_id,price_type,COALESCE(condition,''),COALESCE(seller_id,''));
      CREATE TABLE unmatched_cards(id serial PRIMARY KEY,store_id text,raw_name text,raw_set_name text,raw_price text,source_url text,scraped_at timestamp DEFAULT now());
      CREATE TABLE marketplace_sellers(marketplace_store_id text,seller_id text,seller_name text,linked_store_id text,link_evidence text,
        first_seen_at timestamp DEFAULT now(),last_seen_at timestamp DEFAULT now(),PRIMARY KEY(marketplace_store_id,seller_id));
      CREATE TABLE price_history(printing_id text,store_id text,price_type text,recorded_at date,price_aud text,
        UNIQUE(printing_id,store_id,price_type,recorded_at));
      CREATE TABLE sets(set_code text PRIMARY KEY,set_name text,set_type text,parent_set_code text);
      CREATE TABLE card_searches(card_id text,searched_at timestamp);
      CREATE TABLE card_listings(card_id text, retailer_key text, suppressed boolean);`);
    const migrations = [
      "0025_market_observations.sql",
      "0026_incremental_scraper.sql",
      "0027_durable_staging.sql",
      "0028_verified_empty.sql",
      "0031_source_cooldown.sql",
      "0033_messy_menace.sql",
      "0034_source_schedule_failures.sql",
      "0036_page_delist_reliability.sql",
    ].map((name) => readFileSync(new URL(`../drizzle/${name}`, import.meta.url), "utf8"));
    await (
      state.db as {
        transaction: (
          fn: (tx: {
            execute: (q: unknown) => Promise<unknown>;
          }) => Promise<void>,
        ) => Promise<void>;
      }
    ).transaction(async (tx) => {
      for (const statement of migrations.join("\n--> statement-breakpoint\n").split("--> statement-breakpoint")) {
        if (statement.trim()) await tx.execute(sql.raw(statement));
      }
    });
    await pg.exec(`
      DROP TABLE card_listings;
      CREATE TABLE card_listings AS SELECT 'c1'::text AS card_id, 'store:a'::text AS retailer_key, false AS suppressed, sp.* FROM store_prices sp
    `);
  }, 30000);
  beforeEach(async () => {
    await pg.exec(`TRUNCATE cards,printings,sets,stores,store_prices,unmatched_cards,marketplace_sellers,price_history,
      scrape_runs,offer_state,offer_events,market_daily,market_current,market_reports,market_index_basket,market_index_daily,discovery_prices,card_mechanics,card_listings,
      source_page_state,source_match_cache,source_schedule,scrape_stage_offers,scrape_stage_pages CASCADE;
      INSERT INTO cards(id,name,slug) VALUES('c1','Test card','test-card'),('c2','Second card','second-card');
      INSERT INTO printings(id,card_id,set_code,set_name,collector_number,rarity) VALUES
        ('p1','c1','tst','Test','1','rare'),('p2','c2','tst','Test','2','mythic'),('p3','c1','tst','Test','3','rare');
      INSERT INTO stores(id,name) VALUES('a','Store A'),('b','Store B'),('c','Store C'),('game_locker','Game Locker');`);
  });
  afterAll(async () => {
    await pg?.close();
  });
  it("audits every source and repairs explicit SKU finish contradictions with collision-safe backups", async () => {
    const { auditStoredFinishes } = await import("../src/stores/audit-finishes.js");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { randomUUID } = await import("node:crypto");
    const { readFileSync, rmSync } = await import("node:fs");
    await pg.exec(`INSERT INTO printings(id,card_id,set_code,set_name,collector_number,rarity,is_foil,finish)
      VALUES('p1_foil','c1','tst','Test','1','rare',true,'foil');`);
    await scrape("a", [card("p1", { price: "5.00", sourceSku: "TST-1-EN-NF-1" }),
      card("p1_foil", { price: "3.50", sourceSku: "MTG-23209-NF-0" })]);
    await scrape("b", [card("p1", { price: "8.00", sourceSku: "TST-1-EN-FO-1" })]);
    const report = await auditStoredFinishes();
    expect(report.findings).toBe(2);
    expect(report.byStore).toEqual({ a: 1, b: 1 });
    expect((await rows("SELECT count(*)::int AS n FROM store_prices"))[0].n).toBe(3);
    const backup = join(tmpdir(), `mtg-finish-${randomUUID()}.json`);
    try {
      const repaired = await auditStoredFinishes(true, backup);
      expect(repaired.findings).toBe(2);
      expect(JSON.parse(readFileSync(backup, "utf8")).findings).toHaveLength(2);
      expect(await rows("SELECT store_id,printing_id,price_aud FROM store_prices ORDER BY store_id")).toEqual([
        { store_id: "a", printing_id: "p1", price_aud: "3.50" },
        { store_id: "b", printing_id: "p1_foil", price_aud: "8.00" },
      ]);
      expect((await auditStoredFinishes()).findings).toBe(0);
      expect(await rows("SELECT * FROM offer_events WHERE event_type IN ('disappeared','out_of_stock')")).toHaveLength(0);
    } finally { rmSync(backup, { force: true }); }
  });
  it("initializes rules and current statistics from an existing installation without any scrape", async () => {
    await pg.exec(`UPDATE cards SET oracle_text='At the beginning of your upkeep, create a 1/1 white Spirit creature token with flying.',mana_cost='{2}{G}';
      INSERT INTO store_prices(printing_id,store_id,price_aud,price_type,condition,in_stock,url)
        VALUES('p1','a','4.00','sell','NM',true,'https://a.test/card'),('p1','b','6.00','sell','NM',true,'https://b.test/card'),('p1','c','8.00','sell','NM',true,'https://c.test/card');
      INSERT INTO card_listings SELECT 'c1','store:'||store_id,false,sp.* FROM store_prices sp;`);
    const { findSimilar } = await import("../../web/src/lib/db/similar.js");
    const filters = {
      mode: "all" as const,
      ability: null,
      mechanic: "",
      identity: ["*"],
      format: "",
      type: "",
      rarity: "",
      maxPrice: null,
      maxMana: null,
      stock: false,
      sort: "",
    };
    expect((await findSimilar("c1", filters))?.ready).toBe(false);
    const { initializeDiscovery } =
      await import("../src/market/initialize-discovery.js");
    await initializeDiscovery();
    const initialized = await rows(
      "SELECT updated_at FROM market_reports WHERE kind='initialization' ORDER BY key",
    );
    await initializeDiscovery();
    expect(
      await rows(
        "SELECT updated_at FROM market_reports WHERE kind='initialization' ORDER BY key",
      ),
    ).toEqual(initialized);
    const found = await findSimilar("c1", filters);
    expect(found?.ready).toBe(true);
    expect(
      (await findSimilar("c1", { ...filters, maxMana: 3 }))?.results,
    ).toHaveLength(1);
    expect(
      (await findSimilar("c1", { ...filters, maxMana: 2 }))?.results,
    ).toHaveLength(0);
    expect(found?.results.map((c) => c.id)).toEqual(["c2"]);
    const [current] = await rows(
      "SELECT min_price::text,median_price::text,retailers,metrics->>'coverage' AS coverage FROM market_current",
    );
    expect(current).toMatchObject({
      min_price: "4.00",
      retailers: 3,
      coverage: "current_only",
    });
    expect(Number(current.median_price)).toBe(6);
    for (const table of [
      "scrape_runs",
      "offer_state",
      "offer_events",
      "market_daily",
    ])
      expect(await rows(`SELECT * FROM ${table}`)).toHaveLength(0);
    const { getStatistics } = await import("../../web/src/lib/db/stats.js");
    expect(
      await getStatistics({
        metric: "discount",
        days: 7,
        min: 1,
        max: null,
        retailers: 1,
        set: "",
        rarity: "",
        color: "",
        format: "",
        finish: "",
        treatment: "",
        condition: "NM",
        language: "en",
      }),
    ).toHaveLength(1);
  });
  it("records initial observations once and retains NULL quantity and supplied shipping", async () => {
    await scrape("a", [card("p1", { shippingCost: "0.00" })]);
    await scrape("a", [card("p1", { shippingCost: "0.00" })]);
    expect(await rows("SELECT event_type FROM offer_events")).toEqual([
      { event_type: "initial" },
    ]);
    const [offer] = await rows(
      "SELECT inventory_quantity,shipping::text,first_seen_at <= last_seen_at AS chronological FROM offer_state",
    );
    expect(offer).toMatchObject({
      inventory_quantity: null,
      shipping: "0.00",
      chronological: true,
    });
  });
  it("distinguishes price, quantity, explicit stock loss, restock and disappearance/reappearance", async () => {
    await scrape("a", [card("p1", { inventoryQuantity: 3 }), card("p2")]);
    await scrape("a", [
      card("p1", { price: "6.00", inventoryQuantity: 2, inStock: false }),
      card("p2"),
    ]);
    await scrape("a", [
      card("p1", { price: "4.00", inventoryQuantity: 2 }),
      card("p2"),
    ]);
    await scrape("a", [card("p2")]);
    await scrape("a", [card("p1"), card("p2")]);
    const events = (
      await rows<{ event_type: string }>("SELECT event_type FROM offer_events")
    ).map((r) => r.event_type);
    for (const e of [
      "price_increased",
      "price_decreased",
      "quantity_changed",
      "out_of_stock",
      "restocked",
      "disappeared",
      "reappeared",
    ])
      expect(events).toContain(e);
  });
  it("incomplete crawls retain unseen stock, and a recoverable failure publishes what it retrieved", async () => {
    await scrape("a", [card(), card("p2")]);
    await scrape("a", [card("p2")], false);
    expect(
      await rows("SELECT availability FROM offer_state WHERE printing_id='p1'"),
    ).toEqual([{ availability: "in_stock" }]);

    // The crawl dies on a dropped connection after yielding one offer. That is a
    // retrieval failure, so the offer it did fetch is published and nothing is
    // inferred about what it did not reach.
    const health = await scrape("a", [card("p1", { price: "50.00" })], true,
      // A dropped connection is what BaseScraper classifies as transient.
      Object.assign(new TypeError("fetch failed"), { name: "TypeError" }));
    expect(health.issue).toBe("partial");
    expect(
      await rows("SELECT printing_id,price_aud,in_stock FROM store_prices ORDER BY printing_id"),
    ).toEqual([
      // p1 re-observed at 50.00; p2 was not reached, so it keeps its previous state.
      { printing_id: "p1", price_aud: "50.00", in_stock: true },
      { printing_id: "p2", price_aud: "5.00", in_stock: true },
    ]);
    // The observed price move is real, so it is recorded; what must not happen is a
    // disappearance event for an offer the failed crawl never reached.
    expect(
      await rows("SELECT event_type FROM offer_events WHERE event_type <> 'initial'"),
    ).toEqual([{ event_type: "price_increased" }]);
    expect(
      await rows("SELECT printing_id FROM offer_events WHERE event_type IN ('disappeared','out_of_stock')"),
    ).toEqual([]);
    expect(
      (
        await rows(
          "SELECT status,published,crawl_complete FROM scrape_runs ORDER BY started_at DESC LIMIT 1",
        )
      )[0],
    ).toMatchObject({ status: "partial", published: true, crawl_complete: false });
  });

  it("discards a systemic crawl failure and keeps last-known-good inventory", async () => {
    await scrape("a", [card("p1", { price: "5.00" })]);
    const before = await rows("SELECT printing_id,price_aud,in_stock FROM store_prices");
    const events = await rows("SELECT event_type,offer_key FROM offer_events ORDER BY offer_key");

    // A parser/contract error is not evidence about stock: it means we do not know
    // what the body was. Publishing it could replace a good catalogue with a
    // mis-parsed one, so the run is discarded and the previous rows stand.
    await expect(
      scrape("a", [card("p1", { price: "99.00" })], true, new TypeError("cannot read itemName of undefined")),
    ).rejects.toThrow("cannot read itemName");

    expect(await rows("SELECT printing_id,price_aud,in_stock FROM store_prices")).toEqual(before);
    expect(await rows("SELECT event_type,offer_key FROM offer_events ORDER BY offer_key")).toEqual(events);
    // The stage is gone and the run is marked failed, not left pending for recovery.
    expect(await rows("SELECT count(*)::int AS n FROM scrape_stage_offers")).toEqual([{ n: 0 }]);
    const [run] = await rows<{ status: string; published: boolean }>(
      "SELECT status,published FROM scrape_runs ORDER BY started_at DESC LIMIT 1",
    );
    expect(run).toMatchObject({ status: "failed", published: false });
  });
  it("supersedes a corrected placement instead of retaining it as out of stock", async () => {
    await pg.exec(`INSERT INTO printings(id,card_id,set_code,set_name,collector_number,rarity) VALUES
      ('lgn_foil','c1','lgn','Legions','1','rare'), ('dmr_foil','c1','dmr','Remastered','1','rare'),
      ('other','c2','tst','Test','2','rare')`);
    await scrape("a", [
      card("lgn_foil", { sourceUrl: "https://example.test/product", sourceVariantId: "v1" }),
      card("other", { sourceUrl: "https://example.test/other", sourceVariantId: "v2" }),
    ]);
    await scrape("a", [
      card("dmr_foil", { sourceUrl: "https://example.test/product?variant=v1", sourceVariantId: "v1" }),
    ]);
    expect(
      await rows("SELECT printing_id, in_stock FROM store_prices ORDER BY printing_id"),
    ).toEqual([
      { printing_id: "dmr_foil", in_stock: true },
      { printing_id: "other", in_stock: false },
    ]);
  });
  it("keeps sellers and conditions distinct, and chooses the cheapest in-stock legacy observation", async () => {
    await scrape("game_locker", [
      card("p1", { sellerId: "s1", sellerName: "One", price: "9.00" }),
      card("p1", { sellerId: "s2", sellerName: "Two", price: "4.00" }),
      card("p1", {
        sellerId: "s2",
        sellerName: "Two",
        condition: "LP",
        price: "2.00",
      }),
      card("p1", {
        sellerId: "s3",
        sellerName: "Three",
        price: "1.00",
        inStock: false,
      }),
    ]);
    expect(await rows("SELECT * FROM offer_state")).toHaveLength(4);
    expect(await rows("SELECT price_aud FROM price_history")).toEqual([
      { price_aud: "2.00" },
    ]);
    await scrape("game_locker", [
      card("p1", { sellerId: "s2", sellerName: "Two", price: "3.00" }),
    ]);
    expect(await rows("SELECT price_aud FROM price_history")).toEqual([
      { price_aud: "2.00" },
    ]);
  });
  it("selects an in-stock minimum across ingestion batch boundaries", async () => {
    const offers = Array.from({ length: 500 }, () =>
      card("p1", { price: "9.00", inStock: false }),
    );
    offers.push(
      card("p1", { price: "4.00" }),
      card("p1", { price: "2.00", inStock: false }),
    );
    await scrape("a", offers);
    expect(await rows("SELECT price_aud,in_stock FROM store_prices")).toEqual([
      { price_aud: "4.00", in_stock: true },
    ]);
    expect(await rows("SELECT price_aud FROM price_history")).toEqual([
      { price_aud: "4.00" },
    ]);
    await scrape("a", offers);
    expect(await rows("SELECT event_type FROM offer_events")).toEqual([
      { event_type: "initial" },
    ]);
  });
  it("retains individual source variants while publishing one comparable retailer offer", async () => {
    await scrape("a", [
      card("p1", { sourceVariantId: "v1", price: "5.00" }),
      card("p1", { sourceVariantId: "v2", price: "4.00" }),
    ]);
    expect(await rows("SELECT * FROM offer_state")).toHaveLength(2);
    expect(await rows("SELECT price_aud FROM store_prices")).toEqual([
      { price_aud: "4.00" },
    ]);
    await scrape("a", [card("p1", { sourceVariantId: "v1", price: "6.00" })]);
    expect(
      await rows(
        "SELECT event_type FROM offer_events WHERE event_type='disappeared'",
      ),
    ).toHaveLength(1);
    // Same URL with a different variant must not hide a missing known source ID.
    expect(await rows("SELECT price_aud FROM store_prices")).toEqual([
      { price_aud: "6.00" },
    ]);
    expect(
      await rows(
        "SELECT event_type FROM offer_events WHERE event_type='price_increased'",
      ),
    ).toHaveLength(1);
  });
  it("counts linked channels once while using the lowest channel price for the median", async () => {
    await scrape("a", [card("p1", { price: "1.00" })]);
    await scrape("b", [card("p1", { price: "3.00" })]);
    await scrape("c", [card("p1", { price: "9.00" })]);
    await scrape("game_locker", [
      card("p1", { sellerId: "s1", sellerName: "A", price: "0.50" }),
    ]);
    await pg.exec("UPDATE marketplace_sellers SET linked_store_id='a'");
    const { refreshMarket } = await import("../src/market/refresh-market.js");
    await refreshMarket();
    const [m] = await rows(
      "SELECT retailers,min_price::text,median_price::text FROM market_current",
    );
    expect(m.retailers).toBe(3);
    expect(Number(m.min_price)).toBe(0.5);
    expect(Number(m.median_price)).toBe(3);
    await refreshMarket();
    expect(await rows("SELECT * FROM market_daily")).toHaveLength(1);
    const sets = await rows<{
      payload: { available: number; total: number; cost: number };
    }>("SELECT payload FROM market_reports WHERE kind='sets'");
    expect(sets[0].payload).toMatchObject({ available: 1, total: 3, cost: 0.5 });
  });
  it("excludes stale/partial sources and suppresses changed-cohort historical comparisons", async () => {
    await scrape("a", [card()]);
    const { refreshMarket } = await import("../src/market/refresh-market.js");
    await refreshMarket();
    await pg.exec("UPDATE market_daily SET recorded_at=recorded_at-7");
    await scrape("b", [card()]);
    await refreshMarket();
    expect(
      (
        await rows<{ metrics: { days: unknown } }>(
          "SELECT metrics FROM market_current",
        )
      )[0].metrics.days,
    ).toEqual({});
    await scrape("a", [card()], false);
    await pg.exec(
      "UPDATE scrape_runs SET completed_at=now()-interval '4 days' WHERE store_id='b'",
    );
    await refreshMarket();
    expect(await rows("SELECT * FROM market_current")).toHaveLength(0);
  });
  it("keeps per-printing history when an unrelated retailer joins or fails", async () => {
    await scrape("a", [card("p1")]);
    const { refreshMarket } = await import("../src/market/refresh-market.js");
    await refreshMarket();
    await pg.exec("UPDATE market_daily SET recorded_at=recorded_at-1");
    await scrape("a", [card("p1", { price: "6.00" })]);
    await scrape("b", [card("p2")]);
    await refreshMarket();
    const [first] = await rows<{ metrics: { days: Record<string, { price: number }> } }>(
      "SELECT metrics FROM market_current WHERE printing_id='p1'",
    );
    expect(first.metrics.days["1"].price).toBe(5);
    await scrape("b", [card("p2")], false);
    await refreshMarket();
    const [second] = await rows<{ metrics: { days: Record<string, { price: number }> } }>(
      "SELECT metrics FROM market_current WHERE printing_id='p1'",
    );
    expect(second.metrics.days["1"].price).toBe(5);
  });
  it("ranks actual retailer cuts and increases without a week of daily snapshots", async () => {
    const { refreshMarket } = await import("../src/market/refresh-market.js");
    const { getStatistics } = await import("../../web/src/lib/db/stats.js");
    const filters = { metric: "retailer_down" as const, days: 7, min: 1, max: null,
      retailers: 1, set: "", rarity: "", color: "", format: "", finish: "",
      treatment: "", condition: "NM", language: "en" };
    await scrape("a", [card("p1", { price: "10.00" })]);
    await scrape("b", [card("p1", { price: "2.00" })]);
    await scrape("a", [card("p1", { price: "8.00" })]);
    await refreshMarket();
    const [cut] = await getStatistics(filters);
    expect(cut.retailer_key).toBe("store:a");
    expect(Number(cut.reference)).toBe(10);
    expect(Number(cut.current)).toBe(8);
    expect(Number(cut.delta)).toBe(-2);
    expect(Number(cut.percent)).toBe(-20);
    expect(await getStatistics({ ...filters, minChange: 3 })).toHaveLength(0);
    expect(await getStatistics({ ...filters, max: 7 })).toHaveLength(0);
    expect(await getStatistics({ ...filters, language: "ja" })).toHaveLength(0);
    expect(new Date(cut.changed_at!).getTime()).not.toBeNaN();
    expect(await getStatistics({ ...filters, metric: "retailer_up" })).toHaveLength(0);
    // A recovery back to the starting price is not a net increase or a current cut.
    await scrape("a", [card("p1", { price: "10.00" })]);
    await refreshMarket();
    expect(await getStatistics(filters)).toHaveLength(0);
    expect(await getStatistics({ ...filters, metric: "retailer_up" })).toHaveLength(0);
    await scrape("a", [card("p1", { price: "12.00" })]);
    await refreshMarket();
    const [rise] = await getStatistics({ ...filters, metric: "retailer_up" });
    expect(Number(rise.reference)).toBe(10);
    expect(Number(rise.percent)).toBe(20);
    // An out-of-stock price change is not an available discount.
    await scrape("a", [card("p1", { price: "7.00", inStock: false })]);
    await refreshMarket();
    expect(await getStatistics(filters)).toHaveLength(0);
  });
  it("does not reinterpret legacy global cohorts as per-printing history", async () => {
    await scrape("a", [card()]);
    const { refreshMarket } = await import("../src/market/refresh-market.js");
    await refreshMarket();
    await pg.exec("UPDATE market_daily SET recorded_at=recorded_at-1,cohort='legacy-global-hash'");
    await refreshMarket();
    const [row] = await rows<{ metrics: { days: object } }>("SELECT metrics FROM market_current");
    expect(row.metrics.days).toEqual({});
  });
  it("groups parent releases without dropping unavailable printings from coverage", async () => {
    await pg.exec(`INSERT INTO sets VALUES('tst','Test','expansion',NULL),('child','Commander','commander','tst'),('promo','Promos','promo','child');
      INSERT INTO printings(id,card_id,set_code,set_name,collector_number,rarity) VALUES
      ('child','c1','child','Commander','1','rare'),('promo','c2','promo','Promos','1','rare');`);
    await scrape("a", [card()]);
    const { refreshMarket } = await import("../src/market/refresh-market.js");
    await refreshMarket();
    const [family] = await rows<{
      payload: { total: number; available: number; cost: number };
    }>(
      "SELECT payload FROM market_reports WHERE kind='set_families' AND key='tst:nonfoil:normal:en'",
    );
    expect(family.payload).toMatchObject({ total: 5, available: 1, cost: 5 });
  });
  it("uses the same physical set basket at both comparison dates", async () => {
    await scrape("a", [card()]);
    const { refreshMarket } = await import("../src/market/refresh-market.js");
    await refreshMarket();
    await pg.exec("UPDATE market_daily SET recorded_at=recorded_at-7");
    await scrape("a", [card(), card("p2", { price: "100.00" })]);
    await refreshMarket();
    const [report] = await rows<{ payload: Record<string, number> }>(
      "SELECT payload FROM market_reports WHERE kind='sets'",
    );
    expect(report.payload.cost).toBe(105);
    expect(report.payload.change_7).toBe(0);
    expect(report.payload.basket_7).toBe(1);
  });
  it("publishes only thresholded search activity and supports trend, scarcity and deal views", async () => {
    for (const [source, price] of [
      ["a", "4.00"],
      ["b", "6.00"],
      ["c", "8.00"],
    ])
      await scrape(source, [card("p1", { price })]);
    await pg.exec(`INSERT INTO card_searches SELECT 'c1',now() FROM generate_series(1,10);
      INSERT INTO card_searches SELECT 'c1',now()-interval '8 days' FROM generate_series(1,10);
      INSERT INTO card_searches SELECT 'c2',now() FROM generate_series(1,2);`);
    const { refreshMarket } = await import("../src/market/refresh-market.js");
    await refreshMarket();
    const { getSearchActivity } =
      await import("../../web/src/lib/db/stats-searches.js");
    for (const mode of ["popular", "trending", "limited", "deals"]) {
      const results = await getSearchActivity(mode);
      expect(results.map((r) => r.id)).toEqual(["c1"]);
      expect(results[0]).toMatchObject({
        count: 20,
        recent: 10,
        previous: 10,
        retailers: 3,
      });
      expect(results[0]).not.toHaveProperty("query");
    }
  });
  it("executes every customer ranking against precomputed data and computes money changes exactly", async () => {
    const { getStatistics, STATISTICS } =
      await import("../../web/src/lib/db/stats.js");
    await pg.exec(`INSERT INTO market_current(printing_id,condition,price_type,min_price,median_price,max_price,retailers,metrics)
      VALUES ('p1','NM','sell',4,6,9,3,'{"samples":8,"low":5,"high":10,"volatility":0.2,"days":{"7":{"price":8,"retailers":4}}}');`);
    const filters = {
      metric: "down" as const,
      days: 7,
      min: 1,
      max: null,
      retailers: 1,
      set: "",
      rarity: "",
      color: "",
      format: "",
      finish: "",
      treatment: "",
      condition: "NM",
      language: "en",
    };
    const [r] = await getStatistics(filters);
    expect(Number(r.percent)).toBe(-50);
    expect(Number(r.delta)).toBe(-4);
    for (const metric of Object.keys(STATISTICS))
      await getStatistics({
        ...filters,
        metric: metric as keyof typeof STATISTICS,
      });
    await pg.exec(`INSERT INTO market_current(printing_id,condition,price_type,min_price,median_price,max_price,retailers,metrics)
      VALUES ('p2','NM','sell',0.04,0.08,0.09,4,'{"samples":8,"days":{"7":{"price":0.02,"retailers":4}}}');`);
    expect(await getStatistics({ ...filters, metric: "up" })).toHaveLength(0);
    expect(
      (await getStatistics({ ...filters, metric: "discount" })).map(
        (r) => r.printing_id,
      ),
    ).toEqual(["p1"]);
  });
  it("matches foils to the exact physical nonfoil counterpart and excludes stale statistics", async () => {
    const { getStatistics } = await import("../../web/src/lib/db/stats.js");
    await pg.exec(`INSERT INTO printings(id,card_id,set_code,set_name,collector_number,rarity,finish) VALUES ('p1_foil','c1','tst','Test','1','rare','foil');
      INSERT INTO market_current(printing_id,condition,price_type,min_price,median_price,max_price,retailers,metrics) VALUES
        ('p1','NM','sell',5,5,5,3,'{}'),('p1_foil','NM','sell',4,4,4,3,'{}'),('p3','NM','sell',1,1,1,3,'{}');`);
    const filters = {
      metric: "foil_cheaper" as const,
      days: 7,
      min: 1,
      max: null,
      retailers: 1,
      set: "",
      rarity: "",
      color: "",
      format: "",
      finish: "",
      treatment: "",
      condition: "NM",
      language: "en",
    };
    const [r] = await getStatistics(filters);
    expect(Number(r.comparison)).toBe(5);
    await pg.exec(
      "UPDATE market_current SET updated_at=now()-interval '2 days'",
    );
    expect(await getStatistics(filters)).toHaveLength(0);
  });
  it("refreshes mechanical features incrementally and retrieves oracle-grouped mechanical matches", async () => {
    const { refreshMechanics } =
      await import("../src/scryfall/refresh-mechanics.js");
    await pg.exec(`UPDATE cards SET oracle_text='At the beginning of your upkeep, create a 1/1 white Spirit creature token with flying.';
      UPDATE cards SET oracle_text=oracle_text || ' You lose 1 life.' WHERE id='c1';`);
    await refreshMechanics();
    const before = await rows(
      "SELECT updated_at FROM card_mechanics ORDER BY card_id",
    );
    await refreshMechanics();
    expect(
      await rows("SELECT updated_at FROM card_mechanics ORDER BY card_id"),
    ).toEqual(before);
    const { findSimilar } = await import("../../web/src/lib/db/similar.js");
    const data = await findSimilar("c1", {
      mode: "all",
      ability: null,
      mechanic: "",
      identity: ["*"],
      format: "",
      type: "",
      rarity: "",
      maxPrice: null,
      maxMana: null,
      stock: false,
      sort: "",
    });
    expect(data?.results.map((r) => r.id)).toEqual(["c2"]);
    expect(data?.results[0].reasons).toContain("creature tokens");
    expect(data?.results[0].tile).toBeNull();
    await scrape("a", [card("p2")]);
    const { refreshMarket } = await import("../src/market/refresh-market.js");
    await refreshMarket();
    await pg.exec(
      `INSERT INTO card_listings SELECT p.card_id,'store:a',false,sp.* FROM store_prices sp JOIN printings p ON p.id=sp.printing_id`,
    );
    const stocked = await findSimilar("c1", {
      mode: "all",
      ability: null,
      mechanic: "",
      identity: ["*"],
      format: "",
      type: "",
      rarity: "",
      maxPrice: null,
      maxMana: null,
      stock: true,
      sort: "price",
    });
    expect(stocked?.results[0].tile?.printing_id).toBe("p2");
    expect(stocked?.results[0].retailers).toBe(1);
    const cheap = await findSimilar("c1", {
      mode: "all",
      ability: null,
      mechanic: "",
      identity: ["*"],
      format: "",
      type: "",
      rarity: "",
      maxPrice: 4,
      maxMana: null,
      stock: true,
      sort: "price",
    });
    expect(cheap?.results).toHaveLength(0);
  });
  it("benchmarks bounded rollups and records representative query plans", async () => {
    await pg.exec(`INSERT INTO stores(id,name) SELECT 'bench-'||i,'Benchmark '||i FROM generate_series(1,8) i;
      INSERT INTO scrape_runs(id,store_id,status,crawl_complete,published,reliable,completed_at)
        SELECT 'run-'||i,'bench-'||i,'success',true,true,true,now() FROM generate_series(1,8) i;
      INSERT INTO cards(id,name,slug) SELECT 'bench-card-'||i,'Benchmark Card '||i,'bench-card-'||i FROM generate_series(1,30000) i;
      INSERT INTO printings(id,card_id,set_code,set_name,collector_number,rarity)
        SELECT 'bench-print-'||i,'bench-card-'||((i+3)/4),'bench','Benchmark',i::text,'rare' FROM generate_series(1,2000) i;
      INSERT INTO offer_state(offer_key,store_id,printing_id,price_type,condition,price,in_stock,availability,
        first_seen_at,last_seen_at,run_id,retailer_key)
        SELECT md5(i::text||':'||j),'bench-'||j,'bench-print-'||i,'sell','NM',1+j,true,'in_stock',now(),now(),'run-'||j,'store:bench-'||j
        FROM generate_series(1,2000) i CROSS JOIN generate_series(1,8) j;
      INSERT INTO offer_events(run_id,offer_key,store_id,printing_id,retailer_key,condition,price_type,event_type,old_value,new_value)
        SELECT run_id,offer_key,store_id,printing_id,retailer_key,condition,price_type,'price_decreased',to_jsonb(price+1),to_jsonb(price)
        FROM offer_state ORDER BY offer_key LIMIT 4000;
      INSERT INTO card_mechanics(card_id,version,source_text,tags,abilities)
        SELECT 'bench-card-'||i,1,'test',CASE WHEN i%100=0 THEN ARRAY['effect:creature tokens'] ELSE ARRAY['effect:draw cards'] END,'[]'::jsonb
        FROM generate_series(1,30000) i; SELECT gin_clean_pending_list('card_mechanics_tags_idx'::regclass); ANALYZE card_mechanics;`);
    const { refreshMarket } = await import("../src/market/refresh-market.js");
    const started = performance.now();
    await refreshMarket();
    const initial = performance.now() - started;
    await pg.exec(`INSERT INTO market_daily SELECT printing_id,condition,price_type,recorded_at-i,min_price,median_price,max_price,
      retailers,cohort,updated_at FROM market_daily CROSS JOIN generate_series(1,13) i;`);
    const resumed = performance.now();
    await refreshMarket();
    const history = performance.now() - resumed;
    expect(await rows("SELECT * FROM market_index_basket")).toHaveLength(500);
    const { getStatistics } = await import("../../web/src/lib/db/stats.js");
    const queryStarted = performance.now();
    await getStatistics({
      metric: "discount",
      days: 7,
      min: 1,
      max: null,
      retailers: 1,
      set: "",
      rarity: "",
      color: "",
      format: "",
      finish: "",
      treatment: "",
      condition: "NM",
      language: "en",
    });
    const queryMs = performance.now() - queryStarted;
    const rankingPlan = await pg.query(
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + state.lastQuery,
      state.lastParams,
    );
    const mechanicsPlan = await rows(
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT card_id FROM card_mechanics WHERE tags && ARRAY['effect:creature tokens']",
    );
    const report = {
      engine:
        "PGlite PostgreSQL in memory on Windows; not production HDD timings",
      offers: 16000,
      printings: 2000,
      historyRows: 28000,
      cards: 30000,
      rollupMs: initial,
      rollupWithHistoryMs: history,
      rankingMs: queryMs,
      rankingPlan: rankingPlan.rows,
      mechanicsPlan,
    };
    if (process.env.MARKET_TEST_REPORT)
      writeFileSync(
        process.env.MARKET_TEST_REPORT,
        JSON.stringify(report, null, 2),
      );
    expect(state.lastQuery).not.toMatch(/price_history|offer_events/);
    await pg.exec(
      "UPDATE market_index_basket SET base_date=base_date-7; UPDATE offer_state SET price=price*1.1",
    );
    await refreshMarket();
    const [index] = await rows<{ value: string }>(
      "SELECT value::text FROM market_index_daily WHERE segment='overall'",
    );
    expect(Number(index.value)).toBeCloseTo(110);
    await pg.exec(
      "UPDATE offer_state SET in_stock=false,availability='out_of_stock' WHERE printing_id=(SELECT min(printing_id) FROM market_index_basket) AND store_id='bench-1'",
    );
    await refreshMarket();
    expect(
      await rows(
        "SELECT * FROM market_reports WHERE kind='index' AND key='overall'",
      ),
    ).toHaveLength(0);
  }, 30000);

  it("reconciles an unchanged catalogue without replacing rows or re-emitting events", async () => {
    await scrape("a", [card("p1"), card("p2")]);
    const before = await rows<{ id: number }>("SELECT id FROM store_prices ORDER BY printing_id");
    await scrape("a", [card("p1"), card("p2")]);
    expect(await rows("SELECT event_type FROM offer_events ORDER BY offer_key")).toEqual([
      { event_type: "initial" }, { event_type: "initial" },
    ]);
    const after = await rows<{ id: number; in_stock: boolean }>(
      "SELECT id,in_stock FROM store_prices ORDER BY printing_id",
    );
    // Same rows: reconciliation updates in place, it never deletes and re-inserts.
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(after.every((row) => row.in_stock)).toBe(true);
    const [run] = await rows<{ offers_inserted: number; offers_updated: number; offers_unchanged: number; mode: string }>(
      "SELECT offers_inserted,offers_updated,offers_unchanged,mode FROM scrape_runs ORDER BY started_at DESC LIMIT 1",
    );
    // Re-verified is not the same as changed: both offers were looked at again and
    // neither moved, so the run reports two unchanged and zero that moved.
    expect(run).toMatchObject({ offers_inserted: 0, offers_updated: 2, offers_unchanged: 2, mode: "full" });
  });

  it("records a price move as one event while keeping the same offer row", async () => {
    await scrape("a", [card("p1", { price: "5.00" })]);
    const [before] = await rows<{ id: number }>("SELECT id FROM store_prices");
    await scrape("a", [card("p1", { price: "4.00" })]);
    expect(await rows("SELECT event_type FROM offer_events ORDER BY event_type")).toEqual([
      { event_type: "initial" }, { event_type: "price_decreased" },
    ]);
    expect(await rows("SELECT id,price_aud FROM store_prices")).toEqual([
      { id: before.id, price_aud: "4.00" },
    ]);
    const [run] = await rows<{ offers_updated: number; offers_unchanged: number }>(
      "SELECT offers_updated,offers_unchanged FROM scrape_runs ORDER BY started_at DESC LIMIT 1",
    );
    expect(run).toMatchObject({ offers_updated: 1, offers_unchanged: 0 });
  });

  it("only infers disappearance for pages an incremental run actually verified", async () => {
    const observation = (url: string, offers: number, fingerprint: string) => ({
      pageKey: url, pageUrl: url, verified: true, offers, fingerprint,
    });
    await scrapeFlexible(
      "a",
      [
        card("p1", { sourceUrl: "https://a.test/page/1" }),
        card("p2", { sourceUrl: "https://a.test/page/2" }),
        card("p3", { sourceUrl: "https://a.test/page/3" }),
      ],
      {
        schedule: true,
        observations: [
          observation("https://a.test/page/1", 1, "page-1-one-offer"),
          observation("https://a.test/page/2", 1, "page-2-one-offer"),
          observation("https://a.test/page/3", 1, "page-3-one-offer"),
        ],
      },
    );
    // Pages 1 and 3 are due; page 2 is not. Page 3 no longer lists anything.
    const health = await scrapeFlexible(
      "a",
      [card("p1", { sourceUrl: "https://a.test/page/1" })],
      {
        schedule: true,
        observations: [
          observation("https://a.test/page/1", 1, "page-1-one-offer"),
          observation("https://a.test/page/3", 0, "page-3-empty"),
        ],
      },
    );
    expect(health.issue).toBe("ok");
    expect(await rows("SELECT printing_id,in_stock FROM store_prices ORDER BY printing_id")).toEqual([
      { printing_id: "p1", in_stock: true },
      { printing_id: "p2", in_stock: true },   // page not fetched: untouched
      { printing_id: "p3", in_stock: false },  // verified page: offer is gone
    ]);
    expect(await rows("SELECT printing_id FROM offer_events WHERE event_type='disappeared'")).toEqual([
      { printing_id: "p3" },
    ]);
    expect(await rows(
      "SELECT classification,offer_count,next_due_at>now() AS due_later FROM source_page_state WHERE page_key='https://a.test/page/1'",
    )).toEqual([{ classification: "stable", offer_count: 1, due_later: true }]);
    expect(await rows(
      "SELECT classification,offer_count FROM source_page_state WHERE page_key='https://a.test/page/3'",
    )).toEqual([{ classification: "empty", offer_count: 0 }]);
    // The page that was not fetched keeps its previous state and is not rewritten.
    expect(await rows(
      "SELECT offer_count FROM source_page_state WHERE page_key='https://a.test/page/2'",
    )).toEqual([{ offer_count: 1 }]);
  });

  it("delists offers on a verified page even when the incremental crawl was partial", async () => {
    const observation = (url: string, offers: number, fingerprint: string) => ({
      pageKey: url, pageUrl: url, verified: true, offers, fingerprint,
    });
    const page1 = "https://a.test/page/1";
    const page2 = "https://a.test/page/2";
    const p1Card = card("p1", { sourceUrl: page1, sourceVariantId: "v1" });
    const p3Card = card("p3", { sourceUrl: page1, sourceVariantId: "v3" });
    const p2Card = card("p2", { sourceUrl: page2, sourceVariantId: "v2" });
    await scrapeFlexible(
      "a",
      [p1Card, p3Card, p2Card],
      {
        schedule: true,
        observations: [observation(page1, 2, "page-1-two"), observation(page2, 1, "page-2-one")],
      },
    );
    // The crawl is incomplete because of budget/backlog elsewhere. The page we did
    // verify is complete, so its missing offer must still be retired while the
    // unfetched page keeps its stock.
    const health = await scrapeFlexible("a", [p1Card], {
      schedule: true,
      complete: false,
      observations: [observation(page1, 1, "page-1-one")],
    });
    expect(health.issue).toBe("partial");
    expect(await rows("SELECT printing_id,in_stock FROM store_prices ORDER BY printing_id")).toEqual([
      { printing_id: "p1", in_stock: true },
      { printing_id: "p2", in_stock: true },
      { printing_id: "p3", in_stock: false },
    ]);
  }, 30000);

  it("delists a verified sold-out page even when the incremental run yields no offers", async () => {
    const url = "https://a.test/sold-out";
    await scrapeFlexible("a", [card("p1", { sourceUrl: url })], {
      schedule: true,
      observations: [{ pageKey: url, pageUrl: url, verified: true, offers: 1, fingerprint: "one" }],
    });
    await scrapeFlexible("a", [], {
      schedule: true,
      complete: false,
      observations: [{ pageKey: url, pageUrl: url, verified: true, offers: 0, fingerprint: "empty" }],
    });
    expect(await rows("SELECT printing_id,in_stock FROM store_prices")).toEqual([
      { printing_id: "p1", in_stock: false },
    ]);
    expect(await rows("SELECT printing_id FROM offer_events WHERE event_type='disappeared'")).toEqual([
      { printing_id: "p1" },
    ]);
  }, 30000);

  it("retires offers on a page removed from the sitemap even when the crawl is partial", async () => {
    const url = "https://a.test/retired";
    await scrapeFlexible("a", [card("p1", { sourceUrl: url })], {
      schedule: true,
      observations: [{ pageKey: url, pageUrl: url, verified: true, offers: 1, fingerprint: "one" }],
    });
    await scrapeFlexible("a", [], {
      schedule: true,
      complete: false,
      observations: [{
        pageKey: url, pageUrl: url, verified: false, offers: 0, fingerprint: null, retired: true,
      }],
    });
    expect(await rows("SELECT printing_id,in_stock FROM store_prices")).toEqual([
      { printing_id: "p1", in_stock: false },
    ]);
    expect(await rows("SELECT printing_id FROM offer_events WHERE event_type='disappeared'")).toEqual([
      { printing_id: "p1" },
    ]);
  }, 30000);

  it("keeps a page missing from a partial sitemap pending and verifies it instead of delisting", async () => {
    const { GameLockerScraper } = await import("../src/stores/gamelocker.js");
    const { runStore } = await import("../src/stores/run-all.js");
    const scraper = new GameLockerScraper();
    scraper.pageRate = 1000;
    const internal = scraper as unknown as {
      loadSellers(): Promise<never[]>;
      fetchTextPlain(url: string, accept: string): Promise<string>;
      fetchCardPage(url: string): Promise<string>;
    };
    vi.spyOn(internal, "loadSellers").mockResolvedValue([]);
    vi.spyOn(internal, "fetchTextPlain").mockImplementation(async (url) => {
      if (url.endsWith("/sitemap-index.xml")) return gameLockerFixture("gamelocker-sitemap-index-partial.xml");
      if (url.endsWith("/magic-the-gathering-0.xml")) return gameLockerFixture("gamelocker-sitemap-0.xml");
      if (url.endsWith("/magic-the-gathering-1.xml")) return gameLockerFixture("gamelocker-sitemap-1.xml");
      throw new Error(`Unexpected Game Locker sitemap request: ${url}`);
    });
    vi.spyOn(internal, "fetchCardPage").mockResolvedValue(gameLockerFixture("gamelocker-card-live.html"));
    const variantId = "2a15dfbb-968f-4008-90ad-eddd2fb82658";
    const sellerId = "9df84179-43dd-4fd2-b174-ce8bee5e544f";
    await scrape("game_locker", [card("p1", {
      price: "14.00", sourceUrl: GAME_LOCKER_FELL_URL, sourceVariantId: variantId, sellerId, sellerName: "Seller",
    })]);
    const present0 = "https://gamelocker.co/cards/magic-the-gathering/bloomburrow/fell-the-profane/11111111-1111-1111-1111-111111111111";
    const present1 = "https://gamelocker.co/cards/magic-the-gathering/bloomburrow/fell-the-profane-two/22222222-2222-2222-2222-222222222222";
    await insertGameLockerPageState(present0, "later");
    await insertGameLockerPageState(present1, "later");
    await insertGameLockerPageState(GAME_LOCKER_FELL_URL, "later");
    await runStore("game_locker", scraper, {
      match: () => ({ printingId: "p1", matchType: "exact", confidence: 1 }),
    } as never);
    // The omitted shard makes the shrink guard pass (2 of 3 pages remain), but the
    // missing page must be re-verified rather than retired from the sitemap alone.
    expect(await rows("SELECT printing_id,price_aud,in_stock FROM store_prices WHERE store_id='game_locker'")).toEqual([
      { printing_id: "p1", price_aud: "0.90", in_stock: true },
    ]);
    expect(await rows(
      "SELECT sitemap_absent,offer_count,last_verified_at IS NOT NULL AS verified FROM source_page_state WHERE page_key=$1",
      [GAME_LOCKER_FELL_URL],
    )).toEqual([{ sitemap_absent: true, offer_count: 1, verified: true }]);
    expect(await rows("SELECT count(*)::int AS n FROM offer_events WHERE event_type='disappeared'")).toEqual([{ n: 0 }]);
  }, 30000);

  it("makes a page returning to the sitemap due immediately", async () => {
    const { reconcileSitemapMembership } = await import("../src/lib/page-state.js");
    await insertGameLockerPageState(GAME_LOCKER_FELL_URL, "later");
    await pg.query(
      `UPDATE source_page_state SET sitemap_absent = true,
         next_due_at = now() + INTERVAL '7 days' WHERE page_key = $1`,
      [GAME_LOCKER_FELL_URL],
    );
    const result = await reconcileSitemapMembership("game_locker", new Set([GAME_LOCKER_FELL_URL]), []);
    expect(result.returned).toBe(1);
    expect(await rows(
      "SELECT sitemap_absent, next_due_at <= now() AS due FROM source_page_state WHERE page_key=$1",
      [GAME_LOCKER_FELL_URL],
    )).toEqual([{ sitemap_absent: false, due: true }]);
  }, 30000);

  it("preserves published stock when the requested card page has mismatched or incomplete inventory", async () => {
    const { GameLockerScraper } = await import("../src/stores/gamelocker.js");
    const { runStore } = await import("../src/stores/run-all.js");
    const scraper = new GameLockerScraper();
    scraper.pageRate = 1000;
    const internal = scraper as unknown as {
      loadSellers(): Promise<never[]>;
      loadSitemapCards(): Promise<{ setSlug: string; url: string; lastmod: string | null }[]>;
      fetchCardPage(url: string): Promise<string>;
    };
    const otherId = "33333333-3333-3333-3333-333333333333";
    const otherUrl = `https://gamelocker.co/cards/magic-the-gathering/bloomburrow/other/${otherId}`;
    vi.spyOn(internal, "loadSellers").mockResolvedValue([]);
    vi.spyOn(internal, "loadSitemapCards").mockResolvedValue([
      { setSlug: "bloomburrow", url: GAME_LOCKER_FELL_URL, lastmod: null },
      { setSlug: "bloomburrow", url: otherUrl, lastmod: null },
    ]);
    const liveOther = gameLockerFixture("gamelocker-card-live.html").replaceAll(GAME_LOCKER_FELL_ID, otherId);
    vi.spyOn(internal, "fetchCardPage").mockImplementation(async (url) =>
      url === GAME_LOCKER_FELL_URL ? gameLockerFixture("gamelocker-card-mismatched-id.html") : liveOther);
    await scrape("game_locker", [card("p1", {
      price: "14.00", sourceUrl: GAME_LOCKER_FELL_URL, sourceVariantId: "old-variant",
      sellerId: "old-seller", sellerName: "Old seller",
    })]);
    await insertGameLockerPageState(GAME_LOCKER_FELL_URL, "now");
    await insertGameLockerPageState(otherUrl, "now");
    await runStore("game_locker", scraper, {
      match: () => ({ printingId: "p1", matchType: "exact", confidence: 1 }),
    } as never);
    expect(await rows(
      "SELECT price_aud,in_stock FROM store_prices WHERE store_id='game_locker' AND seller_id='old-seller'",
    )).toEqual([{ price_aud: "14.00", in_stock: true }]);
    expect(await rows(
      "SELECT classification,last_error,offer_count FROM source_page_state WHERE page_key=$1",
      [GAME_LOCKER_FELL_URL],
    )).toEqual([{ classification: "failed", last_error: "incomplete_inventory", offer_count: 1 }]);
    expect(await rows("SELECT count(*)::int AS n FROM offer_events WHERE event_type='disappeared'")).toEqual([{ n: 0 }]);
  }, 30000);

  it("delists a requested card page only when its offers query explicitly returned null", async () => {
    const { GameLockerScraper } = await import("../src/stores/gamelocker.js");
    const { runStore } = await import("../src/stores/run-all.js");
    const scraper = new GameLockerScraper();
    scraper.pageRate = 1000;
    const internal = scraper as unknown as {
      loadSellers(): Promise<never[]>;
      loadSitemapCards(): Promise<{ setSlug: string; url: string; lastmod: string | null }[]>;
      fetchCardPage(url: string): Promise<string>;
    };
    vi.spyOn(internal, "loadSellers").mockResolvedValue([]);
    vi.spyOn(internal, "loadSitemapCards").mockResolvedValue([
      { setSlug: "bloomburrow", url: GAME_LOCKER_FELL_URL, lastmod: null },
    ]);
    vi.spyOn(internal, "fetchCardPage").mockResolvedValue(gameLockerFixture("gamelocker-card-soldout.html"));
    await scrape("game_locker", [card("p1", {
      price: "14.00", sourceUrl: GAME_LOCKER_FELL_URL, sourceVariantId: "old-variant",
      sellerId: "old-seller", sellerName: "Old seller",
    })]);
    await insertGameLockerPageState(GAME_LOCKER_FELL_URL, "now");
    await runStore("game_locker", scraper, {
      match: () => ({ printingId: "p1", matchType: "exact", confidence: 1 }),
    } as never);
    expect(await rows(
      "SELECT price_aud,in_stock FROM store_prices WHERE store_id='game_locker' AND seller_id='old-seller'",
    )).toEqual([{ price_aud: "14.00", in_stock: false }]);
    expect(await rows(
      "SELECT classification,offer_count,last_error FROM source_page_state WHERE page_key=$1",
      [GAME_LOCKER_FELL_URL],
    )).toEqual([{ classification: "empty", offer_count: 0, last_error: null }]);
  }, 30000);

  it("backs off a failed page without claiming it was verified", async () => {
    await scrapeFlexible("a", [], {
      schedule: true,
      observations: [{
        pageKey: "https://a.test/x", pageUrl: "https://a.test/x", verified: false,
        offers: 0, fingerprint: null, error: "HTTP 502",
      }],
    });
    expect(await rows(
      "SELECT classification,consecutive_failures,offer_count,last_verified_at FROM source_page_state",
    )).toEqual([{
      classification: "failed", consecutive_failures: 1, offer_count: 0, last_verified_at: null,
    }]);
    expect(await rows(
      "SELECT next_due_at>now() AS due_later FROM source_page_state",
    )).toEqual([{ due_later: true }]);
  }, 30000);

  it("reuses a verified mapping without re-running the matcher", async () => {
    const match = vi.fn((matched: ScrapedCard) => ({
      printingId: matched.rawName, matchType: "exact" as const, confidence: 1,
    }));
    await scrapeFlexible("a", [card("p1", { sourceVariantId: "v1" })], { matcher: { match } });
    await scrapeFlexible("a", [card("p1", { sourceVariantId: "v1" })], { matcher: { match } });
    expect(match).toHaveBeenCalledTimes(1);
    const [run] = await rows<{ match_cache_hits: number; match_cache_misses: number }>(
      "SELECT match_cache_hits,match_cache_misses FROM scrape_runs ORDER BY started_at DESC LIMIT 1",
    );
    expect(run).toEqual({ match_cache_hits: 1, match_cache_misses: 0 });
  });

  it("rematches when the identification inputs change, and records an actionable reason", async () => {
    const match = vi.fn((matched: ScrapedCard) => ({
      printingId: matched.rawName, matchType: "exact" as const, confidence: 1,
    }));
    await scrapeFlexible("a", [card("p1", { sourceVariantId: "v1", collectorNumber: "1" })], { matcher: { match } });
    await scrapeFlexible("a", [card("p1", { sourceVariantId: "v1", collectorNumber: "2" })], { matcher: { match } });
    expect(match).toHaveBeenCalledTimes(2);
    expect(await rows("SELECT printing_id FROM store_prices")).toEqual([{ printing_id: "p1" }]);

    await scrapeFlexible("b", [card("p2", { sourceVariantId: "v9" })], {
      matcher: { match: () => ({ printingId: null, matchType: "unmatched", confidence: 0 }), diagnose: () => "unknown_name" },
    });
    expect(await rows("SELECT reason FROM unmatched_cards WHERE store_id='b'")).toEqual([{ reason: "unknown_name" }]);
    const [run] = await rows<{ unmatched_reasons: Record<string, number> }>(
      "SELECT unmatched_reasons FROM scrape_runs WHERE store_id='b'",
    );
    expect(run.unmatched_reasons).toMatchObject({ unknown_name: 1 });
  });

  it("scopes card price aggregates to the sources that were published", async () => {
    await scrape("a", [card("p1", { price: "5.00" })]);
    await scrape("b", [card("p2", { price: "7.00" })]);
    await pg.exec("UPDATE cards SET cheapest_price_aud=NULL,in_stock_store_count=0,cheapest_printing_id=NULL");
    const { refreshCardPrices } = await import("../src/market/refresh-card-aggregates.js");
    await refreshCardPrices(["a"]);
    expect(await rows(
      "SELECT id,cheapest_price_aud::text,in_stock_store_count FROM cards ORDER BY id",
    )).toEqual([
      { id: "c1", cheapest_price_aud: "5.00", in_stock_store_count: 1 },
      { id: "c2", cheapest_price_aud: null, in_stock_store_count: 0 },
    ]);
  });

  it("does not delete a page's matched offers when another listing on it is rejected", async () => {
    const pageUrl = "https://a.test/page/1";
    await scrape("a", [card("p1", { sourceUrl: pageUrl }), card("p2", { sourceUrl: pageUrl })]);
    await scrapeFlexible(
      "a",
      [card("p1", { sourceUrl: pageUrl }), card("p2", { sourceUrl: pageUrl })],
      {
        matcher: {
          match: (matched: ScrapedCard) => matched.rawName === "p2"
            ? { printingId: null, matchType: "unmatched", confidence: 0 }
            : { printingId: matched.rawName, matchType: "exact", confidence: 1 },
          diagnose: () => "ambiguous_printing",
        },
      },
    );
    expect(await rows("SELECT printing_id,in_stock FROM store_prices ORDER BY printing_id")).toEqual([
      { printing_id: "p1", in_stock: true },
    ]);
    expect(await rows("SELECT source_url FROM unmatched_cards")).toEqual([{ source_url: pageUrl }]);
  }, 30000);

  /** Synthetic, in-memory benchmark. Production HDD behaviour must be measured there. */
  it("benchmarks reconciliation against wholesale replacement", async () => {
    const count = 3000;
    await pg.exec(`INSERT INTO printings(id,card_id,set_code,set_name,collector_number,rarity)
      SELECT 'p' || n, 'c1', 'tst', 'Test', n::text, 'rare' FROM generate_series(4, 3000) n`);
    const listings = Array.from({ length: count }, (_, index) => card(`p${index + 1}`));
    let started = performance.now();
    await scrape("a", listings);
    const firstInsertMs = performance.now() - started;
    started = performance.now();
    await scrape("a", listings);
    const reconcileMs = performance.now() - started;
    started = performance.now();
    await pg.exec("DELETE FROM store_prices WHERE store_id='a'");
    await scrape("a", listings);
    const replaceMs = performance.now() - started;
    const report = {
      note: "Synthetic PGlite in-memory measurement; NOT production disk latency.",
      offers: count,
      firstInsertMs: Math.round(firstInsertMs),
      unchangedReconcileMs: Math.round(reconcileMs),
      deleteAndInsertMs: Math.round(replaceMs),
    };
    if (process.env.SCRAPER_BENCH_REPORT) {
      writeFileSync(process.env.SCRAPER_BENCH_REPORT, JSON.stringify(report, null, 2));
    }
    expect(await rows("SELECT count(*)::int AS n FROM store_prices")).toEqual([{ n: count }]);
    expect(report.unchangedReconcileMs).toBeGreaterThan(0);
  }, 120000);

  it("keeps per-source due times and reports a source as not due after a run", async () => {
    const { dueSources, ensureSchedules, recordSourceRun, recordSourceStart } =
      await import("../src/lib/scheduling.js");
    await ensureSchedules(["a", "game_locker"]);
    expect([...(await dueSources(["a", "game_locker"]))].sort()).toEqual(["a", "game_locker"]);
    await recordSourceStart("a");
    expect((await dueSources(["a", "game_locker"])).has("a")).toBe(false);
    // Cron/start jitter: a few minutes early is still due, an hour early is not.
    await pg.exec("UPDATE source_schedule SET next_due_at = now() + INTERVAL '5 minutes' WHERE store_id='a'");
    expect((await dueSources(["a"])).has("a")).toBe(true);
    await pg.exec("UPDATE source_schedule SET next_due_at = now() + INTERVAL '60 minutes' WHERE store_id='a'");
    expect((await dueSources(["a"])).has("a")).toBe(false);
    await recordSourceRun("game_locker", "ok");
    expect((await dueSources(["a", "game_locker"])).has("game_locker")).toBe(false);
    const [row] = await rows("SELECT interval_minutes,last_status FROM source_schedule WHERE store_id='game_locker'");
    expect(row).toMatchObject({ interval_minutes: 180, last_status: "ok" });
  }, 30000);

  // ── Durable staging, crash recovery and incremental publication ─────────────

  function stageCounters(overrides: Record<string, unknown> = {}) {
    return {
      total: 1, matched: 1, unmatched: 0, durationMs: 1, crawlComplete: true,
      budgetExhausted: false, reliable: true, pagesReliable: true, verifiedEmpty: false, httpRequests: 1, httpRequestsSkipped: 0,
      targetsDiscovered: null, targetsVerified: null, targetsSkipped: null, targetsOverdue: null,
      matchCacheHits: 0, matchCacheMisses: 0, unmatchedReasons: {}, cacheLoadMs: null, cachePersistMs: null,
      ...overrides,
    };
  }

  function stagedOffer(printingId: string, price: string, url: string) {
    return {
      printingId, storeId: "a", sellerId: null, sellerName: null, priceAud: price,
      shippingAud: null, priceType: "sell", condition: "NM", inStock: true, url,
      inventoryQuantity: null, originalPrice: null,
      sourceMetadata: { variantId: null, productId: null }, offerIdentity: `url:${url}`,
    };
  }

  it("keeps a staged run when publication never happens, and publishes it on the next invocation", async () => {
    const stage = await import("../src/lib/scrape-stage.js");
    const runId = await stage.beginStagedRun("a", "full");
    await stage.stageOfferBatch(runId, "a", [stagedOffer("p1", "7.00", "https://a.test/1")]);
    await stage.completeStagedRun(runId, stageCounters() as never);

    // The process died between staging and publication: durable retrieval survives,
    // but nothing is visible to the site.
    expect(await rows("SELECT * FROM store_prices")).toEqual([]);
    expect(await rows("SELECT count(*)::int AS n FROM scrape_stage_offers")).toEqual([{ n: 1 }]);
    expect(await rows("SELECT status,stage_complete FROM scrape_runs")).toEqual([
      { status: "staged", stage_complete: true },
    ]);

    const published = await stage.publishOutstandingRuns("a");
    expect(published).toHaveLength(1);
    expect(await rows("SELECT price_aud,in_stock FROM store_prices")).toEqual([
      { price_aud: "7.00", in_stock: true },
    ]);
    // The stage is cleared in the publishing transaction.
    expect(await rows("SELECT count(*)::int AS n FROM scrape_stage_offers")).toEqual([{ n: 0 }]);
    expect(await rows("SELECT status FROM scrape_runs")).toEqual([{ status: "success" }]);
  }, 30000);

  it("keeps the stage and page state when publication fails, then recovers exactly once", async () => {
    const stage = await import("../src/lib/scrape-stage.js");
    const runId = await stage.beginStagedRun("a", "incremental");
    // A malformed price fails the publication (the cast inside the reduction), which
    // is a stand-in for any failure during publication.
    await stage.stageOfferBatch(runId, "a", [stagedOffer("p1", "not-a-price", "https://a.test/1")]);
    await stage.stagePageObservations(runId, "a", [{
      pageKey: "https://a.test/1", pageUrl: "https://a.test/1", verified: true,
      offers: 1, fingerprint: "fp", priceFingerprint: "p", stockFingerprint: "s",
    }], {
      changedHours: 24, stableHours: 48, emptyHours: 168, maxAgeHours: 72,
      failureRetryMinutes: 30, restockHours: 48, demandHours: 24,
    });
    await stage.completeStagedRun(runId, stageCounters() as never);

    await expect(stage.publishStagedRun(runId)).rejects.toThrow();
    // Nothing published, nothing lost, and the run stays retryable.
    expect(await rows("SELECT * FROM store_prices")).toEqual([]);
    expect(await rows("SELECT count(*)::int AS n FROM scrape_stage_offers")).toEqual([{ n: 1 }]);
    expect(await rows("SELECT status FROM scrape_runs")).toEqual([{ status: "staged" }]);
    // Retrieval state is durable: the page was verified even though publication failed.
    expect(await rows("SELECT classification FROM source_page_state")).toEqual([{ classification: "new" }]);

    await pg.exec("UPDATE scrape_stage_offers SET price_aud='7.00'");
    const published = await stage.publishOutstandingRuns("a");
    expect(published).toHaveLength(1);
    expect(await rows("SELECT price_aud FROM store_prices")).toEqual([{ price_aud: "7.00" }]);
    expect(await rows("SELECT status FROM scrape_runs")).toEqual([{ status: "success" }]);
  }, 30000);

  it("treats a duplicate publication attempt as a no-op", async () => {
    const stage = await import("../src/lib/scrape-stage.js");
    const runId = await stage.beginStagedRun("a", "full");
    await stage.stageOfferBatch(runId, "a", [stagedOffer("p1", "7.00", "https://a.test/1")]);
    await stage.completeStagedRun(runId, stageCounters() as never);

    expect(await stage.publishStagedRun(runId)).not.toBeNull();
    const [before] = await rows("SELECT status FROM scrape_runs");
    // A second call (a retry after a timeout that actually committed) must not
    // republish, duplicate events or downgrade the run.
    expect(await stage.publishStagedRun(runId)).toBeNull();
    expect(await rows("SELECT status FROM scrape_runs")).toEqual([before]);
    expect(await rows("SELECT count(*)::int AS n FROM offer_events")).toEqual([{ n: 1 }]);
    expect(await rows("SELECT count(*)::int AS n FROM store_prices")).toEqual([{ n: 1 }]);
  }, 30000);

  it("invalidates a cached match when the printing disappears from the catalogue", async () => {
    const { SourceMatchCache } = await import("../src/lib/match-cache.js");
    const match = vi.fn(() => ({ printingId: "p1", matchType: "exact" as const, confidence: 1 }));
    await scrapeFlexible("a", [card("p1", { sourceVariantId: "v1" })], { matcher: { match } });
    const first = await SourceMatchCache.load("a");
    expect(first?.lookup(card("p1", { sourceVariantId: "v1" }), false)).not.toBeNull();

    // A Scryfall re-import removes the printing: the cached id would violate the FK,
    // so the mapping must be ignored rather than reused.
    await pg.exec("DELETE FROM printings WHERE id='p1'");
    const reloaded = await SourceMatchCache.load("a");
    expect(reloaded?.lookup(card("p1", { sourceVariantId: "v1" }), false)).toBeNull();
  }, 30000);

  it("reconciles incremental listings for removals and corrected matches", async () => {
    const { refreshCardListingsForCards } = await import("../src/market/card-listings.js");
    const rebuildListings = async (cardIds: string[]) => {
      await pg.exec("DELETE FROM card_listings");
      await refreshCardListingsForCards(cardIds, "test");
    };

    await scrape("a", [card("p1", { price: "5.00" }), card("p2", { price: "7.00" })]);
    await rebuildListings(["c1", "c2"]);
    expect(await rows("SELECT printing_id,price_aud,in_stock FROM card_listings ORDER BY printing_id")).toEqual([
      { printing_id: "p1", price_aud: "5.00", in_stock: true },
      { printing_id: "p2", price_aud: "7.00", in_stock: true },
    ]);

    // p1 is gone from a complete crawl: it is delisted, and the listing refresh must
    // show that rather than keeping the old in-stock row.
    await scrape("a", [card("p2", { price: "7.00" })]);
    await pg.exec("DELETE FROM card_listings");
    await refreshCardListingsForCards(["c1", "c2"], "test");
    expect(await rows("SELECT printing_id,in_stock FROM card_listings ORDER BY printing_id")).toEqual([
      { printing_id: "p1", in_stock: false },
      { printing_id: "p2", in_stock: true },
    ]);

    // A corrected match moves the offer to a different printing; the old placement
    // must disappear from the public table, not linger as a second row. This crawl
    // is complete, so p2 — not observed at all — is correctly delisted too.
    await scrape("a", [card("p3", { price: "7.00", sourceUrl: "https://example.test/p2", sourceVariantId: "v2" })]);
    await pg.exec("DELETE FROM card_listings");
    await refreshCardListingsForCards(["c1", "c2"], "test");
    expect(await rows("SELECT printing_id,in_stock FROM card_listings ORDER BY printing_id")).toEqual([
      { printing_id: "p1", in_stock: false },
      { printing_id: "p2", in_stock: false },
      { printing_id: "p3", in_stock: true },
    ]);
    // The corrected offer exists once, at its new printing.
    expect(await rows(
      "SELECT printing_id,price_aud FROM store_prices WHERE in_stock ORDER BY printing_id",
    )).toEqual([{ printing_id: "p3", price_aud: "7.00" }]);
  }, 30000);

  /**
   * Opt-in benchmarks (SCRAPER_BENCH=1).
   *
   * These use the in-memory PGlite engine, so they measure the pipeline's shape,
   * not production disk latency. The stage is seeded with SQL so the measurement is
   * publication throughput, not JavaScript row building. WAL is unavailable in this
   * engine and is recorded as null rather than guessed.
   */
  describe.skipIf(!process.env.SCRAPER_BENCH)("scraper benchmarks", () => {
    const sizes = process.env.SCRAPER_BENCH_SCALE === "large"
      ? [10_000, 100_000, 400_000]
      : [10_000];

    it("measures staged publication across catalogue sizes and change rates", async () => {
      const stage = await import("../src/lib/scrape-stage.js");
      const results: Record<string, unknown>[] = [];
      const timed = async <T>(fn: () => Promise<T>): Promise<[T, number]> => {
        const started = performance.now();
        const value = await fn();
        return [value, Math.round(performance.now() - started)];
      };

      for (const n of sizes) {
        await pg.exec(`
          TRUNCATE cards,printings,stores,store_prices,scrape_stage_offers,scrape_stage_pages,
            scrape_runs,offer_state,offer_events,price_history,card_listings CASCADE;
          INSERT INTO stores(id,name) VALUES('a','Store A');
          INSERT INTO printings(id,card_id,set_code,set_name,language,collector_number,rarity)
            SELECT 'p'||i, 'c'||((i % 20000) + 1), 'tst', 'Test', 'en', i::text, 'rare'
            FROM generate_series(1, ${n}) i;
        `);

        const stageTimes: Record<string, number> = {};
        const seedRun = async (label: string, changed: number) => {
          const runId = await stage.beginStagedRun("a", "full");
          const stageStarted = performance.now();
          await pg.exec(`
            INSERT INTO scrape_stage_offers(run_id, store_id, printing_id, price_aud, price_type,
              condition, in_stock, url, offer_identity)
            SELECT '${runId}', 'a', 'p'||i, (5 + (i % 100) / 100.0)::text, 'sell', 'NM', true,
              'https://a.test/p'||i, 'url:p'||i
            FROM generate_series(1, ${n}) i
          `);
          stageTimes[label] = Math.round(performance.now() - stageStarted);
          if (changed > 0) {
            await pg.exec(`
              UPDATE scrape_stage_offers SET price_aud = '9.99'
              WHERE run_id = '${runId}'
                AND printing_id IN (SELECT 'p'||i FROM generate_series(1, ${changed}) i)
            `);
          }
          await stage.completeStagedRun(runId, stageCounters({
            total: n, matched: n,
          }) as never);
          return runId;
        };

        const first = await seedRun("first", 0);
        const [firstSummary, firstMs] = await timed(() => stage.publishStagedRun(first));

        const unchanged = await seedRun("unchanged", 0);
        const [unchangedSummary, unchangedMs] = await timed(() => stage.publishStagedRun(unchanged));

        const onePercent = await seedRun("one", Math.max(1, Math.round(n * 0.01)));
        const [oneSummary, oneMs] = await timed(() => stage.publishStagedRun(onePercent));

        const tenPercent = await seedRun("ten", Math.round(n * 0.1));
        const [tenSummary, tenMs] = await timed(() => stage.publishStagedRun(tenPercent));

        // The previous approach: copy, delete everything, insert everything.
        const [, replaceMs] = await timed(async () => {
          await pg.exec(`
            CREATE TEMP TABLE bench_copy ON COMMIT DROP AS SELECT * FROM store_prices WHERE store_id='a';
            DELETE FROM store_prices WHERE store_id='a';
            INSERT INTO store_prices(printing_id, store_id, seller_id, seller_name, price_aud, shipping_aud,
              price_type, condition, in_stock, url, scraped_at, inventory_quantity, original_price, source_metadata)
            SELECT printing_id, store_id, seller_id, seller_name, price_aud, shipping_aud, price_type,
              condition, in_stock, url, scraped_at, inventory_quantity, original_price, source_metadata
            FROM bench_copy;
          `);
        });

        const [size] = await rows<{ bytes: string }>("SELECT pg_database_size(current_database())::text AS bytes");
        results.push({
          offers: n,
          // Staging the same catalogue again is what an unchanged re-observation costs.
          stageInsertMs: stageTimes.unchanged,
          firstPublishMs: firstMs,
          unchangedPublishMs: unchangedMs,
          onePercentPublishMs: oneMs,
          tenPercentPublishMs: tenMs,
          deleteAndInsertMs: replaceMs,
          inserted: {
            first: firstSummary?.offersInserted,
            unchanged: unchangedSummary?.offersInserted,
            onePercent: oneSummary?.offersInserted,
            tenPercent: tenSummary?.offersInserted,
          },
          reverified: {
            unchanged: unchangedSummary?.offersReverified,
            onePercent: oneSummary?.offersReverified,
            tenPercent: tenSummary?.offersReverified,
          },
          affectedCards: tenSummary?.affectedCardIds.length,
          databaseBytes: Number(size?.bytes ?? 0),
        });
      }

      const report = {
        note: "Synthetic in-memory PGlite measurement; NOT production disk latency. WAL unavailable.",
        walBytes: null,
        sizes,
        results,
      };
      if (process.env.SCRAPER_BENCH_REPORT) {
        writeFileSync(process.env.SCRAPER_BENCH_REPORT, JSON.stringify(report, null, 2));
      }
      expect(results).toHaveLength(sizes.length);
    }, 900_000);
  });

  it("never starves the most overdue page", async () => {
    const { selectDuePages } = await import("../src/lib/page-state.js");
    await pg.exec(`
      INSERT INTO source_page_state(store_id, page_key, page_url, next_due_at, offer_count) VALUES
        ('a','k-old','https://a.test/old', now() - INTERVAL '3 days', 1),
        ('a','k-new','https://a.test/new', now() - INTERVAL '1 hour', 1),
        ('a','k-future','https://a.test/future', now() + INTERVAL '1 day', 1)
    `);
    const { pages, due } = await selectDuePages("a", 2);
    expect(due).toBe(2);
    // Oldest due first, and a future page is not selected at all.
    expect(pages.map((page) => page.pageKey)).toEqual(["k-old", "k-new"]);
  }, 30000);

  it("brings a demanded page forward and matches the card slug before the product UUID", async () => {
    const { applyDemandPriority, selectDuePages } = await import("../src/lib/page-state.js");
    await pg.exec(`
      INSERT INTO source_page_state(store_id, page_key, page_url, next_due_at, offer_count) VALUES
        ('b', 'k-demand', 'https://gamelocker.co/cards/magic-the-gathering/bloomburrow/fell/47aea8b8-07dc-4df9-977c-b662dd47e953', now() + INTERVAL '2 days', 1),
        ('b', 'k-other', 'https://gamelocker.co/cards/magic-the-gathering/bloomburrow/fell-the-profane/11111111-1111-1111-1111-111111111111', now() + INTERVAL '2 days', 1)
    `);
    const marked = await applyDemandPriority("b", ["fell"], 24);
    expect(marked).toBe(1);
    const { pages } = await selectDuePages("b", 10);
    expect(pages.map((page) => page.pageKey)).toEqual(["k-demand"]);
  }, 30000);
});
