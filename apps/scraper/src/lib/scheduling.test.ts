import { describe, expect, it } from "vitest";
import { intervalMinutesFor, retryDelayMinutes, sourceStatusIsFailure } from "./scheduling.js";

describe("source scheduling policy", () => {
  it("uses explicit overrides and a faster default for Shopify stores", () => {
    expect(intervalMinutesFor("game_locker")).toBe(180);
    expect(intervalMinutesFor("games_cube")).toBe(1200);
    expect(intervalMinutesFor("ebay_au")).toBe(1440);
    expect(intervalMinutesFor("guf")).toBe(720);
    expect(intervalMinutesFor("not_a_registered_store")).toBe(1200);
  });

  it("only treats successful or manual runs as non-failures", () => {
    expect(sourceStatusIsFailure("ok")).toBe(false);
    expect(sourceStatusIsFailure("manual")).toBe(false);
    expect(sourceStatusIsFailure("partial")).toBe(true);
    expect(sourceStatusIsFailure("error")).toBe(true);
    expect(sourceStatusIsFailure("low_match_rate")).toBe(true);
  });

  it("backs off exponentially but never beyond the source cadence", () => {
    expect(retryDelayMinutes(1, 1440)).toBe(60);
    expect(retryDelayMinutes(2, 1440)).toBe(120);
    expect(retryDelayMinutes(3, 1440)).toBe(240);
    expect(retryDelayMinutes(10, 1440)).toBe(240);
    expect(retryDelayMinutes(2, 90)).toBe(90);
  });
});
