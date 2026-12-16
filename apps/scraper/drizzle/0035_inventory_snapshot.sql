CREATE TABLE "inventory_snapshot" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"offer_count" integer DEFAULT 0 NOT NULL,
	"retailer_count" integer DEFAULT 0 NOT NULL,
	"sealed_offer_count" integer DEFAULT 0 NOT NULL,
	"sealed_retailer_count" integer DEFAULT 0 NOT NULL,
	"current_offer_count" integer DEFAULT 0 NOT NULL,
	"current_retailer_count" integer DEFAULT 0 NOT NULL,
	"unique_card_count" integer DEFAULT 0 NOT NULL,
	"computed_at" timestamp DEFAULT now() NOT NULL
);
