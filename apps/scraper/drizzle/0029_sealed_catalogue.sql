CREATE TABLE "sealed_products" (
 "id" text PRIMARY KEY NOT NULL, "game" text NOT NULL, "source" text NOT NULL,
 "name" text NOT NULL, "set_code" text, "set_name" text, "category" text, "subtype" text,
 "release_date" date, "card_count" integer, "product_size" integer, "booster_count" integer,
 "identifiers" jsonb NOT NULL, "contents" jsonb, "source_data" jsonb NOT NULL,
 "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "sealed_products_set_idx" ON "sealed_products" ("set_code");
--> statement-breakpoint
CREATE INDEX "sealed_products_category_idx" ON "sealed_products" ("category", "subtype");
--> statement-breakpoint
CREATE INDEX "sealed_products_name_trgm_idx" ON "sealed_products" USING gin ("name" gin_trgm_ops);
--> statement-breakpoint
CREATE TABLE "sealed_listings" (
 "store_id" text NOT NULL REFERENCES "stores"("id"), "source_key" text NOT NULL,
 "product_id" text REFERENCES "sealed_products"("id"), "seller_id" text, "seller_name" text,
 "title" text NOT NULL, "variant_title" text, "url" text, "image_url" text,
 "price_aud" numeric, "original_price_aud" numeric, "in_stock" boolean,
 "inventory_quantity" integer, "preorder" boolean, "shipping_aud" numeric,
 "source_data" jsonb NOT NULL, "observed_at" timestamp DEFAULT now() NOT NULL,
 PRIMARY KEY ("store_id", "source_key")
);
--> statement-breakpoint
CREATE INDEX "sealed_listing_product_idx" ON "sealed_listings" ("product_id", "in_stock", "price_aud");
--> statement-breakpoint
CREATE INDEX "sealed_listing_store_idx" ON "sealed_listings" ("store_id");
