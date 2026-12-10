import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "./middleware";

const printing = "0050b693-7bad-4c0c-baca-0186d153ce2e_foil";
const card = "4eb813fd-2d5a-4b02-8193-662681ef4e7d";
const origin = "https://mtg.103.249.239.218.sslip.io";

function redirectedTo(response: ReturnType<typeof middleware>): string | null {
  return response.headers.get("location");
}

function redirectPath(response: ReturnType<typeof middleware>): string {
  return new URL(redirectedTo(response)!).pathname;
}

describe("one seller view per printing URL", () => {
  it("sends the supplied Farewell search link to the server-rendered printing page", () => {
    const response = middleware(new NextRequest(`${origin}/cards/farewell?q=Farewell&printing=${printing}`));
    expect(response.status).toBe(307);
    expect(redirectPath(response)).toBe(`/cards/farewell/printing/${printing}`);
    expect(new URL(redirectedTo(response)!).searchParams.get("q")).toBe("Farewell");
    expect(new URL(redirectedTo(response)!).searchParams.get("printing")).toBe(printing);
  });

  it("accepts a plain card id as the slug", () => {
    expect(redirectPath(middleware(new NextRequest(`${origin}/cards/${card}?printing=${printing}`))))
      .toBe(`/cards/${card}/printing/${printing}`);
  });

  it.each(["all", "out", "in"])("redirects legacy stock=%s away from the duplicate view", (stock) => {
    const response = middleware(new NextRequest(`${origin}/cards/farewell?printing=${printing}&stock=${stock}`));
    expect(response.status).toBe(307);
    expect(redirectPath(response)).toBe(`/cards/farewell/printing/${printing}`);
    expect(new URL(redirectedTo(response)!).searchParams.has("stock")).toBe(false);
  });

  it("drops stock without inventing a printing scope", () => {
    const response = middleware(new NextRequest(`${origin}/cards/farewell?stock=all`));
    expect(response.status).toBe(307);
    expect(redirectedTo(response)).toBe(`${origin}/cards/farewell`);
  });

  it("preserves search context and unrelated query values while removing repeated stock overrides", () => {
    const destination = new URL(redirectedTo(middleware(
      new NextRequest(`${origin}/cards/farewell?q=Farewell&printing=${printing}&stock=all&stock=out`),
    ))!);
    expect(destination.pathname).toBe(`/cards/farewell/printing/${printing}`);
    expect(destination.searchParams.get("q")).toBe("Farewell");
    expect(destination.searchParams.get("printing")).toBe(printing);
    expect(destination.searchParams.has("stock")).toBe(false);
  });

  it("uses the public host behind the production proxy instead of redirecting to localhost", () => {
    const response = middleware(new NextRequest(`http://localhost:3000/cards/farewell?printing=${printing}&stock=all`, {
      headers: { host: "mtg.103.249.239.218.sslip.io", "x-forwarded-proto": "https", "x-forwarded-host": "untrusted.example" },
    }));
    expect(redirectedTo(response)).toBe(`${origin}/cards/farewell/printing/${printing}?printing=${printing}`);
  });

  it("does not redirect an id that cannot be a printing", () => {
    const response = middleware(new NextRequest(`${origin}/cards/farewell?printing=not-a-printing`));
    expect(redirectedTo(response)).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });

  it("does not redirect unrelated routes", () => {
    expect(redirectedTo(middleware(new NextRequest(`${origin}/cards/farewell/printing/${printing}`)))).toBeNull();
    expect(redirectedTo(middleware(new NextRequest(`${origin}/cards/farewell/similar?printing=${printing}`)))).toBeNull();
    expect(redirectedTo(middleware(new NextRequest(`${origin}/api/search?printing=${printing}`)))).toBeNull();
    expect(redirectedTo(middleware(new NextRequest(`${origin}/cards/farewell/similar?stock=all`)))).toBeNull();
    expect(redirectedTo(middleware(new NextRequest(`${origin}/api/search?stock=all`)))).toBeNull();
  });
});
