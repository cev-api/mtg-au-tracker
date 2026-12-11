ALTER TABLE source_schedule ADD COLUMN cooldown_until timestamp;--> statement-breakpoint
ALTER TABLE source_schedule ADD COLUMN consecutive_rate_limits integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE scrape_runs ADD COLUMN source_diagnostics jsonb;--> statement-breakpoint
CREATE TABLE unmatched_card_archive (
  id serial PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id),
  raw_name text NOT NULL,
  raw_set_name text,
  raw_price text,
  source_url text,
  reason text,
  scraped_at timestamp NOT NULL,
  archived_at timestamp NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX unmatched_card_archive_store_idx ON unmatched_card_archive(store_id, scraped_at);
