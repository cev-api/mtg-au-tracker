-- Incremental scraping: persistent page state, reusable match mappings, and a
-- durable per-source refresh schedule.
--
-- Additive and safe to apply before the new application version starts:
--   * new tables are unused by the previous release;
--   * every scrape_runs column is nullable except `mode`, which defaults to
--     'full' so existing rows keep their old meaning;
--   * unmatched_cards.reason is nullable.
--
-- Nothing here rewrites or deletes existing prices, runs, offers or page data.
CREATE TABLE "source_match_cache" (
	"store_id" text NOT NULL,
	"source_key" text NOT NULL,
	"identity_fingerprint" text NOT NULL,
	"printing_id" text,
	"match_type" text NOT NULL,
	"confidence" numeric NOT NULL,
	"unmatched_reason" text,
	"matcher_revision" integer NOT NULL,
	"first_seen_at" timestamp DEFAULT now() NOT NULL,
	"last_verified_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp,
	CONSTRAINT "source_match_cache_store_id_source_key_pk" PRIMARY KEY("store_id","source_key")
);
--> statement-breakpoint
CREATE TABLE "source_page_state" (
	"store_id" text NOT NULL,
	"page_key" text NOT NULL,
	"page_url" text NOT NULL,
	"classification" text DEFAULT 'new' NOT NULL,
	"first_seen_at" timestamp DEFAULT now() NOT NULL,
	"last_attempted_at" timestamp,
	"last_verified_at" timestamp,
	"last_changed_at" timestamp,
	"offer_count" integer DEFAULT 0 NOT NULL,
	"consecutive_unchanged" integer DEFAULT 0 NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"next_due_at" timestamp DEFAULT now() NOT NULL,
	"content_fingerprint" text,
	"sitemap_lastmod" timestamp,
	"last_error" text,
	CONSTRAINT "source_page_state_store_id_page_key_pk" PRIMARY KEY("store_id","page_key")
);
--> statement-breakpoint
CREATE TABLE "source_schedule" (
	"store_id" text PRIMARY KEY NOT NULL,
	"interval_minutes" integer DEFAULT 1440 NOT NULL,
	"next_due_at" timestamp DEFAULT now() NOT NULL,
	"last_started_at" timestamp,
	"last_completed_at" timestamp,
	"last_status" text,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "mode" text DEFAULT 'full' NOT NULL;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "http_requests" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "http_requests_skipped" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "targets_discovered" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "targets_verified" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "targets_skipped" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "targets_overdue" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "match_cache_hits" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "match_cache_misses" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "offers_inserted" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "offers_updated" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "offers_unchanged" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "offers_removed" integer;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "unmatched_reasons" jsonb;--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD COLUMN "verified_until" timestamp;--> statement-breakpoint
ALTER TABLE "unmatched_cards" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "source_match_cache" ADD CONSTRAINT "source_match_cache_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_page_state" ADD CONSTRAINT "source_page_state_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_schedule" ADD CONSTRAINT "source_schedule_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "source_match_cache_expiry_idx" ON "source_match_cache" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "source_match_cache_verified_idx" ON "source_match_cache" USING btree ("store_id","last_verified_at");--> statement-breakpoint
CREATE INDEX "source_page_state_due_idx" ON "source_page_state" USING btree ("store_id","next_due_at");--> statement-breakpoint
CREATE INDEX "unmatched_cards_store_reason_idx" ON "unmatched_cards" USING btree ("store_id","reason");
