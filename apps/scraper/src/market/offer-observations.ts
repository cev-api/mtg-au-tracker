import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Record source offers, their changes and their disappearance.
 *
 * `pageScoped` restricts disappearance to URLs in the transaction's
 * `delistable_pages` temp table. An incremental crawl verifies a subset of pages;
 * an offer it did not look at is not evidence of a sale, so without the scope
 * `complete` would have to be false and a genuinely delisted offer on a page that
 * *was* fetched could never be recorded.
 */
export async function observeOffers(
  tx: Transaction,
  storeId: string,
  runId: string,
  complete: boolean,
  reliable: boolean,
  pageScoped = false,
) {
  // Source variant/product identity is preferred; URL is the fallback where the source exposes no ID.
  // Printing, seller, condition and price type remain distinct. Public listing reduction happens separately.
  await tx.execute(sql`
    CREATE TEMP TABLE observed_offers ON COMMIT DROP AS
    SELECT md5(jsonb_build_array(sp.store_id, sp.printing_id, sp.seller_id, sp.condition, sp.price_type,
        COALESCE('variant:' || (sp.source_metadata->>'variantId'), 'product:' || (sp.source_metadata->>'productId'), 'url:' || sp.url, 'offer'))::text) AS offer_key,
      sp.*, CASE WHEN sp.seller_id IS NULL THEN 'store:' || sp.store_id
        WHEN ms.linked_store_id IS NOT NULL THEN 'store:' || ms.linked_store_id
        ELSE 'seller:' || sp.store_id || ':' || sp.seller_id END AS retailer_key
      FROM scraped_offer_input sp LEFT JOIN marketplace_sellers ms
        ON ms.marketplace_store_id=sp.store_id AND ms.seller_id=sp.seller_id WHERE sp.store_id = ${storeId}
  `);
  await tx.execute(sql`CREATE UNIQUE INDEX ON observed_offers(offer_key)`);
  await tx.execute(sql`CREATE INDEX ON observed_offers(url, price_type)`);
  await tx.execute(sql`ANALYZE observed_offers`);
  await tx.execute(sql`
    INSERT INTO offer_events(run_id, offer_key, store_id, printing_id, seller_id, condition, price_type,
      event_type, old_value, new_value, retailer_key)
    SELECT ${runId}, n.offer_key, n.store_id, n.printing_id, n.seller_id, n.condition, n.price_type,
      e.kind, e.old_value, e.new_value, n.retailer_key
    FROM observed_offers n LEFT JOIN offer_state o USING(offer_key)
    CROSS JOIN LATERAL (VALUES
      ('initial', NULL::jsonb, jsonb_build_object('price',n.price_aud::numeric,
        'availability',CASE WHEN n.in_stock THEN 'in_stock' ELSE 'out_of_stock' END,
        'quantity',n.inventory_quantity,'shipping',n.shipping_aud::numeric,'originalPrice',n.original_price), o.offer_key IS NULL),
      ('price_increased', to_jsonb(o.price), to_jsonb(n.price_aud::numeric), n.price_aud::numeric > o.price),
      ('price_decreased', to_jsonb(o.price), to_jsonb(n.price_aud::numeric), n.price_aud::numeric < o.price),
      ('out_of_stock', to_jsonb(o.availability), to_jsonb('out_of_stock'::text), o.in_stock AND NOT n.in_stock),
      ('restocked', to_jsonb(o.availability), to_jsonb('in_stock'::text), o.availability = 'out_of_stock' AND n.in_stock),
      ('reappeared', to_jsonb(o.availability), to_jsonb(CASE WHEN n.in_stock THEN 'in_stock'::text ELSE 'out_of_stock'::text END), o.availability = 'disappeared'),
      ('quantity_changed', to_jsonb(o.inventory_quantity), to_jsonb(n.inventory_quantity),
        o.inventory_quantity IS NOT NULL AND n.inventory_quantity IS NOT NULL AND o.inventory_quantity <> n.inventory_quantity)
    ) e(kind, old_value, new_value, changed)
    WHERE e.changed ON CONFLICT DO NOTHING
  `);
  // An unmatched source URL is evidence we saw the product, not evidence of a sale or stock loss.
  if (complete && reliable) {
    await tx.execute(sql`
      INSERT INTO offer_events(run_id, offer_key, store_id, printing_id, seller_id, condition, price_type,
        event_type, old_value, new_value, retailer_key)
      SELECT ${runId}, o.offer_key, o.store_id, o.printing_id, o.seller_id, o.condition, o.price_type,
        'disappeared', to_jsonb(o.availability), to_jsonb('disappeared'::text), o.retailer_key
      FROM offer_state o WHERE o.store_id = ${storeId} AND o.availability <> 'disappeared'
        ${pageScoped ? sql`AND EXISTS(SELECT 1 FROM delistable_pages v WHERE v.url = o.url)` : sql``}
        AND NOT EXISTS(SELECT 1 FROM observed_offers n WHERE n.offer_key = o.offer_key)
        AND NOT EXISTS(SELECT 1 FROM observed_offers n WHERE n.url=o.url AND n.printing_id <> o.printing_id AND n.condition IS NOT DISTINCT FROM o.condition
          AND n.seller_id IS NOT DISTINCT FROM o.seller_id AND n.price_type=o.price_type)
        AND NOT EXISTS(SELECT 1 FROM unmatched_cards u WHERE u.store_id = o.store_id AND u.source_url = o.url)
      ON CONFLICT DO NOTHING
    `);
    await tx.execute(sql`
      UPDATE offer_state o SET availability = 'disappeared', in_stock = false,
        availability_changed_at = statement_timestamp(), run_id = ${runId}
      WHERE o.store_id = ${storeId} AND o.availability <> 'disappeared'
        ${pageScoped ? sql`AND EXISTS(SELECT 1 FROM delistable_pages v WHERE v.url = o.url)` : sql``}
        AND NOT EXISTS(SELECT 1 FROM observed_offers n WHERE n.offer_key = o.offer_key)
        AND NOT EXISTS(SELECT 1 FROM observed_offers n WHERE n.url=o.url AND n.printing_id <> o.printing_id AND n.condition IS NOT DISTINCT FROM o.condition
          AND n.seller_id IS NOT DISTINCT FROM o.seller_id AND n.price_type=o.price_type)
        AND NOT EXISTS(SELECT 1 FROM unmatched_cards u WHERE u.store_id = o.store_id AND u.source_url = o.url)
    `);
  }
  await tx.execute(sql`
    INSERT INTO offer_state(offer_key, store_id, printing_id, seller_id, condition, price_type, price,
      in_stock, availability, inventory_quantity, shipping, original_price, url, source_metadata,
      first_seen_at, last_seen_at, run_id, retailer_key)
    SELECT offer_key, store_id, printing_id, seller_id, condition, price_type, price_aud::numeric,
      in_stock, CASE WHEN in_stock THEN 'in_stock' ELSE 'out_of_stock' END, inventory_quantity,
      shipping_aud::numeric, original_price, url, source_metadata, statement_timestamp(), statement_timestamp(), ${runId}, retailer_key FROM observed_offers
    ON CONFLICT(offer_key) DO UPDATE SET
      price_changed_at = CASE WHEN offer_state.price <> EXCLUDED.price THEN statement_timestamp() ELSE offer_state.price_changed_at END,
      availability_changed_at = CASE WHEN offer_state.availability <> EXCLUDED.availability THEN statement_timestamp() ELSE offer_state.availability_changed_at END,
      price = EXCLUDED.price, in_stock = EXCLUDED.in_stock, availability = EXCLUDED.availability,
      inventory_quantity = EXCLUDED.inventory_quantity, shipping = EXCLUDED.shipping,
      original_price = EXCLUDED.original_price, url = EXCLUDED.url, source_metadata = EXCLUDED.source_metadata,
      last_seen_at = EXCLUDED.last_seen_at, run_id = EXCLUDED.run_id, retailer_key=EXCLUDED.retailer_key
  `);
}
