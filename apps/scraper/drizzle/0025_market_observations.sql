ALTER TABLE cards ADD COLUMN mana_value numeric;
--> statement-breakpoint
-- Additive: legacy price_history and market_movers remain untouched.
ALTER TABLE store_prices ADD COLUMN inventory_quantity integer,
 ADD COLUMN original_price numeric, ADD COLUMN source_metadata jsonb;
--> statement-breakpoint
CREATE TABLE scrape_runs (
 id text PRIMARY KEY, store_id text NOT NULL CONSTRAINT scrape_runs_store_id_stores_id_fk REFERENCES stores(id), started_at timestamp NOT NULL DEFAULT now(),
 completed_at timestamp, status text NOT NULL DEFAULT 'running', crawl_complete boolean NOT NULL DEFAULT false,
 total integer NOT NULL DEFAULT 0, matched integer NOT NULL DEFAULT 0, unmatched integer NOT NULL DEFAULT 0,
 matching_rate numeric, duration_ms bigint, published boolean NOT NULL DEFAULT false, reliable boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE INDEX scrape_runs_source_date_idx ON scrape_runs(store_id, started_at DESC);
--> statement-breakpoint
CREATE TABLE offer_state (
 offer_key text PRIMARY KEY, store_id text NOT NULL, printing_id text NOT NULL, seller_id text,
 condition text, price_type text NOT NULL, price numeric NOT NULL, in_stock boolean NOT NULL,
 availability text NOT NULL, inventory_quantity integer, shipping numeric, original_price numeric, url text,
 source_metadata jsonb, first_seen_at timestamp NOT NULL, last_seen_at timestamp NOT NULL,
 price_changed_at timestamp, availability_changed_at timestamp, run_id text NOT NULL, retailer_key text NOT NULL
);
--> statement-breakpoint
CREATE INDEX offer_state_source_idx ON offer_state(store_id);
--> statement-breakpoint
CREATE INDEX offer_state_printing_idx ON offer_state(printing_id);
--> statement-breakpoint
CREATE TABLE offer_events (
 id bigserial PRIMARY KEY, run_id text NOT NULL, offer_key text NOT NULL, store_id text NOT NULL,
 printing_id text NOT NULL, seller_id text, condition text, price_type text NOT NULL,
 event_type text NOT NULL, retailer_key text NOT NULL, old_value jsonb, new_value jsonb, observed_at timestamp NOT NULL DEFAULT statement_timestamp()
);
--> statement-breakpoint
CREATE UNIQUE INDEX offer_events_run_id_offer_key_event_type_key ON offer_events(run_id, offer_key, event_type);
--> statement-breakpoint
CREATE INDEX offer_events_date_idx ON offer_events(observed_at);
--> statement-breakpoint
CREATE INDEX offer_events_printing_date_idx ON offer_events(printing_id, observed_at);
--> statement-breakpoint
CREATE TABLE market_daily (
 printing_id text NOT NULL, condition text NOT NULL, price_type text NOT NULL, recorded_at date NOT NULL,
 min_price numeric, median_price numeric, max_price numeric, retailers integer NOT NULL,
 cohort text NOT NULL, updated_at timestamp NOT NULL DEFAULT now(),
 CONSTRAINT market_daily_recorded_at_printing_id_condition_price_type_pk PRIMARY KEY(recorded_at, printing_id, condition, price_type)
);
--> statement-breakpoint
CREATE INDEX market_daily_printing_idx ON market_daily(printing_id, condition, price_type, recorded_at);
--> statement-breakpoint
CREATE TABLE market_current (
 printing_id text NOT NULL, condition text NOT NULL, price_type text NOT NULL,
 min_price numeric, median_price numeric, max_price numeric, retailers integer NOT NULL,
 original_price numeric, shipping numeric, metrics jsonb NOT NULL, updated_at timestamp NOT NULL DEFAULT now(),
 CONSTRAINT market_current_printing_id_condition_price_type_pk PRIMARY KEY(printing_id, condition, price_type)
);
--> statement-breakpoint
CREATE INDEX market_current_min_idx ON market_current(min_price);
--> statement-breakpoint
CREATE TABLE card_mechanics (
 card_id text PRIMARY KEY CONSTRAINT card_mechanics_card_id_cards_id_fk REFERENCES cards(id), version integer NOT NULL, source_text text NOT NULL,
 tags text[] NOT NULL, abilities jsonb NOT NULL, updated_at timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX card_mechanics_tags_idx ON card_mechanics USING gin(tags);

--> statement-breakpoint
CREATE TABLE market_reports (
 kind text NOT NULL, key text NOT NULL, payload jsonb NOT NULL,
 updated_at timestamp NOT NULL DEFAULT now(), CONSTRAINT market_reports_kind_key_pk PRIMARY KEY(kind, key)
);

--> statement-breakpoint
CREATE TABLE market_index_basket (
 printing_id text PRIMARY KEY, base_price numeric NOT NULL, cohort text NOT NULL,
 base_date date NOT NULL, segments text[] NOT NULL, retailer_keys text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE market_index_daily (
 segment text NOT NULL, recorded_at date NOT NULL, value numeric NOT NULL, members integer NOT NULL,
 CONSTRAINT market_index_daily_segment_recorded_at_pk PRIMARY KEY(segment, recorded_at)
);

--> statement-breakpoint
CREATE TABLE discovery_prices (
 card_id text PRIMARY KEY, min_price numeric, retailers integer NOT NULL, updated_at timestamp NOT NULL DEFAULT now()
);
