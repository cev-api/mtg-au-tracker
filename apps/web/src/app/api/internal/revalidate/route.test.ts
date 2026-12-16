import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath }));

import { POST } from "./route";

const originalSecret = process.env.INTERNAL_REVALIDATE_SECRET;
beforeEach(() => {
  revalidatePath.mockReset();
  delete process.env.INTERNAL_REVALIDATE_SECRET;
});
afterEach(() => {
  if (originalSecret === undefined) delete process.env.INTERNAL_REVALIDATE_SECRET;
  else process.env.INTERNAL_REVALIDATE_SECRET = originalSecret;
});

function request(url: string, headers: Record<string, string> = {}) {
  return new NextRequest(url, { method: "POST", headers });
}

describe("internal revalidation auth", () => {
  it("accepts a direct loopback request when no secret is configured", async () => {
    const response = await POST(request("http://127.0.0.1:3000/api/internal/revalidate"));
    expect(response.status).toBe(200);
    expect(revalidatePath).toHaveBeenCalledWith("/cards/[slug]", "page");
    expect(revalidatePath).toHaveBeenCalledWith("/cards/[slug]/printing/[printing]", "page");
  });

  it("rejects public or proxied requests when no secret is configured", async () => {
    expect((await POST(request("https://mtgmarket.net/api/internal/revalidate"))).status).toBe(503);
    const proxied = await POST(request("http://127.0.0.1:3000/api/internal/revalidate", { "x-forwarded-for": "1.2.3.4" }));
    expect(proxied.status).toBe(503);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("requires the matching secret once configured", async () => {
    process.env.INTERNAL_REVALIDATE_SECRET = "s3cret";
    expect((await POST(request("http://127.0.0.1:3000/api/internal/revalidate"))).status).toBe(401);
    expect((await POST(request("http://127.0.0.1:3000/api/internal/revalidate", { "x-revalidate-secret": "wrong" }))).status).toBe(401);
    const ok = await POST(request("http://127.0.0.1:3000/api/internal/revalidate", { "x-revalidate-secret": "s3cret" }));
    expect(ok.status).toBe(200);
  });
});
