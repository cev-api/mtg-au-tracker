import { describe, expect, it } from "vitest";
import { buildSealedMatcher, matchSealedTitle, normaliseSealedName } from "./matching.js";
import type { SealedCatalogueProduct } from "./catalogue.js";

const catalogue = [
  { id: "play-pack", name: "Example Play Booster Pack" },
  { id: "play-box", name: "Example Play Booster Box" },
  { id: "play-case", name: "Example Play Booster Box Case" },
  { id: "collector-pack", name: "Example Collector Booster Pack" },
  { id: "collector-box", name: "Example Collector Booster Box" },
  { id: "japanese-box", name: "Example Japanese Play Booster Box" },
  { id: "commander", name: "Example Commander Deck Dance of the Elements" },
  { id: "commander-ce", name: "Example Commander Deck Dance of the Elements Collector's Edition" },
  { id: "commander-set", name: "Example Commander Decks Set of 4" },
  { id: "bundle", name: "Example Bundle" },
  { id: "gift-bundle", name: "Example Gift Bundle" },
  { id: "theme-deck", name: "Example 60-Card Theme Deck Angels" },
  { id: "sl-base", name: "Secret Lair Drop Example Drop", category: "secret_lair" },
  { id: "sl-foil", name: "Secret Lair Drop Example Drop Foil", category: "secret_lair" },
] as const;

const matcher = buildSealedMatcher(catalogue);

