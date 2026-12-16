import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/db/client", () => ({ default: vi.fn(async () => [{ base_url: "https://shop.example", logo_url: null }]) }));
vi.mock("@/lib/api-helpers", () => ({ withApiGuard: (req: unknown, _limit: unknown, _context: unknown, run: (r: unknown) => unknown) => run(req) }));
import { GET } from "./route";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfL8AAAAASUVORK5CYII=", "base64");
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
afterEach(() => vi.unstubAllGlobals());

function upstream(body: string | Buffer, type: string) {
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => new Response(
    String(url) === "https://shop.example/" ? '<link rel="icon" href="/favicon">' : new Uint8Array(typeof body === "string" ? Buffer.from(body) : body),
    { headers: { "Content-Type": String(url) === "https://shop.example/" ? "text/html" : type } },
  )));
}
const get = (id: string) => GET(new NextRequest(`https://mtgmarket.net/api/store-icon/${id}`), { params: Promise.resolve({ id }) });

describe("retailer icon document safety", () => {
  it("rejects active SVG", async () => {
    upstream(svg, "image/svg+xml");
    expect((await get("svg_test")).status).toBe(404);
  });
  it("rejects SVG disguised as a raster MIME type", async () => {
    upstream(svg, "image/png");
    expect((await get("disguised_test")).status).toBe(404);
  });
  it("preserves raster icons and disables document scripting", async () => {
    upstream(png, "image/png");
    const response = await get("png_test");
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  });
});
