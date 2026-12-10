/** Read-only compatibility check. Samples at most one small page per configured scope. */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { CardMatcher } from "../matching/card-matcher.js";
import { matchSourceCard } from "../matching/match-source-card.js";
import {
  buildProductQuery, COLLECTION_QUERY, GRAPHQL_VARIANT_LIMIT, parseCollectionPage, parseProductsPage,
  PRODUCTS_QUERY, storefrontUrl, type CollectionResponse, type StorefrontResponse,
} from "./shopify-graphql.js";
import { mapProduct } from "./shopify.js";
import { mapWithConcurrency } from "../lib/utils.js";
import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";
import { findPublishedFinishConflicts, type PublishedFinish } from "./finish-audit.js";
import type { ScrapedCard } from "@mtg-au/shared";
import { STORE_REGISTRY } from "./stores.config.js";

async function main() {
  const secretLair = process.argv.includes("--secret-lair");
  const all = process.argv.includes("--all");
  const ids = process.argv.slice(2).filter((arg) => arg !== "--secret-lair" && arg !== "--all");
  const stores = STORE_REGISTRY.filter((store) => (all ? store.scraperEnabled : ids.includes(store.id)) && store.shopify);
  if (!all && (!ids.length || stores.length !== new Set(ids).size)) {
    throw new Error("Supply one or more registered Shopify store IDs");
  }
  const matcher = new CardMatcher();
  const snapshot = process.env.PRINTING_INDEX_SNAPSHOT;
  if (snapshot) {
    const entries = gunzipSync(readFileSync(snapshot)).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
    matcher.buildForTesting(entries);
  } else {
    await matcher.build();
  }

  await mapWithConcurrency(stores, 3, async (store) => {
    let legacyMatched = 0, strictMatched = 0, legacyOnly = 0, changedPrinting = 0;
    const config = { id: store.id, baseUrl: store.baseUrl, ...store.shopify! };
    const start = performance.now();
    try {
      const handles = config.collectionHandles ?? (config.collectionHandle ? [config.collectionHandle] : []);
      const scopes: ({ handle: string } | { query: string })[] = handles.length ? handles.map((handle) => ({ handle })) :
        (config.productTypes ?? [null]).map((type) => ({ query: buildProductQuery(type) }));
      if (secretLair) {
        for (const type of config.productTypes ?? []) scopes.push({ query: `${buildProductQuery(type)} AND title:"Secret Lair"` });
      }
      const seen = new Set<number>();
      let variants = 0, matched = 0, unmatched = 0, inStockMatched = 0;
      const examples: object[] = [];
      const offers: ScrapedCard[] = [];
      for (const scope of scopes) {
        if (seen.size) await new Promise((resolve) => setTimeout(resolve, 1_000));
        const response = await fetch(storefrontUrl(config.baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": "ScryMarket (Shopify compatibility check)" },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({
            query: "handle" in scope ? COLLECTION_QUERY : PRODUCTS_QUERY,
            variables: { ...scope, cursor: null, pageSize: 12, variantLimit: GRAPHQL_VARIANT_LIMIT },
          }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body: unknown = await response.json();
        const page = "handle" in scope
          ? parseCollectionPage(body as CollectionResponse, scope.handle!)
          : parseProductsPage(body as StorefrontResponse, scope.query!);
        if (page.truncatedVariantProducts) throw new Error("Sample contains a truncated variant list");
        for (const product of page.products) {
          if (seen.has(product.id)) continue;
          seen.add(product.id);
          variants += product.variants.length;
          for (const card of mapProduct(product, config)) {
            offers.push(card);
            const legacy = matcher.match(card, false);
            const strict = matchSourceCard(matcher, card, true);
            if (legacy.printingId) legacyMatched++;
            if (strict.printingId) strictMatched++;
            if (legacy.printingId && !strict.printingId) legacyOnly++;
            if (legacy.printingId && strict.printingId && legacy.printingId !== strict.printingId) changedPrinting++;
            const result = config.strictMatching ? strict : legacy;
            if (result.printingId) {
              matched++;
              if (card.inStock) inStockMatched++;
            } else {
              unmatched++;
            }
            if (examples.length < 4) examples.push({
              title: product.title, set: card.setCode ?? card.setName, collector: card.collectorNumber,
              finish: card.finish, price: card.price, inStock: card.inStock, printing: result.printingId,
            });
          }
        }
      }
      const urls = [...new Set(offers.map((o) => o.sourceUrl.split("?")[0]))];
      const published = urls.length ? await db.execute<PublishedFinish>(sql`
        SELECT sp.url,sp.price_aud AS price,sp.in_stock AS "inStock",sp.condition,p.finish
        FROM store_prices sp JOIN printings p ON p.id=sp.printing_id
        WHERE sp.store_id=${store.id} AND split_part(sp.url,'?',1)=ANY(ARRAY[${sql.join(urls.map((u) => sql`${u}`),sql`, `)}]::text[])
      `) : [];
      const conflicts = findPublishedFinishConflicts(offers,published);
      console.log(JSON.stringify({ legacyFinishConflicts: conflicts.length, conflicts: conflicts.slice(0,4), store: store.id, products: seen.size, variants, rejected: variants - matched - unmatched, matched, unmatched,
        inStockMatched, legacyMatched, strictMatched, legacyOnly, changedPrinting,
        seconds: Number(((performance.now() - start) / 1000).toFixed(2)), examples }));
    } catch (error) {
      console.error(JSON.stringify({ store: store.id, error: String(error) }));
      process.exitCode = 1;
    }
  });
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
