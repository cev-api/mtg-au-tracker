-- Phase 2: durable staging, retrieval/publication checkpoints, adaptive page
-- history and per-source parser revisions.
--
-- Additive and safe to apply before the new application version starts:
--   * new tables are unused by the previous release;
--   * every new scrape_runs / source_page_state / source_match_cache column is
--     nullable or has a default that preserves the old meaning;
--   * nothing here rewrites or deletes existing prices, runs, offers or page data.
--
-- `scrape_stage_offers` and `scrape_stage_pages` are scratch space for a run in
-- progress. They are never read by the web app, and a published run removes its
-- own rows in the publishing transaction.
CREATE TABLE "scrape_stage_offers" (
	"run_id" text NOT NULL,
	"store_id" text NOT NULL,
	"printing_id" text NOT NULL,
	"seller_id" text,
	"seller_name" text,
	"price_aud" text NOT NULL,
	"shipping_aud" text,
	"price_type" text NOT NULL,
	"condition" text,
	"in_stock" boolean NOT NULL,
	"url" text,
	"inventory_quantity" integer,
	"original_price" numeric,
	"source_metadata" jsonb,
	"offer_identity" text NOT NULL,
	"staged_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scrape_stage_pages" (
	"run_id" text NOT NULL,
	"store_id" text NOT NULL,
	"page_key" text NOT NULL,
	"page_url" text NOT NULL,
	"verified" boolean NOT NULL,
	"retired" boolean DEFAULT false NOT NULL,
	CONSTRAINT "scrape_stage_pages_run_id_page_key_pk" PRIMARY KEY("run_id","page_key")
);
--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "stage_complete" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "stage_completed_at" timestamp;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "staged_offers" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "budget_exhausted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "cache_load_ms" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "cache_persist_ms" integer;--> statement-breakpoint
ALTER TABLE "source_match_cache" ADD COLUMN "parser_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "source_page_state" ADD COLUMN "price_fingerprint" text;--> statement-breakpoint
ALTER TABLE "source_page_state" ADD COLUMN "stock_fingerprint" text;--> statement-breakpoint
ALTER TABLE "source_page_state" ADD COLUMN "verifications" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "source_page_state" ADD COLUMN "price_changes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "source_page_state" ADD COLUMN "stock_changes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "source_page_state" ADD COLUMN "restocks" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "source_page_state" ADD COLUMN "last_stock_change_at" timestamp;--> statement-breakpoint
ALTER TABLE "source_page_state" ADD COLUMN "priority" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "scrape_stage_offers" ADD CONSTRAINT "scrape_stage_offers_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scrape_stage_pages" ADD CONSTRAINT "scrape_stage_pages_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scrape_stage_offers_key" ON "scrape_stage_offers" USING btree ("run_id","printing_id","price_type",COALESCE("condition", ''),COALESCE("seller_id", ''),"offer_identity");
