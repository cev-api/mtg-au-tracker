import { describe, expect, it } from "vitest";
import { parseSupplementary } from "./supplementary.js";
describe("reviewed supplementary catalogue", () => {
  it("rejects unreviewed or untraceable products", () => {
    expect(() => parseSupplementary([{ id: "supplementary:box", name: "Box" }])).toThrow(/review/);
    expect(() => parseSupplementary([{ reviewed: true, id: "bad", name: "Box", evidence: "retailer" }])).toThrow(/stable/);
  });
  it("accepts only reviewed entries and preserves their evidence", () => {
    const row = { reviewed: true, id: "supplementary:box", name: "Box", evidence: "Manufacturer listing" };
    expect(parseSupplementary([row])[0]).toMatchObject({ id: row.id, source: "supplementary", sourceData: row, boosterCount: null });
  });
});
