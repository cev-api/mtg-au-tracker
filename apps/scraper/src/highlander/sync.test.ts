import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execute = vi.fn();
vi.mock("../lib/db.js", () => ({ db: { execute } }));
vi.mock("../lib/logger.js", () => ({ logger: { child: () => ({ warn: vi.fn(), info: vi.fn() }) } }));
vi.mock("../lib/config.js", () => ({ SCRYFALL_USER_AGENT: "test" }));

function validPage() {
  return `<p>Last updated 3 October 2026</p>${[5, 4, 3, 2, 1].map((points) =>
    `<div class="elementor-widget"><h5>${points} Points</h5></div><div class="elementor-widget-text-editor"><p>${Array.from({ length: 10 }, (_, n) => `Card ${points}-${n}`).join("<br>")}</p></div>`).join("")}`;
}

describe("7PH sync retains the last complete snapshot", () => {
  beforeEach(() => { execute.mockReset(); });
  afterEach(() => { vi.unstubAllGlobals(); });
  it("does not write when the upstream request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const { syncAustralianHighlander } = await import("./sync.js");
    await expect(syncAustralianHighlander()).rejects.toThrow("offline");
    expect(execute).not.toHaveBeenCalled();
  });
  it("does not write when card names cannot be resolved", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({ ok: true, text: async () => validPage() })
      .mockResolvedValueOnce({ ok: true, text: async () => "[]" }));
    execute.mockResolvedValueOnce([]);
    const { syncAustralianHighlander } = await import("./sync.js");
    await expect(syncAustralianHighlander()).rejects.toThrow("Unresolved 7PH cards");
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
