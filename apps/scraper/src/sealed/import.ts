import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { db, schema } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { parseSetList } from "./catalogue.js";
import { parseSupplementary } from "./supplementary.js";

const log = logger.child({ component: "mtgjson-sealed" });
const SET_LIST_URL = "https://mtgjson.com/api/v5/SetList.json";

/** Refresh only MTGJSON records, retaining identities and supplementary rows. */
export async function importSealedCatalogue(): Promise<number> {
  const response = await fetch(SET_LIST_URL, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`MTGJSON request failed: ${response.status}`);
  const mtgjsonProducts = parseSetList(await response.json());
  const reviewed = parseSupplementary(JSON.parse(await readFile(new URL("./supplementary.json", import.meta.url), "utf8")));
  const products = [...mtgjsonProducts, ...reviewed];
  await db.transaction(async (tx) => {
    for (let i = 0; i < products.length; i += 200) {
      await tx.insert(schema.sealedProducts).values(products.slice(i, i + 200)).onConflictDoUpdate({
        target: schema.sealedProducts.id,
        set: {
          name: sql`excluded.name`, setCode: sql`excluded.set_code`, setName: sql`excluded.set_name`,
          category: sql`excluded.category`, subtype: sql`excluded.subtype`, releaseDate: sql`excluded.release_date`,
          cardCount: sql`excluded.card_count`, productSize: sql`excluded.product_size`, boosterCount: sql`excluded.booster_count`,
          identifiers: sql`excluded.identifiers`, contents: sql`excluded.contents`, sourceData: sql`excluded.source_data`,
          updatedAt: sql`now()`,
        },
        setWhere: sql`${schema.sealedProducts.source} = excluded.source AND ${schema.sealedProducts.game} = excluded.game`,
      });
    }
  });
  log.info({ mtgjson: mtgjsonProducts.length, supplementary: reviewed.length }, "Sealed catalogue refreshed");
  return products.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  importSealedCatalogue().then(() => process.exit(0)).catch((err) => {
    log.error({ err }, "MTGJSON sealed catalogue import failed");
    process.exit(1);
  });
}
