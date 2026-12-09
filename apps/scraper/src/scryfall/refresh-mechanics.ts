import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { extractMechanics, MECHANICS_VERSION } from "@mtg-au/shared";
import { db } from "../lib/db.js";
import { logger } from "../lib/logger.js";

export async function refreshMechanics(): Promise<void> {
  // Keyset batches are resumable and only changed rules or versions are extracted.
  let after = "";
  let refreshed = 0;
  for (;;) {
    const cards = await db.execute<{
      id: string;
      name: string;
      oracle_text: string | null;
    }>(sql`
      SELECT c.id, c.name, c.oracle_text FROM cards c LEFT JOIN card_mechanics m ON m.card_id = c.id
      WHERE c.id > ${after} AND (m.card_id IS NULL OR m.version <> ${MECHANICS_VERSION}
        OR m.source_text <> c.name || E'\n' || COALESCE(c.oracle_text, '')) ORDER BY c.id LIMIT 500
    `);
    if (!cards.length) break;
    const values = cards.map((c) => {
      const m = extractMechanics(c.oracle_text, c.name);
      return sql`(${c.id}, ${m.version}, ${c.name + "\n" + (c.oracle_text ?? "")},
        ARRAY[${sql.join(
          m.tags.map((tag) => sql`${tag}`),
          sql`, `,
        )}]::text[], ${JSON.stringify(m.abilities)}::jsonb)`;
    });
    await db.execute(sql`
      INSERT INTO card_mechanics(card_id, version, source_text, tags, abilities)
      VALUES ${sql.join(values, sql`, `)}
      ON CONFLICT(card_id) DO UPDATE SET version = EXCLUDED.version, source_text = EXCLUDED.source_text,
        tags = EXCLUDED.tags, abilities = EXCLUDED.abilities, updated_at = now()
      WHERE card_mechanics.version IS DISTINCT FROM EXCLUDED.version OR card_mechanics.source_text IS DISTINCT FROM EXCLUDED.source_text
    `);
    refreshed += cards.length;
    after = cards[cards.length - 1].id;
    logger.info(
      { after, count: cards.length },
      "Mechanical features refreshed",
    );
  }
  await db.execute(sql`
    INSERT INTO market_reports(kind,key,payload,updated_at)
    VALUES('initialization','mechanics',jsonb_build_object('version',${MECHANICS_VERSION}::int),clock_timestamp())
    ON CONFLICT(kind,key) DO UPDATE SET payload=EXCLUDED.payload,updated_at=EXCLUDED.updated_at
    WHERE ${refreshed > 0} OR market_reports.payload IS DISTINCT FROM EXCLUDED.payload
  `);
  if (refreshed) {
    // Finish the bounded GIN pending-list merge after import, rather than on a customer's first query.
    await db.execute(
      sql`SELECT gin_clean_pending_list('card_mechanics_tags_idx'::regclass)`,
    );
    await db.execute(sql`ANALYZE card_mechanics`);
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  refreshMechanics()
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error({ err }, "Feature refresh failed");
      process.exit(1);
    });
}
