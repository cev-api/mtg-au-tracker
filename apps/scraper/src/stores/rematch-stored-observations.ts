/** Read-only rematch of sufficiently complete unmatched rows; never verifies stock. */
import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";
import { CardMatcher } from "../matching/card-matcher.js";
import { matchSourceCard } from "../matching/match-source-card.js";
import { mapProduct } from "./shopify.js";
import { STORE_REGISTRY } from "./stores.config.js";

async function main() {
  const id = process.argv[2];
  if (id !== "hoko_collectables" && id !== "urban_empire") throw new Error("Choose hoko_collectables or urban_empire");
  const store = STORE_REGISTRY.find((s) => s.id === id)!;
  const config = { id, baseUrl: store.baseUrl, ...store.shopify! };
  const rows = await db.execute<{ raw_name: string; raw_set_name: string | null; raw_price: string | null; source_url: string }>(sql`
    SELECT raw_name, raw_set_name, raw_price, source_url FROM unmatched_cards WHERE store_id = ${id} ORDER BY source_url
  `);
  const matcher = new CardMatcher();
  await matcher.build();
  let considered = 0, matched = 0, insufficient = 0;
  for (const [index, row] of rows.entries()) {
    // Old observations often contain neither the variant finish nor the number.
    // Never infer a nonfoil or an inventory status from those missing fields.
    if (!/\b(?:non[ -]?foil|foil|etched)\b/i.test(row.raw_name)) { insufficient++; continue; }
    const cards = mapProduct({ id: index + 1, title: row.raw_name, handle: "stored-observation",
      product_type: config.productTypes?.[0] ?? "Singles", tags: [], options: [],
      variants: [{ id: index + 1, title: "Default Title", sku: null, price: row.raw_price ?? "1", available: false,
        inventory_quantity: 0, option1: null, option2: null, option3: null }] }, config);
    const card = cards[0];
    if (!card) { insufficient++; continue; }
    card.setName ??= row.raw_set_name;
    if (!card.collectorNumber || (!card.setCode && !card.setName)) { insufficient++; continue; }
    considered++;
    const result = matchSourceCard(matcher, card, true);
    if (result.printingId) { matched++; console.log(JSON.stringify({ url: row.source_url, printingId: result.printingId, name: card.rawName })); }
  }
  console.log(JSON.stringify({ source: id, rows: rows.length, considered, matched, insufficient, mode: "read-only; no stock verification" }));
}

main().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