describe("sealed product matching", () => {
  it("distinguishes packs, boxes and cases", () => {
    expect(matcher.match("Example Play Booster", "Default Title")).toBe("play-pack");
    expect(matcher.match("Example Play Booster Box", "Default Title")).toBe("play-box");
    expect(matcher.match("Example Play Booster Box Case", "Default Title")).toBe("play-case");
    expect(matcher.match("Example Play Booster Display", "New")).toBe("play-box");
    expect(matcher.match("Example Collector Booster Display", "New")).toBe("collector-box");
  });

  it("does not turn multiple loose packs into a box", () => {
    expect(matcher.match("12 Example Play Booster Packs", "Default Title")).toBeNull();
    expect(matcher.match("Example Play Booster Pack x12", "Default Title")).toBeNull();
    expect(matcher.match("Example Play Booster Box (Display of 30)", "Default Title")).toBe("play-box");
    expect(matcher.match("Example Play Booster Box (12 Boosters)", "Default Title")).toBe("play-box");
  });

  it("keeps language identity", () => {
    expect(matcher.match("Example Japanese Play Booster Box", "New")).toBe("japanese-box");
    expect(matcher.match("Example Play Booster Box [JPN]", "New")).toBe("japanese-box");
    expect(matcher.match("Example Play Booster Box", "Japanese")).toBe("japanese-box");
    const englishOnly = buildSealedMatcher(catalogue.filter((product) => product.id !== "japanese-box"));
    expect(englishOnly.match("Example Play Booster Box", "Japanese")).toBeNull();
    expect(matcher.match("Example Play Booster Box - English", "New")).toBe("play-box");
  });

  it("keeps edition identity", () => {
    expect(matcher.match("Example Commander Deck Dance of the Elements", "Collector's Edition")).toBe("commander-ce");
    expect(matcher.match("Example Commander Deck Dance of the Elements Collectors Edition", "New")).toBe("commander-ce");
    expect(matcher.match("Example Commander Deck Dance of the Elements", "Default Title")).toBe("commander");
    expect(matcher.match("Example Gift Bundle", "Default Title")).toBe("gift-bundle");
    expect(matcher.match("Example Bundle", "Default Title")).toBe("bundle");
  });

  it("matches variants independently and refuses ambiguous ones", () => {
    expect(matcher.match("Example Commander Decks", "Dance of the Elements")).toBe("commander");
    expect(matcher.match("Example Commander Decks", "Set of 4")).toBe("commander-set");
    expect(matcher.match("Example Commander Decks", "Unknown Deck")).toBeNull();
    expect(matcher.match("Example Commander Deck", "Default Title")).toBeNull();
  });

  it("ignores retailer noise without dropping product identity", () => {
    expect(matcher.match("Magic: The Gathering - TCG - Example Play Booster Box MTG", "New")).toBe("play-box");
    expect(matcher.match("Example Play Booster Pack [PREORDER 13 NOV]", "Default Title")).toBe("play-pack");
    expect(matcher.match("Example Play Booster Box (Local Pick Up Only)", "Default Title")).toBe("play-box");
    expect(matcher.match("Example Commander Deck Dance of the Elements (Red-Green-White-Blue)", "New")).toBe("commander");
    expect(matcher.match("Example Commander Deck (Dance of the Elements FINAL FANTASY VII)", "New")).toBe("commander");
    expect(matcher.match("Magic Example Journey Play Booster Box", "Default Title")).toBeNull();
    expect(matcher.match("[Arriving] Example Play Booster Box", "Default Title")).toBe("play-box");
    expect(matcher.match("Example Theme Deck", "Angels")).toBe("theme-deck");
  });

  it("uses word order only when the product identity is unchanged", () => {
    expect(matcher.match("Example Commander Deck: Dance of the Elements", "Default Title")).toBe("commander");
    expect(matcher.match("Dance of the Elements Example Commander Deck", "Default Title")).toBe("commander");
  });

  it("accepts one verified typo but not two", () => {
    expect(matcher.match("Example Commander Deck Dance of the Element", "Default Title")).toBe("commander");
    expect(matcher.match("Example Commander Deck Danc of the Elemnts", "Default Title")).toBeNull();
  });

  it("matches Secret Lair drops without confusing foil and non-foil", () => {
    expect(matcher.match("Secret Lair x Example Drop (Non-Foil Edition)", "New")).toBe("sl-base");
    expect(matcher.match("Secret Lair x Example Drop (Foil Edition)", "New")).toBe("sl-foil");
    expect(matcher.match("Secret Lair Drop Secret Lair x Example Drop Foil", "New")).toBe("sl-foil");
  });

  it("keeps Secret Lair keys out of the ordinary catalogue", () => {
    const clash = buildSealedMatcher([
      { id: "plain", name: "Example Bundle" },
      { id: "secret", name: "Example Secret Lair Bundle", category: "secret_lair" },
    ]);
    expect(clash.match("Example Bundle", "Default Title")).toBe("plain");
    expect(clash.match("Example Secret Lair Bundle", "Default Title")).toBe("secret");
  });

  it("resolves an individual drop listed as a superdrop variant", () => {
    const superdrop = buildSealedMatcher([{ id: "drop", name: "Secret Lair Drop Example Drop Foil", category: "secret_lair" }]);
    expect(superdrop.match("Secret Lair Example Superdrop", "Example Drop / Foil")).toBe("drop");
    expect(superdrop.match("Magic Example Superdrop", "Example Drop / Foil")).toBeNull();
  });

  it("rejects accessories, damage and unofficial products", () => {
    for (const title of [
      "Example Play Booster Box opened",
      "Example Play Booster Box damaged",
      "Example Play Booster Box repack",
      "Example Play Booster Box proxy",
      "Example Play Booster Box empty",
      "MTG Sleeves - Example Play Booster Box",
      "Example Playmat",
      "Example Deck Box",
    ]) {
      expect(matcher.match(title, "Default Title")).toBeNull();
    }
  });

  it("refuses duplicate canonical names instead of picking one", () => {
    const duplicated = buildSealedMatcher([...catalogue, { id: "duplicate", name: "Example Play Booster Box" }]);
    expect(duplicated.match("Example Play Booster Box", "Default Title")).toBeNull();
  });

  it("applies only explicitly supplied store aliases", () => {
    const aliased = buildSealedMatcher(catalogue, { storeId: "example_store", aliases: { example_store: [["cmdr", "commander"]] } });
    expect(aliased.match("Example Cmdr Deck Dance of the Elements", "Default Title")).toBe("commander");
    expect(buildSealedMatcher(catalogue).match("Example Cmdr Deck Dance of the Elements", "Default Title")).toBeNull();
    expect(buildSealedMatcher(catalogue, { storeId: "gamers_village" }).match("MAGIC THE GATHERING COMMANDER MASTERS COMMANDER DECK: Example Commander Deck", "Dance of the Elements")).toBe("commander");
  });

  it("keeps the convenience wrapper and name folding stable", () => {
    expect(matchSealedTitle("Magic Example Play Booster Box", "New", catalogue as unknown as SealedCatalogueProduct[])).toBe("play-box");
    expect(normaliseSealedName("  Example:  Play Booster—Box ")).toBe("example play booster box");
  });
});
