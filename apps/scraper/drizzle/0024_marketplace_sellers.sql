-- Multi-vendor marketplaces. One scraping source (stores.is_marketplace) whose
-- listings belong to many independent retailers, each named on the price row.
--
-- Nothing here changes the meaning of store_prices.store_id for an existing row:
-- it stays the scrape source, and seller_id is null for a directly scraped
-- retailer. That is what keeps every existing query, filter and URL working.

ALTER TABLE "stores" ADD COLUMN "is_marketplace" boolean DEFAULT false NOT NULL;
--> statement-breakpoint

ALTER TABLE "store_prices" ADD COLUMN "seller_id" text;
--> statement-breakpoint
ALTER TABLE "store_prices" ADD COLUMN "seller_name" text;
--> statement-breakpoint

CREATE TABLE "marketplace_sellers" (
  "marketplace_store_id" text NOT NULL,
  "seller_id" text NOT NULL,
  "seller_name" text NOT NULL,
  "linked_store_id" text,
  "link_evidence" text,
  "first_seen_at" timestamp DEFAULT now() NOT NULL,
  "last_seen_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "marketplace_sellers_marketplace_store_id_seller_id_pk" PRIMARY KEY ("marketplace_store_id", "seller_id")
);
--> statement-breakpoint
ALTER TABLE "marketplace_sellers" ADD CONSTRAINT "marketplace_sellers_marketplace_store_id_stores_id_fk" FOREIGN KEY ("marketplace_store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "marketplace_sellers" ADD CONSTRAINT "marketplace_sellers_linked_store_id_stores_id_fk" FOREIGN KEY ("linked_store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "marketplace_sellers_linked_idx" ON "marketplace_sellers" USING btree ("linked_store_id");
--> statement-breakpoint

-- The delete-then-insert refresh was the only thing keeping store_prices free of
-- duplicates. With a seller dimension on the row, a duplicate is now a silent
-- double-count in every "N stores from $X", so it gets a real key.
--
-- NULL handling is what makes this correct for direct retailers. A plain unique
-- index over (..., condition, seller_id) treats (null, null) as unequal to
-- itself, so it would permit unlimited duplicates of exactly the rows we have
-- most of. COALESCE folds both nulls to '' so one offer is one row.
--
-- Existing duplicates are collapsed first, keeping one row per key, because the
-- constraint cannot be added over them.
--
-- Written as "find the groups, then delete inside them" rather than a self-join.
-- A self-join over ~1.5M rows on the ~40 IOPS disk this database lives on is a
-- full cross-scan; grouping is one scan plus a small join, and it touches only the
-- rows that actually conflict. On a healthy table (delete-then-insert has kept it
-- clean) neither statement deletes anything, and the indexes it needs are the
-- existing (printing_id, store_id) one.
DELETE FROM "store_prices" sp
  USING (
    SELECT min(id) AS keep_id, printing_id, store_id, price_type,
           COALESCE(condition, '') AS cond, COALESCE(seller_id, '') AS seller
    FROM "store_prices"
    GROUP BY printing_id, store_id, price_type, COALESCE(condition, ''), COALESCE(seller_id, '')
    HAVING count(*) > 1
  ) dupes
  WHERE sp.printing_id = dupes.printing_id
    AND sp.store_id = dupes.store_id
    AND sp.price_type = dupes.price_type
    AND COALESCE(sp.condition, '') = dupes.cond
    AND COALESCE(sp.seller_id, '') = dupes.seller
    AND sp.id <> dupes.keep_id;
--> statement-breakpoint
CREATE UNIQUE INDEX "store_prices_offer_key" ON "store_prices"
  ("printing_id", "store_id", "price_type", COALESCE("condition", ''), COALESCE("seller_id", ''));
--> statement-breakpoint

-- card_listings carries the seller through so the web app never joins back to
-- store_prices. `suppressed` is computed by the rebuild (see
-- market/card-listings.ts) rather than by each reader.
ALTER TABLE "card_listings" ADD COLUMN "seller_id" text;
--> statement-breakpoint
ALTER TABLE "card_listings" ADD COLUMN "seller_name" text;
--> statement-breakpoint
ALTER TABLE "card_listings" ADD COLUMN "suppressed" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "card_listings" ADD COLUMN "retailer_key" text;
