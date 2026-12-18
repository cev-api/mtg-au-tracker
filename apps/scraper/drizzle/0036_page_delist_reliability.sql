-- Per-page delisting on a partially fetched incremental run.
-- `reliable` still means the whole crawl completed and passed health checks;
-- `pages_reliable` says the pages this run did verify passed the same health and
-- catastrophic-shrink checks, so each completely verified page may retire its own
-- missing offers without touching failed or unvisited pages.
ALTER TABLE "scrape_runs" ADD COLUMN "pages_reliable" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Sitemap absence is a prompt to re-verify a page, never proof its offers disappeared.
ALTER TABLE "source_page_state" ADD COLUMN "sitemap_absent" boolean DEFAULT false NOT NULL;
