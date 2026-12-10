import { describe, expect, it } from "vitest";
import { requestedPrinting, resolvePrinting } from "./printing-selection";

const printings = [
  { id: "standard", collectorNumber: "204", finish: "nonfoil", image: "original.jpg" },
  { id: "borderless", collectorNumber: "352", finish: "nonfoil", image: "alternate.jpg" },
  { id: "foil", collectorNumber: "204", finish: "foil", image: "original.jpg" },
  { id: "borderless-foil", collectorNumber: "352", finish: "foil", image: "alternate.jpg" },
  { id: "another-borderless-foil", collectorNumber: "353", finish: "foil", image: "other-art.jpg" },
];

describe("exact printing selection", () => {
  it.each(printings)("selects only $id, preserving its art and finish", (printing) => {
    expect(resolvePrinting(printings, printing.id)).toEqual(printing);
  });

  it("does not substitute another printing for an unknown or different card's ID", () => {
    expect(resolvePrinting(printings, "foreign-printing")).toBeNull();
  });

  it("allows comparing all printings once the exact selection is cleared", () => {
    expect(resolvePrinting(printings, null)).toBeNull();
  });
});

describe("which printing a card URL asks for", () => {
  it("keeps server and client selection consistent when a query contradicts the path", () => {
    expect(requestedPrinting("foil", "borderless-foil")).toBe("borderless-foil");
  });

  it("keeps the printing named in a scoped path when the query is absent", () => {
    expect(requestedPrinting(null, "borderless-foil")).toBe("borderless-foil");
  });

  it("keeps legacy query selection on a card-wide path", () => {
    expect(requestedPrinting("foil", null)).toBe("foil");
  });

  it("stays card-wide on the plain card page", () => {
    expect(requestedPrinting(null, null)).toBeNull();
  });
});
