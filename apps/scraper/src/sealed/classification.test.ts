import { describe, expect, it } from "vitest";
import { classifySealedExclusion, hasConflictingShopifyPackaging, hasMtgSealedEvidence } from "./classification.js";

describe("sealed catalogue explicit exclusions", () => {
  it("excludes unrelated merchandise and event tickets", () => {
    expect(classifySealedExclusion("Ultra Pro Playmat - Bloomburrow Season Lands: Swamp", "")).toBe("accessory");
    expect(classifySealedExclusion("The Hobbit Premium Art Sleeves - Gandalf", "")).toBe("accessory");
    expect(classifySealedExclusion("Magic Event Entry", "")).toBe("event");
    expect(classifySealedExclusion("Sol Ring PSA 10", "")).toBe("graded");
    expect(classifySealedExclusion("Ultra Pro Magic The Gathering Final Fantasy Premium Deck Box", "")).toBe("accessory");
    expect(classifySealedExclusion("Magic: The Gathering Star Trek Token Set", "")).toBe("accessory");
    expect(classifySealedExclusion("Magic The Gathering Opened Booster Box", "")).toBe("incomplete");
    expect(classifySealedExclusion("Star Trek Commander Deck - Incomplete", "")).toBe("incomplete");
    expect(classifySealedExclusion("Damaged Lightning Bolt", "")).toBeNull();
  });
  it("does not equate packaging words with either sealed products or accessories", () => {
    for (const name of ["Commander Deck", "Play Booster Box", "Beam Me Up Bundle", "Commander Deck Bundle", "Booster Tutor"]) {
      expect(classifySealedExclusion(name, "")).toBeNull();
    }
  });
});

it("requires explicit MTG evidence in mixed sealed collections", () => {
  expect(hasMtgSealedEvidence("Magic: The Gathering Assassin’s Creed Starter Kit")).toBe(true);
  expect(hasMtgSealedEvidence("The Hobbit: Second Breakfast FOIL [Secret Lair]")).toBe(true);
  expect(hasMtgSealedEvidence("Pokemon Storm Emerald Booster Box")).toBe(false);
  expect(hasMtgSealedEvidence("Pokemon & Magic: The Gathering Booster Box Bundle")).toBe(false);
});

it("refuses an inferred booster pack when the source classifies it as boxes", () => {
  expect(hasConflictingShopifyPackaging("Magic The Gathering: Fracture Reality - Play Booster", "Default Title", "Magic Boxes")).toBe(true);
  expect(hasConflictingShopifyPackaging("Reality Fracture Play Booster Box", "Default Title", "Magic Boxes")).toBe(false);
  expect(hasConflictingShopifyPackaging("Reality Fracture Play Booster Pack", "Default Title", "Booster Packs")).toBe(false);
  expect(hasConflictingShopifyPackaging("Reality Fracture Play Boosters", "Default Title", "", "magic-reality-fracture-play-booster-box")).toBe(true);
});
