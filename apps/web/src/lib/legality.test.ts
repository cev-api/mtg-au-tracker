import { describe, expect, it } from "vitest";
import {
  cardLegalityStatus,
  cardMatchesLegality,
  filterCardsByLegality,
  highlanderLegalityStatus,
  legalityOptionCounts,
  legalityValueLabel,
  parseLegalityFilter,
  type LegalityCardData,
} from "./legality.js";

describe("legality filters", () => {
  const card = (legalities: Record<string, string>, highlanderPoints: LegalityCardData["highlanderPoints"] = null): LegalityCardData => ({
    legalities,
    highlanderPoints,
  });

  it("validates and dedupes format/status values", () => {
    expect(parseLegalityFilter("standard:banned, modern:restricted,standard:banned")).toEqual([
      "standard:banned", "modern:restricted",
    ]);
    expect(parseLegalityFilter("bogus:legal,standard:maybe,legacy")).toEqual([]);
    expect(parseLegalityFilter("highlander:companion,highlander:3")).toEqual([
      "highlander:companion", "highlander:3",
    ]);
  });

  it("matches banned standard, not-legal pioneer, restricted modern and legal legacy", () => {
    const bannedStandard = card({ standard: "banned", pioneer: "not_legal", modern: "restricted", legacy: "legal" });
    expect(cardMatchesLegality(bannedStandard, ["standard:banned"])).toBe(true);
    expect(cardMatchesLegality(bannedStandard, ["pioneer:not_legal"])).toBe(true);
    expect(cardMatchesLegality(bannedStandard, ["modern:restricted"])).toBe(true);
    expect(cardMatchesLegality(bannedStandard, ["legacy:legal"])).toBe(true);
    expect(cardMatchesLegality(bannedStandard, ["standard:legal"])).toBe(false);
    expect(cardMatchesLegality(bannedStandard, ["standard:banned", "legacy:legal"])).toBe(true);
    expect(cardMatchesLegality(bannedStandard, ["standard:banned", "legacy:banned"])).toBe(false);
  });

  it("treats missing format data as not legal and ORs statuses within one format", () => {
    const missing = card({});
    expect(cardLegalityStatus(missing, "standard")).toBe("not_legal");
    expect(cardMatchesLegality(missing, ["standard:not_legal"])).toBe(true);
    const modern = card({ modern: "banned" });
    expect(cardMatchesLegality(modern, ["modern:banned", "modern:restricted"])).toBe(true);
  });

  it("derives Australian Highlander points, companion-only and banned statuses", () => {
    expect(highlanderLegalityStatus({ vintage: "legal" }, null)).toBe("0");
    expect(highlanderLegalityStatus({ vintage: "restricted" }, { points: 3, companionOnly: false })).toBe("3");
    expect(highlanderLegalityStatus({ vintage: "legal" }, { points: 3, companionOnly: true })).toBe("companion");
    expect(highlanderLegalityStatus({ vintage: "banned" }, null)).toBe("banned");
    expect(highlanderLegalityStatus({ vintage: "not_legal" }, null)).toBe("not_legal");
    expect(cardMatchesLegality(card({ vintage: "legal" }, { points: 2, companionOnly: false }), ["highlander:2"])).toBe(true);
    expect(cardMatchesLegality(card({ vintage: "legal" }, { points: 2, companionOnly: true }), ["highlander:companion"])).toBe(true);
  });

  it("filters card lists and counts every format/status option", () => {
    const cards = [
      card({ standard: "legal", legacy: "legal", vintage: "legal" }),
      card({ standard: "banned", legacy: "legal", vintage: "banned" }),
      card({ standard: "not_legal", legacy: "banned", vintage: "legal" }, { points: 4, companionOnly: false }),
    ];
    expect(filterCardsByLegality(cards, ["standard:banned"])).toEqual([cards[1]]);
    const counts = legalityOptionCounts(cards);
    expect(counts["standard:legal"]).toBe(1);
    expect(counts["standard:banned"]).toBe(1);
    expect(counts["legacy:legal"]).toBe(2);
    expect(counts["highlander:0"]).toBe(1);
    expect(counts["highlander:4"]).toBe(1);
    expect(counts["highlander:banned"]).toBe(1);
  });

  it("labels formatted values", () => {
    expect(legalityValueLabel("standard:banned")).toBe("Standard: Banned");
    expect(legalityValueLabel("highlander:3")).toBe("Australian Highlander (7PH): 3 pts");
  });
});
