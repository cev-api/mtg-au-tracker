import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";

const state = vi.hoisted(() => ({
  addresses: [{ address: "93.184.216.34", family: 4 }],
  replies: [] as { status: number; headers?: Record<string, string>; body?: Buffer | string }[],
  attempted: [] as string[], connected: [] as string[], lookups: 0,
}));
vi.mock("node:dns", () => ({ lookup: (_host: string, _opts: unknown, callback: Function) => {
  state.lookups++;
  callback(null, state.addresses);
} }));
vi.mock("node:https", async (original) => {
  const actual = await original<typeof import("node:https")>();
  const { EventEmitter } = await import("node:events");
  const { Readable } = await import("node:stream");
  return { ...actual, get: (url: URL, options: any, callback: Function) => {
    const request = new EventEmitter();
    state.attempted.push(url.href);
    queueMicrotask(() => options.agent.options.lookup(url.hostname, { all: true }, (error: Error | null) => {
      if (error) return request.emit("error", error);
      state.connected.push(url.href);
      const reply = state.replies.shift() ?? { status: 200, body: "<html>variation</html>" };
      const response = Object.assign(Readable.from([Buffer.from(reply.body ?? "")]), { statusCode: reply.status, headers: reply.headers ?? {} });
      callback(response);
    }));
    return request;
  } };
});

import { fetchStorePage, isPublicAddress, publicStoreLookup, storePageUrl } from "./store-page-fetch.js";

beforeEach(() => { state.addresses = [{ address: "93.184.216.34", family: 4 }]; state.replies = []; state.attempted = []; state.connected = []; state.lookups = 0; });
afterEach(() => vi.restoreAllMocks());
const fetchPage = (url: string) => fetchStorePage(url, "https://shop.example", "Audit test", 1000);

describe("untrusted retailer variation URLs", () => {
  it.each([
    "http://shop.example/product", "https://other.example/product", "https://shop.example.evil/product",
    "https://shop.example@127.0.0.1/product", "https://user:pass@shop.example/product", "https://shop.example:444/product",
    "https://127.0.0.1/product", "https://[::1]/product", "https://2130706433/product", "https://0x7f000001/product", "file:///etc/passwd",
  ])("refuses %s before making a request", async (url) => {
    await expect(fetchPage(url)).rejects.toThrow();
    expect(state.attempted).toEqual([]);
  });
  it("preserves HTTPS store paths, query parameters and the www alias", async () => {
    expect(storePageUrl("https://www.shop.example/product?variation=1", "https://shop.example").href).toBe("https://www.shop.example/product?variation=1");
    const page = await fetchPage("https://shop.example/product");
    expect(page.text).toBe("<html>variation</html>");
    expect(state.lookups).toBe(1);
    expect(state.connected).toEqual(["https://shop.example/product"]);
  });
  it("checks redirects before the redirected request", async () => {
    state.replies.push({ status: 302, headers: { location: "http://127.0.0.1:4180/" } });
    await expect(fetchPage("https://shop.example/product")).rejects.toThrow();
    expect(state.connected).toEqual(["https://shop.example/product"]);
  });
  it("allows bounded same-store redirects", async () => {
    state.replies.push({ status: 301, headers: { location: "https://www.shop.example/product/" } });
    expect((await fetchPage("https://shop.example/product")).status).toBe(200);
    expect(state.connected).toHaveLength(2);
  });
  it.each(["127.0.0.1", "10.0.0.1", "169.254.169.254", "100.100.100.200", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) ("blocks a store resolving to %s inside the socket lookup", async (address) => {
    state.addresses = [{ address, family: address.includes(":") ? 6 : 4 }];
    await expect(fetchPage("https://shop.example/product")).rejects.toThrow("non-public");
    expect(state.connected).toEqual([]);
  });
  it("fails closed on mixed public and private DNS answers", async () => {
    state.addresses.push({ address: "127.0.0.1", family: 4 });
    await expect(fetchPage("https://shop.example/product")).rejects.toThrow("non-public");
    expect(state.connected).toEqual([]);
  });
  it("validates each new socket lookup, including a changed DNS answer", async () => {
    await fetchPage("https://shop.example/first");
    state.addresses = [{ address: "127.0.0.1", family: 4 }];
    await expect(fetchPage("https://shop.example/second")).rejects.toThrow();
    expect(state.connected).toEqual(["https://shop.example/first"]);
  });
  it("supplies the validated single-address DNS answer to the socket", async () => {
    const callback = vi.fn();
    publicStoreLookup("shop.example", {}, callback);
    expect(callback).toHaveBeenCalledWith(null, "93.184.216.34", 4);
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
    expect(isPublicAddress("2001:db8::1")).toBe(false);
  });
  it("handles servers that compress despite requesting identity encoding", async () => {
    state.replies.push({ status: 200, headers: { "content-encoding": "gzip" }, body: gzipSync("<html>variation</html>") });
    expect((await fetchPage("https://shop.example/product")).text).toBe("<html>variation</html>");
  });
  it("caps the decoded response size", async () => {
    state.replies.push({ status: 200, headers: { "content-encoding": "gzip" }, body: gzipSync("a".repeat(4 * 1024 * 1024 + 1)) });
    await expect(fetchPage("https://shop.example/product")).rejects.toThrow("size limit");
  });
  it("rejects redirect loops", async () => {
    state.replies = Array.from({ length: 6 }, () => ({ status: 302, headers: { location: "/loop" } }));
    await expect(fetchPage("https://shop.example/product")).rejects.toThrow("redirects");
    expect(state.connected).toHaveLength(6);
  });
});
