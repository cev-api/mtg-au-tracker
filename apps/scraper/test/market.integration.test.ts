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
vi.mock("../../web/src/lib/db/client", () => ({
  default: (...args: unknown[]) =>
    (state.sql as (...args: unknown[]) => unknown)(...args),
}));
vi.mock("../../web/node_modules/next/cache.js", () => ({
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
async function rows<T = Record<string, unknown>>(s: string) {
  return (await pg.query<T>(s)).rows;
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
  fail = false,
) {
  const { runStore } = await import("../src/stores/run-all.js");
  return runStore(
    source,
    {
      crawlComplete: complete,
      async *scrapeAll() {
        yield* cards;
        if (fail) throw new Error("failed page");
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
      CREATE TABLE unmatched_cards(id serial PRIMARY KEY,store_id text,raw_name text,raw_set_name text,raw_price text,source_url text);
      CREATE TABLE marketplace_sellers(marketplace_store_id text,seller_id text,seller_name text,linked_store_id text,link_evidence text,
        first_seen_at timestamp DEFAULT now(),last_seen_at timestamp DEFAULT now(),PRIMARY KEY(marketplace_store_id,seller_id));
      CREATE TABLE price_history(printing_id text,store_id text,price_type text,recorded_at date,price_aud text,
        UNIQUE(printing_id,store_id,price_type,recorded_at));
      CREATE TABLE sets(set_code text PRIMARY KEY,set_name text,set_type text,parent_set_code text);
      CREATE TABLE card_searches(card_id text,searched_at timestamp);`);
    const migration = readFileSync(
      new URL("../drizzle/0025_market_observations.sql", import.meta.url),
      "utf8",
    );
    await (
      state.db as {
        transaction: (
          fn: (tx: {
            execute: (q: unknown) => Promise<unknown>;
          }) => Promise<void>,
        ) => Promise<void>;
      }
    ).transaction(async (tx) => {
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) await tx.execute(sql.raw(statement));
      }
    });
    await pg.exec(
      `CREATE TABLE card_listings AS SELECT 'c1'::text AS card_id, 'store:a'::text AS retailer_key, false AS suppressed, sp.* FROM store_prices sp`,
    );
  }, 30000);
  beforeEach(async () => {
    await pg.exec(`TRUNCATE cards,printings,sets,stores,store_prices,unmatched_cards,marketplace_sellers,price_history,
      scrape_runs,offer_state,offer_events,market_daily,market_current,market_reports,market_index_basket,market_index_daily,discovery_prices,card_mechanics,card_listings CASCADE;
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
  it("incomplete crawls retain unseen stock and failed crawls roll back changes", async () => {
    await scrape("a", [card(), card("p2")]);
    await scrape("a", [card("p2")], false);
    expect(
      await rows("SELECT availability FROM offer_state WHERE printing_id='p1'"),
    ).toEqual([{ availability: "in_stock" }]);
    await expect(
      scrape("a", [card("p1", { price: "50.00" })], true, true),
    ).rejects.toThrow("failed page");
    expect(
      await rows("SELECT price_aud FROM store_prices WHERE printing_id='p1'"),
    ).toEqual([{ price_aud: "5.00" }]);
    expect(
      await rows(
        "SELECT event_type FROM offer_events WHERE event_type <> 'initial'",
      ),
    ).toEqual([]);
    expect(
      (
        await rows(
          "SELECT status,published FROM scrape_runs ORDER BY started_at DESC LIMIT 1",
        )
      )[0],
    ).toMatchObject({ status: "failed", published: false });
  });
  it("supersedes a corrected placement instead of retaining it as out of stock", async () => {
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
  it("deduplicates linked retailer offers and calculates an exact numeric median", async () => {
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
    expect(Number(m.min_price)).toBe(1);
    expect(Number(m.median_price)).toBe(3);
    await refreshMarket();
    expect(await rows("SELECT * FROM market_daily")).toHaveLength(1);
    const sets = await rows<{
      payload: { available: number; total: number; cost: number };
    }>("SELECT payload FROM market_reports WHERE kind='sets'");
    expect(sets[0].payload).toMatchObject({ available: 1, total: 3, cost: 1 });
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
});
