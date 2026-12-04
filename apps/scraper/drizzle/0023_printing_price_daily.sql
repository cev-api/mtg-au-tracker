CREATE TABLE "printing_price_daily" (
  "printing_id" text NOT NULL,
  "recorded_at" date NOT NULL,
  "min_price" numeric NOT NULL
);
--> statement-breakpoint
ALTER TABLE "printing_price_daily" ADD CONSTRAINT "printing_price_daily_printing_id_printings_id_fk" FOREIGN KEY ("printing_id") REFERENCES "public"."printings"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "printing_price_daily_unique_idx" ON "printing_price_daily" USING btree ("printing_id", "recorded_at");
--> statement-breakpoint
CREATE INDEX "printing_price_daily_date_idx" ON "printing_price_daily" USING btree ("recorded_at");
