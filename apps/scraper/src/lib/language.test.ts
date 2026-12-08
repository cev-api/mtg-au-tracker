import { describe, expect, it } from "vitest";
import { normaliseLanguage } from "./language.js";

describe("normaliseLanguage", () => {
  it("maps the names stores publish onto Scryfall's codes", () => {
    expect(normaliseLanguage("English")).toBe("en");
    expect(normaliseLanguage("Japanese")).toBe("ja");
    expect(normaliseLanguage("JP")).toBe("ja");
    expect(normaliseLanguage("Simplified Chinese")).toBe("zhs");
    expect(normaliseLanguage("traditional chinese")).toBe("zht");
    expect(normaliseLanguage("Korean")).toBe("ko");
  });

  it("keeps an unknown language rather than silently Englishing it", () => {
    // Dropping it would let a localized listing match an English printing.
    expect(normaliseLanguage("Klingon")).toBe("klingon");
    expect(normaliseLanguage("de")).toBe("de");
  });

  it("treats an absent language as absent", () => {
    expect(normaliseLanguage(undefined)).toBeUndefined();
    expect(normaliseLanguage(null)).toBeUndefined();
    expect(normaliseLanguage("   ")).toBeUndefined();
  });
});

describe("Phyrexian as a language", () => {
  it("reads a (Phyrexian) marker as the Phyrexian-script printing", () => {
    expect(normaliseLanguage("Phyrexian")).toBe("ph");
  });

  it("does not mistake a card name containing the word for a language", () => {
    // "Phyrexian Arena" is an English card whose name happens to contain the word.
    expect(normaliseLanguage("Phyrexian Arena")).toBe("phyrexian arena");
  });
});
