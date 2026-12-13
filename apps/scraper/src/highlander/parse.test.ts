import { describe, expect, it } from "vitest";
import { applyAnnouncement, normaliseName, parsePointsPage, resolvePoints } from "./parse.js";

function list(): string {
  return `<p>Last updated 3 October 2026</p>${[5, 4, 3, 2, 1].map((points) =>
    `<div class="elementor-widget"><h5>${points} Points</h5></div><div class="elementor-widget-text-editor"><p>${Array.from({ length: 10 }, (_, n) => `Card ${points}-${n}`).join("<br>")}</p></div>`).join("")}`;
}

describe("official Australian Highlander points parsing", () => {
  it("parses a complete list and companion-only entries", () => {
    const parsed = parsePointsPage(list().replace("Card 5-0", "Companion*"));
    expect(parsed.date).toBe("2026-10-03");
    expect(parsed.entries).toContainEqual({ name: "Companion", points: 5, companionOnly: true });
  });
  it("refuses truncated or duplicate data", () => {
    expect(() => parsePointsPage(list().replace("Last updated", "Old"))).toThrow();
    expect(() => parsePointsPage(list().replace("1 Points", "2 Points"))).toThrow();
  });
  it("applies changes and never reads cards merely discussed", () => {
    const entries = parsePointsPage(list()).entries;
    const result = applyAnnouncement(entries, "<h2>Changes</h2><p>Card 1-0 (+1 to 2)<br>New Card (+1 to 1)</p><hr><h2>Discussion</h2><p>Card 1-1 (+1 to 2)</p>");
    expect(result.find((e) => e.name === "Card 1-0")?.points).toBe(2);
    expect(result.find((e) => e.name === "New Card")?.points).toBe(1);
    expect(result.find((e) => e.name === "Card 1-1")?.points).toBe(1);
    expect(() => applyAnnouncement(entries, "<h2>Changes</h2><p>unrecognised</p>")).toThrow();
    expect(() => applyAnnouncement([{ name: "Companion", points: 3, companionOnly: true }], "<h2>Changes</h2><p>Companion (+1 to 4)</p>" )).toThrow();
  });
  it("normalises punctuation and diacritics", () => {
    expect(normaliseName("Yawgmoth’s Will")).toBe(normaliseName("Yawgmoth's Will"));
  });
  it("prefers a full canonical name over an ambiguous card-face alias", () => {
    const result = resolvePoints([{ name: "Channel", points: 2, companionOnly: false }], [
      { id: "canonical", name: "Channel", flavor_name: null },
      { id: "face", name: "Other // Channel", flavor_name: null },
    ]);
    expect(result.unmatched).toEqual([]);
    expect(result.points.canonical?.points).toBe(2);
  });
  it("fails to resolve genuinely ambiguous aliases", () => {
    const result = resolvePoints([{ name: "Alias", points: 1, companionOnly: false }], [
      { id: "a", name: "A", flavor_name: "Alias" },
      { id: "b", name: "B", flavor_name: "Alias" },
    ]);
    expect(result.unmatched).toEqual(["Alias"]);
  });
});
