import { describe, expect, it } from "vitest";
import {
  activeSealedFilterCount, clearSealedFilters, hasSealedQuery, parseSealedParams, sealedEditionPattern,
  sealedHref, sealedLanguagePattern, sealedPriceSummary, toSealedQuery, toggleSealedFilter,
} from "./params";

const EMPTY_FILTERS = { set: [], category: [], subtype: [], store: [], state: [], language: [], edition: [] };

describe("parseSealedParams", () => {
  it("applies defaults", () => {
    expect(parseSealedParams({})).toEqual({
      q: "", filters: EMPTY_FILTERS,
      available: "1", preorder: "include", min: null, max: null, sort: "price", page: 1,
    });
  });

  it("parses comma-separated facet values, trimming and deduping", () => {
    const s = parseSealedParams({ set: "mh3, dft,,mh3", category: "booster_box, bundle", subtype: "play", store: "good_games,mtg_mate" });
    expect(s.filters).toMatchObject({
      set: ["mh3", "dft"], category: ["booster_box", "bundle"], subtype: ["play"], store: ["good_games", "mtg_mate"],
    });
  });

  it("trims the query and drops unknown enum values from the lists", () => {
    const s = parseSealedParams({ q: "  bundle ", state: "QLD,XX,NSW", language: "Elvish,Japanese,German", edition: "collectors,foil,gift", sort: "random" });
    expect(s.q).toBe("bundle");
    expect(s.filters.state).toEqual(["QLD", "NSW"]);
    expect(s.filters.language).toEqual(["Japanese", "German"]);
    expect(s.filters.edition).toEqual(["collectors", "gift"]);
    expect(s.sort).toBe("price");
  });

  it("clamps bad page numbers and reads the zero-value flags", () => {
    expect(parseSealedParams({ page: "-3" }).page).toBe(1);
    expect(parseSealedParams({ page: "99999" }).page).toBe(1000);
    expect(parseSealedParams({ available: "0", preorder: "exclude" })).toMatchObject({ available: "0", preorder: "exclude" });
  });

  it("rounds prices to cents, drops junk and swaps a reversed range", () => {
    expect(parseSealedParams({ min: "1.234", max: "abc" })).toMatchObject({ min: 1.23, max: null });
    expect(parseSealedParams({ min: "-5" })).toMatchObject({ min: null, max: null });
    expect(parseSealedParams({ min: "20", max: "5" })).toMatchObject({ min: 5, max: 20 });
  });

  it("takes the first value of a repeated param", () => {
    expect(parseSealedParams({ set: ["mh3", "dft"] }).filters.set).toEqual(["mh3"]);
  });
});

describe("toSealedQuery / sealedHref", () => {
  it("omits defaults and links to a bare /sealed", () => {
    const s = parseSealedParams({});
    expect(toSealedQuery(s)).toBe("");
    expect(sealedHref(s)).toBe("/sealed");
  });

  it("round-trips a full state with multi-valued facets", () => {
    const qs = "q=booster&set=mh3%2Cdft&category=booster_box%2Cbundle&subtype=play&store=good_games&state=QLD%2CVIC&language=Japanese%2CEnglish&edition=collectors%2Cgift&available=0&preorder=exclude&min=5&max=20&sort=per_pack&page=2";
    const parsed = parseSealedParams(Object.fromEntries(new URLSearchParams(qs)));
    expect(toSealedQuery(parsed)).toBe(qs);
    expect(parsed.filters.set).toEqual(["mh3", "dft"]);
    expect(parsed.page).toBe(2);
  });
});

describe("activeSealedFilterCount / clearSealedFilters", () => {
  it("counts panel filters only, not the search query, sort or page", () => {
    const s = parseSealedParams({ q: "bundle", sort: "name", page: "3" });
    expect(activeSealedFilterCount(s)).toBe(0);
    expect(hasSealedQuery(s)).toBe(true);
  });

  it("counts every ticked value plus price once, availability and preorders, and clears them all", () => {
    const s = parseSealedParams({
      q: "bundle", sort: "name", set: "mh3,dft", store: "good_games", min: "5", max: "20", available: "0", preorder: "exclude",
    });
    expect(activeSealedFilterCount(s)).toBe(2 + 1 + 1 + 1 + 1);
    const cleared = clearSealedFilters(s);
    expect(activeSealedFilterCount(cleared)).toBe(0);
    expect(cleared.filters).toEqual(EMPTY_FILTERS);
    expect(cleared).toMatchObject({ q: "bundle", sort: "name", page: 1, available: "1", preorder: "include" });
  });
});

describe("toggleSealedFilter", () => {
  it("ticks and unticks one value, keeping the others, and resets to page 1", () => {
    const base = parseSealedParams({ page: "4" });
    const added = toggleSealedFilter(base, "set", "mh3");
    expect(added.filters.set).toEqual(["mh3"]);
    expect(added.page).toBe(1);
    const both = toggleSealedFilter(added, "set", "dft");
    expect(both.filters.set).toEqual(["mh3", "dft"]);
    expect(toggleSealedFilter(both, "set", "mh3").filters.set).toEqual(["dft"]);
    expect(added.filters.store).toEqual([]);
  });
});

describe("formatting helpers", () => {
  it("summarizes a price range", () => {
    expect(sealedPriceSummary(null, null)).toBe("Any");
    expect(sealedPriceSummary(10, null)).toBe("$10+");
    expect(sealedPriceSummary(null, 25)).toBe("up to $25");
    expect(sealedPriceSummary(10, 25)).toBe("$10–$25");
  });

  it("builds language and edition patterns for single and multiple values", () => {
    expect(sealedLanguagePattern(["Japanese"])).toBe("(^|[^[:alpha:]])Japanese([^[:alpha:]]|$)");
    expect(sealedLanguagePattern(["Japanese", "English"])).toBe("(^|[^[:alpha:]])(?:Japanese|English)([^[:alpha:]]|$)");
    expect(sealedLanguagePattern([])).toBe("");
    expect(sealedLanguagePattern(["Klingon"])).toBe("");
    expect(sealedEditionPattern(["collectors"])).toBe("collector.?s? edition");
    expect(sealedEditionPattern(["gift"])).toBe("gift bundle");
    expect(sealedEditionPattern(["collectors", "gift"])).toBe("(?:collector.?s? edition|gift bundle)");
    expect(sealedEditionPattern([])).toBe("");
  });
});
