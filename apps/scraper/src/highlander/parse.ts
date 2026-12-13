import * as cheerio from "cheerio";

export type PointEntry = { name: string; points: number; companionOnly: boolean };

export function resolvePoints(entries: PointEntry[], cards: { id: string; name: string; flavor_name: string | null }[]) {
  const lookup = new Map<string, Set<string>>();
  const canonical = new Map<string, Set<string>>();
  for (const row of cards) {
    const canonicalKey = normaliseName(row.name);
    const canonicalIds = canonical.get(canonicalKey) ?? new Set<string>();
    canonicalIds.add(row.id); canonical.set(canonicalKey, canonicalIds);
    for (const name of [row.name, row.flavor_name, ...row.name.split(" // ")]) {
      if (!name) continue;
      const key = normaliseName(name);
      const ids = lookup.get(key) ?? new Set<string>();
      ids.add(row.id); lookup.set(key, ids);
    }
  }
  const points: Record<string, { points: number; companionOnly: boolean }> = {};
  const unmatched: string[] = [];
  for (const entry of entries) {
    const name = normaliseName(entry.name);
    const ids = canonical.get(name) ?? lookup.get(name);
    if (!ids || ids.size !== 1) { unmatched.push(entry.name); continue; }
    const id = [...ids][0];
    if (points[id]) throw new Error(`Multiple 7PH names resolve to one card: ${entry.name}`);
    points[id] = { points: entry.points, companionOnly: entry.companionOnly };
  }
  return { points, unmatched };
}

export function normaliseName(name: string): string {
  return name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[’‘]/g, "'")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Fail closed if the official list structure changes or is incomplete. */
export function parsePointsPage(html: string): { date: string; entries: PointEntry[] } {
  const $ = cheerio.load(html);
  const dateText = $("body").text().match(/Last updated\s+(\d{1,2}\s+[A-Za-z]+\s+\d{4})/i)?.[1];
  const date = dateText && new Date(`${dateText} 00:00:00 UTC`);
  if (!date || Number.isNaN(date.valueOf())) throw new Error("Missing official list date");
  const entries: PointEntry[] = [];
  const seenLevels = new Set<number>();
  $("h5").each((_, heading) => {
    const match = $(heading).text().trim().match(/^(\d+) Points?$/i);
    if (!match) return;
    const level = Number(match[1]);
    if (seenLevels.has(level)) throw new Error("Duplicate points category");
    seenLevels.add(level);
    const widget = $(heading).closest(".elementor-widget");
    const body = widget.next(".elementor-widget-text-editor").find("p").first();
    if (!body.length) throw new Error(`Missing ${level}-point list`);
    body.find("br").replaceWith("\n");
    for (const line of body.text().split("\n")) {
      const name = line.trim();
      if (name) entries.push({ name: name.replace(/\*$/, "").trim(), points: level, companionOnly: name.endsWith("*") });
    }
  });
  if (![1, 2, 3, 4, 5].every((level) => seenLevels.has(level)) || entries.length < 40) throw new Error("Incomplete official points list");
  if (new Set(entries.map((entry) => normaliseName(entry.name))).size !== entries.length) throw new Error("Duplicate points-list card");
  return { date: date.toISOString().slice(0, 10), entries };
}

/** Read only the explicitly labelled changes section, never the cards merely discussed. */
export function applyAnnouncement(entries: PointEntry[], html: string): PointEntry[] {
  const $ = cheerio.load(html);
  const heading = $("h2,h3,h4").filter((_, el) => $(el).text().trim().toLowerCase() === "changes").first();
  if (!heading.length) throw new Error("Announcement has no identifiable changes section");
  const changes: string[] = [];
  let node = heading.next();
  while (node.length && !node.is("hr,h2,h3,h4")) {
    node.find("br").replaceWith("\n");
    const value = node.text().trim();
    if (value) changes.push(...value.split(/\n/).map((s) => s.trim()).filter(Boolean));
    node = node.next();
  }
  if (!changes.length) throw new Error("Announcement changes section empty");
  const result = entries.map((entry) => ({ ...entry }));
  for (const change of changes) {
    const match = change.match(/^(.+?)\s*\([+-]\d+\s+to\s+(\d+)\)$/i);
    if (!match) throw new Error(`Unrecognised points change: ${change}`);
    const name = match[1].trim();
    const points = Number(match[2]);
    const existing = result.find((entry) => normaliseName(entry.name) === normaliseName(name));
    if (existing?.companionOnly) throw new Error(`Companion-only change requires explicit interpretation: ${name}`);
    if (existing) existing.points = points;
    else result.push({ name, points, companionOnly: false });
  }
  return result;
}
