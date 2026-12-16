import { lookup } from "node:dns";
import { Agent, get } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { IncomingMessage } from "node:http";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

export class UnsafeStoreUrlError extends Error {}

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(address, prefix, "ipv4");
blocked.addSubnet("2001::", 23, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");
blocked.addSubnet("3fff::", 20, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? !blocked.check(address, "ipv4")
    : family === 6 && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

/** Validate the answers used by the TLS socket itself, avoiding a DNS preflight/rebinding gap. */
export const publicStoreLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) {
      return callback(new UnsafeStoreUrlError("Store resolves to a non-public destination"), []);
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

const agent = new Agent({ keepAlive: true, lookup: publicStoreLookup, maxSockets: 4, maxTotalSockets: 8, maxFreeSockets: 2 });
const MAX_BYTES = 4 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Only the configured HTTPS store and its conventional www alias may supply variation pages. */
export function storePageUrl(value: string, baseUrl: string): URL {
  const base = new URL(baseUrl);
  const url = new URL(value);
  const host = (u: URL) => u.hostname.replace(/^www\./, "");
  if ([base, url].some((u) => u.protocol !== "https:" || u.port || u.username || u.password || isIP(u.hostname.replace(/^\[|\]$/g, ""))) || host(url) !== host(base)) {
    throw new UnsafeStoreUrlError("Variation URL leaves the configured HTTPS store");
  }
  return url;
}

/** Bounded GET for untrusted retailer permalinks; every redirect and connection is checked. */
export async function fetchStorePage(value: string, baseUrl: string, userAgent: string, timeoutMs: number, accept = "text/html"): Promise<{ status: number; headers: Headers; text: string }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = storePageUrl(value, baseUrl);
  for (let hop = 0; hop <= 5; hop++) {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(url, { agent, signal, headers: { "User-Agent": userAgent, Accept: accept, "Accept-Encoding": "gzip, deflate, br" } }, resolve)
        .on("error", (error) => reject(error instanceof UnsafeStoreUrlError ? error : new TypeError("fetch failed", { cause: error })));
    });
    const status = response.statusCode ?? 502;
    if (REDIRECTS.has(status)) {
      response.destroy();
      if (!response.headers.location || hop === 5) throw new UnsafeStoreUrlError("Invalid or excessive store redirects");
      url = storePageUrl(new URL(response.headers.location, url).href, baseUrl);
      continue;
    }
    const encoding = response.headers["content-encoding"]?.toLowerCase();
    const decoder = encoding === "gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : null;
    if (encoding && encoding !== "identity" && !decoder) {
      response.destroy();
      throw new Error("Unsupported store content encoding");
    }
    const stream = decoder ? response.pipe(decoder) : response;
    // Forward network/abort errors to a decoder too, so it cannot hang waiting for input.
    if (decoder) response.on("error", (error) => decoder.destroy(error));
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of stream) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += bytes.length;
        if (length > MAX_BYTES) throw new Error("Store variation page exceeds the size limit");
        chunks.push(bytes);
      }
      const headers = new Headers();
      for (const [name, val] of Object.entries(response.headers)) {
        if (val !== undefined) headers.set(name, Array.isArray(val) ? val.join(", ") : val);
      }
      return { status, headers, text: Buffer.concat(chunks, length).toString("utf8") };
    } finally { response.destroy(); decoder?.destroy(); }
  }
  throw new UnsafeStoreUrlError("Excessive store redirects");
}
