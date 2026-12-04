import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("./card-listings.js", () => ({ rebuildCardListings: vi.fn() }));

const url = process.env.HISTORY_TEST_DATABASE_URL;
describe.skipIf(!url)("printing daily rollup on PostgreSQL", () => {
  it("migrates, separates finishes, resumes late prices and prunes only summaries", async () => {
    if (!url || !new URL(url).pathname.startsWith("/history_test_")) {
      throw new Error("Use a disposable database named history_test_*");
    }
    process.env.DATABASE_URL = url;
    const { db } = await import("../lib/db.js");
    const { sql } = await import("drizzle-orm");
    const { refreshPrintingDaily } = await import("./refresh-printing-daily.js");
    try {
      await db.execute(sql`CREATE TABLE printings (id text PRIMARY KEY)`);
      await db.execute(sql`CREATE TABLE price_history (
        printing_id text, recorded_at date, price_aud text, price_type text
      )`);
      const migration = readFileSync(new URL("../../drizzle/0023_printing_price_daily.sql", import.meta.url), "utf8");
      for (const statement of migration.split("--> statement-breakpoint")) {
        await db.execute(sql.raw(statement));
      }
      await db.execute(sql`INSERT INTO printings VALUES ('p'), ('p_foil'), ('p_etched')`);
      await db.execute(sql`INSERT INTO price_history VALUES
        ('p', CURRENT_DATE, '4', 'sell'), ('p', CURRENT_DATE, '2', 'sell'),
        ('p', CURRENT_DATE, '0.50', 'buy'), ('p_foil', CURRENT_DATE, '10', 'sell'),
        ('p_etched', CURRENT_DATE - 1, '7', 'sell'), ('p', CURRENT_DATE - 120, '1', 'sell')`);
      await db.execute(sql`INSERT INTO printing_price_daily VALUES ('p', CURRENT_DATE - 120, 1)`);
      await refreshPrintingDaily();
      const rows = await db.execute(sql`SELECT printing_id, min_price::text AS price FROM printing_price_daily ORDER BY printing_id`);
      expect(rows.map((r) => [r.printing_id, r.price])).toEqual([["p", "2"], ["p_etched", "7"], ["p_foil", "10"]]);
      await db.execute(sql`INSERT INTO price_history VALUES ('p_foil', CURRENT_DATE, '8', 'sell')`);
      await refreshPrintingDaily({ days: 2 });
      expect((await db.execute(sql`SELECT min_price::text AS price FROM printing_price_daily WHERE printing_id = 'p_foil'`))[0].price).toBe("8");
      expect((await db.execute(sql`SELECT COUNT(*)::int AS n FROM price_history`))[0].n).toBe(7);
      await expect(refreshPrintingDaily({ days: 0 })).rejects.toThrow("Backfill days");
      await expect(refreshPrintingDaily({ days: 10000 })).rejects.toThrow("Backfill days");
      // Global expiry covers disabled/failing stores, while preserving fresh sold-out
      // offers and all in-stock offers. A no-op cleanup must not rebuild listings.
      const { pruneDelistedListings } = await import("./prune-delisted-listings.js");
      const { rebuildCardListings } = await import("./card-listings.js");
      await db.execute(sql`CREATE TABLE store_prices (url text, in_stock boolean, scraped_at timestamp)`);
      await db.execute(sql`INSERT INTO store_prices VALUES
        ('expired', false, CURRENT_TIMESTAMP - INTERVAL '120 days'),
        ('recent', false, CURRENT_TIMESTAMP - INTERVAL '1 day'),
        ('available', true, CURRENT_TIMESTAMP - INTERVAL '120 days')`);
      await pruneDelistedListings();
      expect((await db.execute(sql`SELECT url FROM store_prices ORDER BY url`)).map((r) => r.url)).toEqual(["available", "recent"]);
      await pruneDelistedListings();
      expect(rebuildCardListings).toHaveBeenCalledTimes(1);
    } finally {
      await db.$client.end();
    }
  });
});
