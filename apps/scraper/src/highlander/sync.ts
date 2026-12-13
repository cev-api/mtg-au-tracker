import { sql } from "drizzle-orm";
import { db } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { SCRYFALL_USER_AGENT } from "../lib/config.js";
import { applyAnnouncement, parsePointsPage, resolvePoints } from "./parse.js";

const log = logger.child({ component: "australian-highlander" });
const root = "https://7ph.com.au/";
type Post = { date: string; link: string; title: { rendered: string }; content: { rendered: string } };

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { headers: { "User-Agent": SCRYFALL_USER_AGENT }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`7PH request failed: ${response.status}`);
  return response.text();
}

export async function syncAustralianHighlander(): Promise<void> {
  const page = parsePointsPage(await fetchText(root));
  // Fetch every matching announcement newer than the list. A full page of results
  // signals possible truncation, so never publish a guessed partial list.
  const url = new URL("wp-json/wp/v2/posts", root);
  url.searchParams.set("search", "points announcement");
  url.searchParams.set("after", `${page.date}T23:59:59`);
  url.searchParams.set("per_page", "100");
  url.searchParams.set("_fields", "date,link,title,content");
  const posts = JSON.parse(await fetchText(url.href)) as Post[];
  if (!Array.isArray(posts) || posts.length >= 100) throw new Error("Incomplete 7PH announcements response");
  let entries = page.entries;
  let latestDate = page.date;
  for (const post of posts.sort((a, b) => a.date.localeCompare(b.date))) {
    if (!post.link.startsWith(`${root}points-update/`) || !/points announcement/i.test(post.title?.rendered ?? "")) continue;
    if (!post.content?.rendered || !/^\d{4}-\d{2}-\d{2}/.test(post.date)) throw new Error("Invalid 7PH announcement");
    entries = applyAnnouncement(entries, post.content.rendered);
    latestDate = post.date.slice(0, 10);
  }
  const rows = await db.execute<{ id: string; name: string; flavor_name: string | null }>(sql`
    SELECT c.id, c.name, p.flavor_name FROM cards c LEFT JOIN printings p ON p.card_id = c.id AND p.flavor_name IS NOT NULL
  `);
  const { points, unmatched } = resolvePoints(entries, [...rows]);
  // A partial resolution cannot support inferring zero for unlisted cards.
  if (unmatched.length) { log.warn({ unmatched }, "7PH card names unmatched or ambiguous; retaining last valid snapshot"); throw new Error(`Unresolved 7PH cards: ${unmatched.length}`); }
  const previous = await db.execute<{ matched: number; source_date: string }>(sql`SELECT matched, source_date FROM australian_highlander_snapshot WHERE id = 1`);
  if (previous[0] && (entries.length < previous[0].matched * 0.8 || latestDate < String(previous[0].source_date).slice(0, 10))) {
    throw new Error("7PH dataset unexpectedly shrank or regressed; retaining last valid snapshot");
  }
  await db.execute(sql`
    INSERT INTO australian_highlander_snapshot (id, points, updated_at, source_date, source_url, matched, unmatched)
    VALUES (1, ${JSON.stringify(points)}::jsonb, now(), ${latestDate}::date, ${root}, ${entries.length}, '[]'::jsonb)
    ON CONFLICT (id) DO UPDATE SET points = excluded.points, updated_at = excluded.updated_at,
      source_date = excluded.source_date, source_url = excluded.source_url, matched = excluded.matched, unmatched = excluded.unmatched
  `);
  log.info({ pointed: entries.length, sourceDate: latestDate }, "Australian Highlander points synchronised");
}
