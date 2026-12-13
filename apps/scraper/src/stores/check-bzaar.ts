/** Bounded read-only probe; never writes or reconciles inventory. */
import { BzaarScraper } from "./bzaar.js";
const limit = Number(process.argv[2] ?? "3"), offset = Number(process.argv[3] ?? "0");
const scraper = new BzaarScraper(limit, offset);
try { for await (const offer of scraper.scrapeAll()) console.log(JSON.stringify(offer)); }
finally { await scraper.close(); }
