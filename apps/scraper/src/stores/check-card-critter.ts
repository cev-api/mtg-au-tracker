/** Read-only live sample: robots, one catalogue and at most three products. No DB writes. */
import { CardMatcher } from "../matching/card-matcher.js";
import { matchSourceCard } from "../matching/match-source-card.js";
import { CardCritterScraper, CARD_CRITTER_ORIGIN, cardCritterRobotsAllows, parseCardCritterCatalogue, parseCardCritterProduct } from "./cardcritter.js";

class SampleClient extends CardCritterScraper {
  read(url: string) { return this.fetchHtmlDirect(url, "ScryMarket/1.0 (bounded public HTML validation)"); }
}
async function main() {
  const client = new SampleClient();
  try {
    const matcher = new CardMatcher(); await matcher.build();
    const robots = await client.read(CARD_CRITTER_ORIGIN + "/robots.txt");
    const read = (url: string) => {
      const u = new URL(url);
      if (!cardCritterRobotsAllows(robots, u.pathname + u.search)) throw new Error("Sample URL disallowed");
      return client.read(url);
    };
    const url = CARD_CRITTER_ORIGIN + "/mtg?stock=1";
    const catalogue = parseCardCritterCatalogue(await read(url), url);
    let matched = 0, unmatched = 0, offers = 0;
    const examples = [];
    for (const productUrl of catalogue.urls.slice(0, 3)) {
      const rows = parseCardCritterProduct(await read(productUrl), productUrl);
      for (const card of rows) {
        offers++;
        const result = matchSourceCard(matcher, card, true);
        result.printingId ? matched++ : unmatched++;
        examples.push({ ...card, printing: result.printingId });
      }
    }
    console.log(JSON.stringify({ store: "card_critter", products: Math.min(3, catalogue.urls.length), offers, matched, unmatched,
      catalogueTotal: catalogue.total, next: catalogue.next, completeCrawl: false, examples }));
  } finally { await client.close(); }
}
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
