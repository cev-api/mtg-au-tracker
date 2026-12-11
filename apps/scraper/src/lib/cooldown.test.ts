import { describe, expect, it } from "vitest";
import { cooldownDelayMs } from "./scheduling.js";
import { parserRevisionFor } from "./config.js";

describe("retailer cooldown", () => {
  it("uses progressive fallback and respects a longer Retry-After", () => {
    const previous = process.env.HERETICS_COOLDOWN_MINUTES;
    process.env.HERETICS_COOLDOWN_MINUTES = "45";
    try {
      expect(cooldownDelayMs(1)).toBe(45 * 60_000);
      expect(cooldownDelayMs(2)).toBe(90 * 60_000);
      expect(cooldownDelayMs(1, 4 * 60 * 60_000)).toBe(4 * 60 * 60_000);
    } finally {
      if (previous === undefined) delete process.env.HERETICS_COOLDOWN_MINUTES;
      else process.env.HERETICS_COOLDOWN_MINUTES = previous;
    }
  });
});

it("invalidates only the two changed retailer parser caches", () => {
  expect(parserRevisionFor("hoko_collectables")).toBe(2);
  expect(parserRevisionFor("urban_empire")).toBe(2);
  expect(parserRevisionFor("heretics_haven")).toBe(1);
  expect(parserRevisionFor("another_store")).toBe(1);
});
