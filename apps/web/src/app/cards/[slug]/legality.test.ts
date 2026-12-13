import { describe, expect, it } from "vitest";
import { highlanderLabel } from "./legality";

describe("Australian Highlander eligibility", () => {
  const date = "2026-12-13T00:00:00Z";
  it("distinguishes unavailable, banned and not legal", () => {
    expect(highlanderLabel("legal", null, null)).toBe("Unavailable");
    expect(highlanderLabel(undefined, null, date)).toBe("Unavailable");
    expect(highlanderLabel("unexpected", null, date)).toBe("Unavailable");
    expect(highlanderLabel("banned", { points: 2, companionOnly: false }, date)).toBe("Banned");
    expect(highlanderLabel("not_legal", null, date)).toBe("Not legal");
  });
  it("only infers zero after a validated snapshot and accounts for companion points", () => {
    expect(highlanderLabel("legal", null, date)).toBe("0 pts");
    expect(highlanderLabel("restricted", { points: 5, companionOnly: false }, date)).toBe("5 pts");
    expect(highlanderLabel("legal", { points: 3, companionOnly: true }, date)).toBe("0 pts (3 as companion)");
  });
});
