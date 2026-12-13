import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { LISTING_FRESHNESS_HOURS } from "../lib/config.js";

/** Prospective, bounded rollups. No access to raw price_history and no implicit backfill. */
export async function refreshMarket(): Promise<void> {
  const started = Date.now();
  await db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ acquired: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(724002) AS acquired`,
    );
    if (!lock.acquired) return;
    await tx.execute(sql`SET LOCAL work_mem = '128MB'`);
    await tx.execute(sql`
      CREATE TEMP TABLE healthy_sources ON COMMIT DROP AS
      SELECT id, store_id FROM (SELECT DISTINCT ON(store_id) * FROM scrape_runs
        ORDER BY store_id, started_at DESC) r
      WHERE status = 'success' AND reliable AND published AND crawl_complete
        AND completed_at >= now() - ${LISTING_FRESHNESS_HOURS} * interval '1 hour'
    `);
    await tx.execute(sql`
      CREATE TEMP TABLE market_cohort ON COMMIT DROP AS
      SELECT md5(COALESCE(string_agg(identity, ',' ORDER BY identity), '')) AS cohort FROM (
        SELECT 'source:' || store_id AS identity FROM healthy_sources
        UNION SELECT 'seller:' || ms.marketplace_store_id || ':' || ms.seller_id || ':' || COALESCE(ms.linked_store_id, '')
        FROM marketplace_sellers ms JOIN healthy_sources h ON h.store_id = ms.marketplace_store_id
      ) identities
    `);
    // Resolve canonical identities once, and deduplicate each retailer before calculating medians.
    await tx.execute(sql`
      CREATE TEMP TABLE comparable_offers ON COMMIT DROP AS
      SELECT o.store_id,o.printing_id,o.seller_id,o.condition,o.price_type,o.price,o.in_stock,
        o.availability,o.original_price,o.shipping,o.last_seen_at,true AS historical, CASE WHEN o.seller_id IS NULL THEN 'store:' || o.store_id
        WHEN ms.linked_store_id IS NOT NULL THEN 'store:' || ms.linked_store_id
        ELSE 'seller:' || o.store_id || ':' || o.seller_id END AS retailer_key,
        COALESCE(o.shipping, s.flat_shipping_aud::numeric) AS postage
      FROM offer_state o JOIN healthy_sources h USING(store_id) JOIN stores s ON s.id = o.store_id
      LEFT JOIN marketplace_sellers ms ON ms.marketplace_store_id = o.store_id AND ms.seller_id = o.seller_id
      WHERE (o.run_id = h.id OR o.availability = 'disappeared') AND o.condition IS NOT NULL
      UNION ALL
      -- Existing installations already have current quotes. Reuse them without claiming
      -- an unrecorded crawl was complete or inventing historical observations/events.
      SELECT cl.store_id,cl.printing_id,cl.seller_id,cl.condition,cl.price_type,cl.price_aud::numeric,cl.in_stock,
        'in_stock'::text,NULL::numeric,cl.shipping_aud::numeric,cl.scraped_at,false,
        CASE WHEN cl.seller_id IS NULL THEN 'store:' || cl.store_id
          WHEN ms.linked_store_id IS NOT NULL THEN 'store:' || ms.linked_store_id
          ELSE 'seller:' || cl.store_id || ':' || cl.seller_id END,
        COALESCE(cl.shipping_aud::numeric,st.flat_shipping_aud::numeric)
      FROM card_listings cl JOIN stores st ON st.id=cl.store_id
      LEFT JOIN marketplace_sellers ms ON ms.marketplace_store_id=cl.store_id AND ms.seller_id=cl.seller_id
      WHERE cl.in_stock AND cl.condition IS NOT NULL AND cl.store_id <> 'ebay_au'
        AND cl.scraped_at >= now() - ${LISTING_FRESHNESS_HOURS} * interval '1 hour'
        AND NOT EXISTS(SELECT 1 FROM scrape_runs r WHERE r.store_id=cl.store_id)

    `);
    await tx.execute(sql`
      CREATE TEMP TABLE retailer_prices ON COMMIT DROP AS
      SELECT DISTINCT ON(printing_id, condition, price_type, retailer_key)
        store_id,printing_id,seller_id,condition,price_type,price,retailer_key,original_price,postage
      FROM comparable_offers
      WHERE in_stock AND availability = 'in_stock'
      ORDER BY printing_id, condition, price_type, retailer_key, price, (seller_id IS NULL) DESC, store_id
    `);
    await tx.execute(sql`ANALYZE retailer_prices`);
    // Exact numeric median, including the average of the central two for even samples.
    await tx.execute(sql`
      CREATE TEMP TABLE market_snapshot ON COMMIT DROP AS
      WITH ranked AS (
        SELECT *, row_number() OVER w AS n, count(*) OVER(PARTITION BY printing_id, condition, price_type) AS total
        FROM retailer_prices WINDOW w AS (PARTITION BY printing_id, condition, price_type ORDER BY price, retailer_key)
      ), agg AS (
        SELECT printing_id, condition, price_type, min(price) AS min_price, max(price) AS max_price,
          avg(price) FILTER(WHERE n IN ((total + 1)/2, (total + 2)/2)) AS median_price,
          count(*)::int AS retailers, jsonb_object_agg(retailer_key, price) AS prices,
          (array_agg(original_price ORDER BY price, retailer_key))[1] AS original_price,
          (array_agg(postage ORDER BY price, retailer_key))[1] AS shipping
        FROM ranked GROUP BY printing_id, condition, price_type
      ) SELECT dims.*, a.min_price, a.median_price, a.max_price, COALESCE(a.retailers, 0) AS retailers,
        COALESCE(a.prices, '{}'::jsonb) AS prices, a.original_price, a.shipping
      FROM (SELECT printing_id, condition, price_type,bool_and(historical) AS complete FROM comparable_offers GROUP BY printing_id,condition,price_type) dims
      LEFT JOIN agg a USING(printing_id, condition, price_type)
    `);
    // This session-only input is no longer needed once the snapshot is built.
    await tx.execute(sql`DROP TABLE comparable_offers`);
    await tx.execute(sql`
      INSERT INTO market_daily(printing_id, condition, price_type, recorded_at, min_price, median_price,
        max_price, retailers, cohort)
      SELECT printing_id, condition, price_type, (now() AT TIME ZONE 'Australia/Brisbane')::date,
        min_price, median_price, max_price, retailers, cohort FROM market_snapshot CROSS JOIN market_cohort WHERE complete
      ON CONFLICT(recorded_at, printing_id, condition, price_type) DO UPDATE SET
        min_price = EXCLUDED.min_price, median_price = EXCLUDED.median_price, max_price = EXCLUDED.max_price,
        retailers = EXCLUDED.retailers, cohort = EXCLUDED.cohort, updated_at = now()
    `);
    // One bounded sequential read of the compact daily table; never one history scan per card.
    await tx.execute(sql`
      CREATE TEMP TABLE market_history ON COMMIT DROP AS
      SELECT d.printing_id, d.condition, d.price_type, min(d.min_price) AS low, max(d.min_price) AS high,
        stddev_pop(d.min_price) / NULLIF(avg(d.min_price), 0) AS volatility, count(d.min_price)::int AS samples,
        jsonb_object_agg(((now() AT TIME ZONE 'Australia/Brisbane')::date - d.recorded_at)::text,
          jsonb_build_object('price', d.min_price, 'retailers', d.retailers)) FILTER(WHERE (now() AT TIME ZONE 'Australia/Brisbane')::date - d.recorded_at IN (7,14,30,60,90)) AS days
      FROM market_daily d CROSS JOIN market_cohort c
      WHERE d.recorded_at >= (now() AT TIME ZONE 'Australia/Brisbane')::date - 90
        AND d.recorded_at < (now() AT TIME ZONE 'Australia/Brisbane')::date AND d.cohort = c.cohort
      GROUP BY d.printing_id, d.condition, d.price_type
    `);
    await tx.execute(sql`
      CREATE TEMP TABLE event_summary ON COMMIT DROP AS
      SELECT printing_id, condition, price_type, jsonb_object_agg(period::text, counts) AS events FROM (
        SELECT e.printing_id, e.condition, e.price_type, period,
          jsonb_build_object('restocked', count(DISTINCT (e.retailer_key, e.event_type, (e.observed_at AT TIME ZONE 'UTC' AT TIME ZONE 'Australia/Brisbane')::date)) FILTER(WHERE event_type = 'restocked'),
            'reappeared', count(DISTINCT (e.retailer_key, e.event_type, (e.observed_at AT TIME ZONE 'UTC' AT TIME ZONE 'Australia/Brisbane')::date)) FILTER(WHERE event_type = 'reappeared'),
            'losses', count(DISTINCT (e.retailer_key, e.event_type, (e.observed_at AT TIME ZONE 'UTC' AT TIME ZONE 'Australia/Brisbane')::date)) FILTER(WHERE event_type IN ('out_of_stock', 'disappeared')),
            'initial', count(DISTINCT (e.retailer_key, e.event_type, (e.observed_at AT TIME ZONE 'UTC' AT TIME ZONE 'Australia/Brisbane')::date)) FILTER(WHERE event_type = 'initial')) AS counts
        FROM offer_events e JOIN scrape_runs r ON r.id = e.run_id AND r.reliable AND r.status = 'success'
        CROSS JOIN unnest(ARRAY[7,14,30,60,90]) period
        WHERE e.observed_at >= now() - INTERVAL '90 days'
          AND e.observed_at >= now() - period * INTERVAL '1 day'
        GROUP BY e.printing_id, e.condition, e.price_type, period
      ) counts GROUP BY printing_id, condition, price_type
    `);
    await tx.execute(sql`
      DELETE FROM market_current
    `);
    await tx.execute(sql`
      INSERT INTO market_current(printing_id, condition, price_type, min_price, median_price, max_price,
        retailers, original_price, shipping, metrics)
      SELECT s.printing_id, s.condition, s.price_type, s.min_price, s.median_price, s.max_price,
        s.retailers, s.original_price, s.shipping,
        jsonb_build_object('coverage',CASE WHEN s.complete THEN 'verified' ELSE 'current_only' END,
          'cohort', CASE WHEN s.complete THEN c.cohort ELSE NULL END, 'low', h.low, 'high', h.high, 'volatility', h.volatility,
          'samples', COALESCE(h.samples, 0), 'days', COALESCE(h.days, '{}'::jsonb), 'events', COALESCE(e.events, '{}'::jsonb))
      FROM market_snapshot s LEFT JOIN market_history h ON h.printing_id=s.printing_id AND h.condition=s.condition AND h.price_type=s.price_type AND s.complete
      LEFT JOIN event_summary e ON e.printing_id=s.printing_id AND e.condition=s.condition AND e.price_type=s.price_type CROSS JOIN market_cohort c
    `);
    await tx.execute(
      sql`DELETE FROM market_daily WHERE recorded_at < CURRENT_DATE - 120`,
    );
    await tx.execute(sql`DROP TABLE market_history,event_summary`);
    await tx.execute(
      sql`DELETE FROM offer_events WHERE observed_at < now() - INTERVAL '180 days'`,
    );
    // Keep current identities, not an unbounded cemetery. A return after expiry is a new observation.
    await tx.execute(
      sql`DELETE FROM offer_state WHERE last_seen_at < now() - INTERVAL '180 days'`,
    );
    await tx.execute(
      sql`DELETE FROM scrape_runs WHERE started_at < now() - INTERVAL '180 days'`,
    );
    await tx.execute(sql`DELETE FROM discovery_prices`);
    await tx.execute(sql`
      INSERT INTO discovery_prices(card_id, min_price, retailers)
      SELECT p.card_id, min(r.price), count(DISTINCT r.retailer_key)::int
      FROM retailer_prices r JOIN printings p ON p.id=r.printing_id
      WHERE r.condition='NM' AND r.price_type='sell' AND p.language='en' GROUP BY p.card_id
    `);
    await tx.execute(
      sql`DELETE FROM market_reports WHERE kind <> 'initialization'`,
    );
    await tx.execute(sql`
      CREATE TEMP TABLE set_memberships ON COMMIT DROP AS
      WITH RECURSIVE ancestors AS (
        SELECT set_code,set_code AS root,parent_set_code,ARRAY[set_code] AS path FROM sets
        UNION ALL SELECT a.set_code,p.set_code,p.parent_set_code,a.path || p.set_code
        FROM ancestors a JOIN sets p ON p.set_code=a.parent_set_code WHERE NOT p.set_code=ANY(a.path)
      ), roots AS (SELECT DISTINCT ON(set_code) set_code,root FROM ancestors ORDER BY set_code,cardinality(path) DESC)
      SELECT p.id,p.rarity,p.finish,p.treatment,p.language,d.kind,d.code AS set_code,d.name AS set_name,
        d.type AS set_type,d.parent AS parent_set_code
      FROM printings p LEFT JOIN sets own ON own.set_code=p.set_code LEFT JOIN roots r ON r.set_code=p.set_code
      LEFT JOIN sets parent ON parent.set_code=r.root
      CROSS JOIN LATERAL (VALUES
        ('sets'::text,p.set_code,p.set_name,own.set_type,own.parent_set_code),
        ('set_families'::text,COALESCE(r.root,p.set_code),COALESCE(parent.set_name,p.set_name),COALESCE(parent.set_type,own.set_type),NULL::text)
      ) d(kind,code,name,type,parent)
    `);

    await tx.execute(sql`CREATE INDEX ON set_memberships(id)`);
    await tx.execute(sql`ANALYZE set_memberships`);
    await tx.execute(sql`ANALYZE market_current`);

    await tx.execute(sql`
      INSERT INTO market_reports(kind, key, payload)
      SELECT p.kind, p.set_code || ':' || p.finish || ':' || p.treatment || ':' || p.language,
        jsonb_build_object('set_code', p.set_code, 'name', max(p.set_name), 'finish', p.finish,
          'treatment', p.treatment, 'language', p.language, 'set_type', max(p.set_type),
          'parent', max(p.parent_set_code), 'total', count(*),
          'available', count(m.min_price), 'cost', sum(m.min_price),
          'mythic_average', avg(m.min_price) FILTER(WHERE p.rarity = 'mythic'),
          'retailers', avg(m.retailers) FILTER(WHERE m.min_price IS NOT NULL))
      FROM set_memberships p
      LEFT JOIN market_current m ON m.printing_id = p.id AND m.condition = 'NM' AND m.price_type = 'sell'
      GROUP BY p.kind, p.set_code, p.finish, p.treatment, p.language
    `);
    await tx.execute(sql`
      -- Project and filter the five reference quotes before joining set memberships.
      -- Keeping the large metrics JSON out of that join bounds temporary storage.
      WITH reference_quotes AS MATERIALIZED (
        SELECT m.printing_id,m.min_price,period,
          (m.metrics->'days'->period::text->>'price')::numeric AS reference_price
        FROM market_current m CROSS JOIN unnest(ARRAY[7,14,30,60,90]) period
        WHERE m.condition='NM' AND m.price_type='sell' AND m.min_price IS NOT NULL
          AND (m.metrics->'days'->period::text->>'price')::numeric > 0
      ), paired AS (
        SELECT p.kind,p.set_code || ':' || p.finish || ':' || p.treatment || ':' || p.language AS key,q.period,
          count(*) AS basket,sum(q.min_price) AS current_total,sum(q.reference_price) AS reference_total
        FROM reference_quotes q JOIN set_memberships p ON p.id=q.printing_id
        GROUP BY p.kind,p.set_code,p.finish,p.treatment,p.language,q.period
      ), changes AS (
        SELECT kind,key, jsonb_object_agg('change_' || period, 100*(current_total-reference_total)/NULLIF(reference_total,0))
          || jsonb_object_agg('basket_' || period, basket) AS payload FROM paired GROUP BY kind,key
      ) UPDATE market_reports r SET payload=r.payload || changes.payload FROM changes WHERE r.kind=changes.kind AND r.key=changes.key
    `);
    await tx.execute(sql`
      WITH ratios AS (
        SELECT member.kind,member.set_code || ':' || member.finish || ':' || member.treatment || ':' || member.language AS key,
          avg(f.min_price / n.min_price) AS foil_ratio
        FROM market_current f JOIN printings fp ON fp.id=f.printing_id AND fp.finish='foil'
        JOIN set_memberships member ON member.id=fp.id
        JOIN market_current n ON n.printing_id=regexp_replace(fp.id,'_foil$','') AND n.condition=f.condition AND n.price_type=f.price_type
        JOIN printings np ON np.id=n.printing_id AND np.finish='nonfoil' AND np.language=fp.language
        WHERE f.condition='NM' AND f.price_type='sell' AND f.min_price>0 AND n.min_price>0
        GROUP BY member.kind,member.set_code,member.finish,member.treatment,member.language
      ) UPDATE market_reports r SET payload=r.payload || jsonb_build_object('foil_ratio',ratios.foil_ratio)
      FROM ratios WHERE r.kind=ratios.kind AND r.key=ratios.key
    `);
    await tx.execute(sql`DROP TABLE set_memberships`);
    await tx.execute(sql`
      INSERT INTO market_reports(kind, key, payload)
      SELECT CASE WHEN GROUPING(p.set_code)=1 THEN 'retailers' ELSE 'retailer_sets' END,
        r.retailer_key || CASE WHEN GROUPING(p.set_code)=1 THEN '' ELSE ':' || p.set_code END,
        jsonb_build_object('set_code', CASE WHEN GROUPING(p.set_code)=1 THEN NULL ELSE p.set_code END,
          'name', COALESCE(max(ms.seller_name), max(st.name), r.retailer_key),
          'catalogue', count(DISTINCT r.printing_id) FILTER(WHERE r.price_type = 'sell'), 'sets', count(DISTINCT p.set_code) FILTER(WHERE r.price_type = 'sell'),
          'foils', count(DISTINCT r.printing_id) FILTER(WHERE p.finish <> 'nonfoil' AND r.price_type = 'sell'),
          'exclusive', count(*) FILTER(WHERE m.retailers = 1 AND r.price_type = 'sell'),
          'basket', count(*) FILTER(WHERE m.retailers >= 3 AND m.median_price >= 1 AND r.price_type = 'sell'),
          'median_ratio', avg(r.price / NULLIF(m.median_price,0)) FILTER(WHERE m.retailers >= 3 AND m.median_price >= 1 AND r.price_type = 'sell'),
          'buylist_basket', count(*) FILTER(WHERE r.price_type='buylist' AND m.retailers >= 3 AND m.median_price >= 1),
          'buylist_ratio', avg(r.price / NULLIF(m.median_price,0)) FILTER(WHERE r.price_type='buylist' AND m.retailers >= 3 AND m.median_price >= 1))
      FROM retailer_prices r JOIN printings p ON p.id = r.printing_id
      JOIN market_current m ON m.printing_id = r.printing_id AND m.condition = r.condition AND m.price_type = r.price_type
      LEFT JOIN stores st ON st.id = r.store_id
      LEFT JOIN marketplace_sellers ms ON ms.marketplace_store_id = r.store_id AND ms.seller_id = r.seller_id
      WHERE r.condition = 'NM'
      GROUP BY GROUPING SETS((r.retailer_key), (r.retailer_key,p.set_code))
    `);
    // Only attributed card identities and aggregated counts are published, never customer query text.
    await tx.execute(sql`
      INSERT INTO market_reports(kind, key, payload)
      SELECT 'searches', card_id, jsonb_build_object('count', count(*),
        'recent', count(*) FILTER(WHERE searched_at >= now() - INTERVAL '7 days'),
        'previous', count(*) FILTER(WHERE searched_at < now() - INTERVAL '7 days'))
      FROM card_searches WHERE searched_at >= now() - INTERVAL '14 days' AND card_id IS NOT NULL
      GROUP BY card_id HAVING count(*) >= 10
    `);
    // Only the final basket lookup needs this large temporary index.
    await tx.execute(sql`CREATE INDEX ON retailer_prices(printing_id, condition, price_type, retailer_key)`);
    // Freeze once: up to 500 deterministic, multi-retailer English NM printings that each
    // have 14 days of stable source coverage. Never replace a missing member to rescue an index.
    await tx.execute(sql`
      WITH eligible AS MATERIALIZED (
        SELECT p.id, m.min_price, c.cohort, s.prices, p.finish, p.rarity, p.set_code, cards.legalities
        FROM market_current m JOIN printings p ON p.id = m.printing_id JOIN cards ON cards.id = p.card_id
        JOIN market_snapshot s USING(printing_id, condition, price_type) CROSS JOIN market_cohort c
        WHERE NOT EXISTS(SELECT 1 FROM market_index_basket) AND m.condition = 'NM' AND m.price_type = 'sell'
          AND p.language = 'en' AND m.min_price >= 1 AND m.retailers >= 3
          AND (SELECT count(*) FROM market_daily d WHERE d.printing_id = m.printing_id AND d.condition = 'NM'
            AND d.price_type = 'sell' AND d.cohort = c.cohort AND d.retailers >= 3 AND d.min_price >= 1) >= 14
        ORDER BY p.id LIMIT 500
      ) INSERT INTO market_index_basket(printing_id, base_price, cohort, base_date, segments, retailer_keys)
      SELECT id, min_price, cohort, (now() AT TIME ZONE 'Australia/Brisbane')::date,
        ARRAY['overall', finish, rarity, 'set:' || set_code]
          || CASE WHEN legalities->>'commander' = 'legal' THEN ARRAY['commander'] ELSE ARRAY[]::text[] END
          || CASE WHEN legalities->>'standard' = 'legal' THEN ARRAY['standard'] ELSE ARRAY[]::text[] END,
        ARRAY(SELECT jsonb_object_keys(prices))
      FROM eligible WHERE (SELECT count(*) FROM eligible) >= 30
    `);
    await tx.execute(
      sql`DELETE FROM market_index_daily WHERE recorded_at = (now() AT TIME ZONE 'Australia/Brisbane')::date`,
    );
    await tx.execute(sql`
      INSERT INTO market_index_daily(segment, recorded_at, value, members)
      SELECT segment, (now() AT TIME ZONE 'Australia/Brisbane')::date,
        100 * avg(priced.price / b.base_price), count(*)::int
      FROM market_index_basket b CROSS JOIN unnest(b.segments) segment
      LEFT JOIN LATERAL (
        SELECT min(r.price) AS price FROM retailer_prices r WHERE r.printing_id = b.printing_id
          AND r.condition = 'NM' AND r.price_type = 'sell' AND r.retailer_key = ANY(b.retailer_keys)
        HAVING count(*) = cardinality(b.retailer_keys)
      ) priced ON true
      GROUP BY segment HAVING count(priced.price) = count(*) AND count(*) >= 10
        AND max(b.base_date) <= (now() AT TIME ZONE 'Australia/Brisbane')::date - 7
      ON CONFLICT(segment, recorded_at) DO UPDATE SET value = EXCLUDED.value, members = EXCLUDED.members
    `);
    await tx.execute(sql`
      INSERT INTO market_reports(kind, key, payload)
      SELECT 'index', segment, jsonb_build_object('value', value, 'members', members, 'date', recorded_at)
      FROM market_index_daily WHERE recorded_at = (now() AT TIME ZONE 'Australia/Brisbane')::date
    `);
    await tx.execute(sql`
      INSERT INTO market_reports(kind,key,payload,updated_at) VALUES('initialization','market','{}'::jsonb,clock_timestamp())
      ON CONFLICT(kind,key) DO UPDATE SET updated_at=EXCLUDED.updated_at
    `);
    await tx.execute(sql`ANALYZE market_current`);
  });
  logger.info(
    { duration_ms: Date.now() - started },
    "Prospective market rollups refreshed",
  );
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  refreshMarket()
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error({ err }, "Market refresh failed");
      process.exit(1);
    });
}
