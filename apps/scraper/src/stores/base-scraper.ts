/**
 * Abstract base class for all HTML store scrapers.
 *
 * Uses Playwright (headless Chromium) so Cloudflare bot challenges are handled
 * automatically by a real browser engine.
 *
 * Provides:
 *   - fetchPage(url)                   — load a page, wait for CF challenge, return HTML
 *   - fetchPageWaitFor(url, selector)  — same, but also waits for a CSS selector to
 *                                        appear (needed for React-rendered content)
 *   - fetchHtml(url)                   — fetch an HTML page. Plain `fetch()` first,
 *                                        falling back to fetchPage() (browser) if the
 *                                        store turns out to be behind a bot challenge.
 *   - fetchJson<T>(url)                — fetch a JSON endpoint. Tries a plain `fetch()`
 *                                        first (no browser cost); if that hits a bot
 *                                        challenge (403/503 or a Cloudflare interstitial
 *                                        body), falls back to the browser for the rest
 *                                        of this scraper instance's lifetime. All 32
 *                                        Shopify stores fetch nothing but JSON, so most
 *                                        never pay for a Chromium page at all.
 *   - close()                          — shuts down the browser when scraping is done
 *
 * A subclass that sets browserFallback = false never escalates: a challenge or a
 * 403 is thrown to the caller as a ChallengeDetectedError.
 *
 * All methods share one Browser + BrowserContext (opened lazily, closed via close()).
 * Rate-limited to 500ms between requests (sequential) — concurrent scrapers manage
 * their own pacing via concurrency limits rather than this global timer.
 */

import { chromium, type Browser, type BrowserContext, type Page, type Response } from "playwright";
import { mkdir } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
import type { ScrapedCard, StoreScraper } from "@mtg-au/shared";
import type { PageObservation, PageScheduleConfig } from "../lib/page-state.js";
import { logger } from "../lib/logger.js";
import { fetchStorePage } from "../lib/store-page-fetch.js";
import {
  USER_AGENT,
  PLAIN_FETCH_TIMEOUT_MS,
  HTTP_MAX_RETRIES,
  HTTP_RETRY_BACKOFF_MS,
} from "../lib/config.js";

const log = logger.child({ component: "base-scraper" });

/** Where persistent browser profiles live; one directory per store that opts in. */
const BROWSER_PROFILE_ROOT = process.env.BROWSER_PROFILE_DIR ?? join(homedir(), "browser-profiles");

/**
 * How long to wait for a challenge to clear before treating the request as blocked.
 *
 * Measured on MTG Mate: a Cloudflare interstitial in headless Chromium never clears
 * by itself — five probes held for 60s kept the "Just a moment..." title the whole
 * time. Waiting 45s per attempt therefore bought nothing and made every challenged
 * set cost two minutes. The clearance cookie *is* set by the challenged response, so
 * one immediate re-request is worth trying; beyond that, the store needs a pause.
 */
const CHALLENGE_TIMEOUT_MS = 4_000;
/** Attempts per browser request before it counts as challenged. */
const CHALLENGE_ATTEMPTS = 2;

/**
 * Page loads before the browser session is replaced.
 *
 * A Cloudflare challenge is answered against the session that triggered it, and a
 * session that has been challenged once tends to be challenged again. Observed on
 * MTG Mate: probes succeed for a few hundred requests, then a rising share are
 * challenged until the browser is relaunched, after which they succeed again.
 * Recycling on a fixed count keeps a whole run inside the healthy window instead of
 * degrading for hours.
 */
const RECYCLE_AFTER_REQUESTS = 60;

/** Thrown by the plain-fetch path when the response looks like a bot challenge. */
export class ChallengeDetectedError extends Error {}

/**
 * A transient server-side failure worth retrying as-is (429, 502, 503, 504).
 *
 * Deliberately NOT a ChallengeDetectedError: an overloaded origin shedding load
 * must not latch the scraper onto the browser path, which would only make it
 * slower and hit the struggling server harder.
 */
export class RetryableHttpError extends Error {
  constructor(readonly status: number, url: string, readonly retryAfterMs?: number) {
    super(`HTTP ${status} (retryable) fetching ${url}`);
  }
}

/** Statuses that mean "try again shortly", not "you've been blocked". */
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

/**
 * True for failures worth another go: a retryable status, or a request that
 * timed out or had its connection dropped.
 *
 * AbortSignal.timeout() raises a TimeoutError DOMException, and undici reports
 * a dropped connection as a TypeError whose cause carries the socket error —
 * neither is an instance of any type we can import, so they are matched by
 * name. A ChallengeDetectedError is deliberately excluded: that one means
 * "switch to the browser", not "try again".
 */
export function isTransientFetchError(err: unknown): boolean {
  if (err instanceof RetryableHttpError) return true;
  if (err instanceof ChallengeDetectedError) return false;
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return true;
    // undici wraps socket-level failures ("fetch failed") around a cause.
    if (err.name === "TypeError" && /fetch failed/i.test(err.message)) return true;
  }
  return false;
}

/**
 * True when a response body is a Cloudflare interstitial.
 *
 * Deliberately narrow. An earlier version matched "Just a moment" anywhere in
 * the body, which is a real phrase that can appear in card names, flavour text
 * or third-party widget markup — and one false positive latches the scraper
 * onto Chromium for the rest of the run (~3,500 page loads on a Games Cube
 * sweep). A genuine interstitial puts it in the <title>, near the top of a tiny
 * document, so only the document head is searched.
 */
function isChallengeBody(text: string): boolean {
  const head = text.slice(0, CHALLENGE_SCAN_BYTES);
  return /<title>\s*Just a moment/i.test(head) || head.includes("cf-browser-verification");
}

/** Interstitials are a couple of KB; real pages put their <title> up here too. */
const CHALLENGE_SCAN_BYTES = 4096;

export abstract class BaseScraper implements StoreScraper {
  /** Stores with persistent rate-limit scheduling can stop on the first 429. */
  protected get stopOnRateLimit(): boolean { return false; }
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private lastRequestAt = 0;
  /** Gap between requests. Subclasses that share a host's budget override it. */
  protected readonly rateLimitMs: number = 500;
  /**
   * Keep the browser profile on disk under this name, so a clearance cookie earned
   * once survives the run that earned it.
   *
   * Cloudflare issues `cf_clearance` for the browser fingerprint it challenged and
   * then stops challenging that fingerprint. A fresh context per run throws that
   * away and starts from zero every night; a persistent profile keeps it. One
   * directory per store, because Chromium allows a single process per profile.
   */
  protected readonly browserProfile: string | null = null;
  /** false: a challenge or 403 is a refusal — throw instead of retrying in Chromium. */
  protected readonly browserFallback: boolean = true;
  /**
   * Send every JSON request through Chromium instead of plain fetch().
   *
   * For a store whose edge rejects non-browser TLS fingerprints, the plain attempt
   * can never succeed — MTG Mate answers 403 to undici and to curl while Chromium
   * navigations load fine. Without this the first few hundred requests are spent
   * discovering that, and every one of them is a wasted challenge.
   */
  protected readonly browserOnlyJson: boolean = false;
  /**
   * Whether this run saw the store's whole catalogue.
   *
   * True for every scraper that walks its full catalogue. A scraper that can be
   * deliberately bounded (Game Locker's GL_MAX_CARDS, for a test run) sets it
   * false, and runStore then preserves the unseen rows exactly as they were
   * instead of marking them out of stock — a partial crawl must never look like
   * a stock wipe.
   */
  crawlComplete = true;
  /**
   * Per-target verification results for adapters that reconcile incrementally.
   *
   * Buffered in memory and consumed by runStore, which writes them inside the same
   * transaction as the offers they describe. Writing them from the scraper would
   * advance the refresh cursor past a publication that might still roll back.
   */
  pageObservations: PageObservation[] = [];
  /** Incremental sources can retain a page's old offers when any new offer is unmatched. */
  preservePagesWithUnmatched = false;
  /**
   * Set by adapters that reconcile page by page (Game Locker). Its presence is
   * what tells runStore that untouched rows are untouched, not out of stock.
   */
  pageSchedule: PageScheduleConfig | null = null;
  /**
   * Wall-clock deadline for this run, if the adapter honours one.
   *
   * Set by an adapter that can be bounded by time rather than only by request
   * count (Game Locker). When it passes, no new targets are started; in-flight
   * requests are awaited, their pages staged and the run published. Anything not
   * reached keeps its previous state and stays due.
   */
  deadline: number | null = null;
  /** True when the adapter stopped early at its time budget. Never "complete". */
  budgetExhausted = false;
  /** True while there is time left, or when no budget is configured. */
  protected hasTimeRemaining(): boolean {
    return this.deadline === null || Date.now() < this.deadline;
  }
  /**
   * Diagnostic counters, copied into scrape_runs. `requestsSkipped` is what an
   * incremental run avoided — reported separately so a faster run cannot be
   * mistaken for a run that checked the same work.
   */
  readonly crawlStats = {
    httpRequests: 0,
    /** Decoded response bytes, for the run report; not a wire-size measurement. */
    downloadedBytes: 0,
    requestsSkipped: 0,
    targetsDiscovered: 0,
    targetsVerified: 0,
    targetsSkipped: 0,
    targetsOverdue: 0,
    /** Pages brought forward by recorded demand (Game Locker). */
    demandPages: 0,
  };
  /** Called by runStore after its transaction commits; clears the buffer either way. */
  takePageObservations(): PageObservation[] {
    const observations = this.pageObservations;
    this.pageObservations = [];
    return observations;
  }
  // Once a plain fetch() hits a bot challenge, remember it for the rest of this
  // run so we don't keep re-discovering the same block on every subsequent call.
  private useBrowserForJson = false;
  private useBrowserForHtml = false;
  /** Page loads since the browser session was last replaced. */
  private requestsSinceRecycle = 0;

  /** Count a browser request and recycle the session when it has done its share. */
  private async countBrowserRequest(): Promise<void> {
    if (++this.requestsSinceRecycle < RECYCLE_AFTER_REQUESTS) return;
    log.debug({ recycle_after: RECYCLE_AFTER_REQUESTS }, "Recycling browser session");
    await this.recycleContext();
  }

  private async getContext(): Promise<BrowserContext> {
    if (!this.context) {
      // --disable-blink-features=AutomationControlled removes navigator.webdriver,
      // which is one of the cheapest signals a challenge uses to decide whether to
      // issue an interstitial at all.
      const options = {
        headless: true,
        args: ["--disable-blink-features=AutomationControlled"],
        userAgent: USER_AGENT,
        locale: "en-AU",
        timezoneId: "Australia/Sydney",
      };
      if (this.browserProfile) {
        const dir = join(BROWSER_PROFILE_ROOT, this.browserProfile);
        await mkdir(dir, { recursive: true });
        this.context = await chromium.launchPersistentContext(dir, options);
      } else {
        this.browser = await chromium.launch({ headless: true, args: options.args });
        this.context = await this.browser.newContext(options);
      }
    }
    return this.context;
  }

  /**
   * Close the browser and start a new session, keeping any cookie the profile holds.
   *
   * This is what a challenged fingerprint needs: the clearance cookie survives on
   * disk, but the flagged TLS/JS session does not.
   */
  private async recycleContext(): Promise<void> {
    const context = this.context;
    const browser = this.browser;
    this.context = null;
    this.browser = null;
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    this.requestsSinceRecycle = 0;
  }

  private async rateLimit(): Promise<void> {
    const wait = this.rateLimitMs - (Date.now() - this.lastRequestAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }

  /**
   * Wait for a Cloudflare interstitial to finish, or report that it did not.
   *
   * Returns true when the page is no longer the challenge, false when it still is.
   * Callers must not treat a still-challenged page as content: an interstitial
   * served as HTML parses as a page with no products, which a paginating scraper
   * cannot tell apart from an empty catalogue.
   */
  private async waitForCloudflare(page: Page): Promise<boolean> {
    try {
      await page.waitForFunction(
        () => !document.title.includes("Just a moment") && !document.title.includes("Attention Required"),
        { timeout: CHALLENGE_TIMEOUT_MS },
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Navigate until the page is real content, retrying a challenge with backoff.
   *
   * A challenge that survives one round is usually the edge rate-limiting the
   * whole browser, not a permanent refusal — waiting and asking again is what
   * turns it back into a normal request. Only after every attempt does the URL
   * count as failed, which leaves the store's previous inventory intact.
   */
  private async navigateForContent(page: Page, url: string): Promise<{ response: Response | null; text: string }> {
    let lastResponse: Response | null = null;
    for (let attempt = 0; attempt < CHALLENGE_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        const backoff = 2_000 * attempt;
        log.warn({ url, attempt, backoff }, "Retrying after a bot challenge");
        await new Promise((r) => setTimeout(r, backoff));
      }
      lastResponse = await page.goto(url, { waitUntil: "load", timeout: 30_000 });
      this.lastRequestAt = Date.now();

      const challenged = !(await this.waitForCloudflare(page));
      // A cleared challenge leaves the interstitial body behind; asking for the
      // same URL again is what returns the JSON. goto rather than reload: the
      // clearance cookie belongs to the new request, not the challenged one.
      const response = challenged || !lastResponse?.ok()
        ? await page.goto(url, { waitUntil: "load", timeout: 30_000 })
        : lastResponse;
      this.lastRequestAt = Date.now();

      const text = await response?.text().catch(() => "") ?? "";
      if (response?.ok() && !isChallengeBody(text)) return { response, text };
      lastResponse = response;
    }
    return { response: lastResponse, text: "" };
  }

  // Fetch a page and return its HTML after the load event + CF challenge clear
  protected async fetchPage(url: string): Promise<string> {
    this.crawlStats.httpRequests++;
    await this.rateLimit();
    const context = await this.getContext();
    const page = await context.newPage();
    try {
      const { response, text } = await this.navigateForContent(page, url);
      if (isChallengeBody(text) || !response?.ok()) {
        // Without this an error page comes back as perfectly valid HTML, so
        // callers that key off "HTTP 404" (CrystalCommerce's fetchWithRetry)
        // silently treat a dead URL as an empty one. 403 is excluded: that's the
        // challenge status this browser path exists to clear.
        if (response?.status() === 403) {
          throw new ChallengeDetectedError(`Bot challenge fetching ${url}`);
        }
        this.assertBrowserResponseOk(response, url);
      }
      // Rendered DOM, not the raw body: callers parse the page after hydration.
      const content = await page.content();
      this.crawlStats.downloadedBytes += Buffer.byteLength(content, "utf8");
      return content;
    } finally {
      await page.close().catch(() => {});
      await this.countBrowserRequest();
    }
  }

  private assertBrowserResponseOk(
    response: import("playwright").Response | null,
    url: string,
  ): void {
    if (!response) return; // e.g. same-document navigation — nothing to judge
    const status = response.status();
    if (status >= 400 && status !== 403) {
      throw new Error(`HTTP ${status} fetching ${url}`);
    }
  }

  // Like fetchPage, but also waits for a CSS selector to appear after React hydrates
  protected async fetchPageWaitFor(url: string, selector: string): Promise<string> {
    this.crawlStats.httpRequests++;
    await this.rateLimit();
    const context = await this.getContext();
    const page = await context.newPage();
    try {
      await page.goto(url, { waitUntil: "networkidle", timeout: 45000 });
      await this.waitForCloudflare(page);
      await page.waitForSelector(selector, { timeout: 20000 }).catch(() => {
        log.warn({ url, selector }, "Selector not found after page load");
      });
      const content = await page.content();
      this.crawlStats.downloadedBytes += Buffer.byteLength(content, "utf8");
      this.lastRequestAt = Date.now();
      return content;
    } finally {
      await page.close();
    }
  }
  /**
   * Retry `attempt` while it fails transiently — a RetryableHttpError
   * (429/502/503/504) or a request that timed out or dropped.
   *
   * These are transient origin failures, so the browser fallback is no help —
   * but they must not escape either. Callers up the stack (ShopifyScraper,
   * MtgMateScraper) turn a thrown fetch error into "no products here", which a
   * paginating scraper cannot distinguish from the end of the catalogue: one
   * blip mid-pagination silently truncates a store whose prices have already
   * been deleted for the run. Retrying here is what keeps that rare.
   *
   * Timeouts count because a single walk can run to hundreds of requests, and a
   * store that stalls one of them would otherwise fail the whole run — observed
   * on Cardhouse, where one aborted request ended a scrape already 25,000
   * products in.
   */
  private async withRetry<T>(url: string, attempt: () => Promise<T>): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        return await attempt();
      } catch (err) {
        if (this.stopOnRateLimit && err instanceof RetryableHttpError && err.status === 429) throw err;
        if (!isTransientFetchError(err) || i >= HTTP_MAX_RETRIES) throw err;
        const retryAfter = err instanceof RetryableHttpError ? err.retryAfterMs ?? 0 : 0;
        if (retryAfter > 60_000) throw err;
        const backoff = Math.max(HTTP_RETRY_BACKOFF_MS[i], retryAfter) + Math.floor(Math.random() * 250);
        const status = err instanceof RetryableHttpError ? err.status : undefined;
        log.warn(
          { url, status, err: status === undefined ? String(err) : undefined, attempt: i + 1, backoff },
          "Transient fetch failure — retrying",
        );
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }

  // Fetch a JSON endpoint. Plain fetch() first (cheap); falls back to a real
  // browser page only if this store turns out to be behind a bot challenge.
  protected async fetchJson<T>(url: string): Promise<T> {
    await this.rateLimit();

    if (this.browserOnlyJson) return this.fetchJsonViaBrowser<T>(url);

    if (!this.useBrowserForJson) {
      try {
        const result = await this.withRetry(url, () => this.fetchJsonPlain<T>(url));
        this.lastRequestAt = Date.now();
        return result;
      } catch (err) {
        if (!(err instanceof ChallengeDetectedError) || !this.browserFallback) throw err;
        log.warn({ url }, "Plain fetch hit a bot challenge — switching to browser fetch for this store");
        this.useBrowserForJson = true;
      }
    }

    return this.fetchJsonViaBrowser<T>(url);
  }

  // Same trade-off as fetchJson, for HTML pages: plain fetch is ~30x cheaper
  // than a Chromium page load, which matters for stores scraped a page at a
  // time. Falls back to fetchPage() for the rest of the run on a challenge.
  protected async fetchHtml(url: string): Promise<string> {
    if (!this.useBrowserForHtml) {
      await this.rateLimit();
      try {
        const html = await this.withRetry(url, () => this.fetchTextPlain(url, "text/html"));
        this.lastRequestAt = Date.now();
        return html;
      } catch (err) {
        if (!(err instanceof ChallengeDetectedError) || !this.browserFallback) throw err;
        log.warn({ url }, "Plain fetch hit a bot challenge — switching to browser fetch for this store");
        this.useBrowserForHtml = true;
      }
    }

    return this.fetchPage(url);
  }

  protected async fetchJsonPlain<T>(url: string): Promise<T> {
    const text = await this.fetchTextPlain(url, "application/json");
    return JSON.parse(text) as T;
  }

  /** Rate-limited, retry-aware JSON fetch retaining pagination headers, without browser fallback. */
  protected async fetchJsonWithHeaders<T>(url: string): Promise<{ data: T; headers: Headers }> {
    await this.rateLimit();
    try {
      return await this.withRetry(url, async () => {
        const result = await this.fetchTextResponsePlain(url, "application/json");
        return { data: JSON.parse(result.text) as T, headers: result.headers };
      });
    } finally { this.lastRequestAt = Date.now(); }
  }

  /**
   * POST a JSON body and parse the JSON response.
   *
   * Deliberately has no browser fallback, unlike fetchJson(). This exists for
   * GraphQL API endpoints, which are not the pages a bot challenge protects —
   * and a Chromium page load cannot replay a POST body anyway. Transient
   * statuses are still retried, so a blip mid-pagination doesn't read as the
   * end of the catalogue.
   */
  protected async postJson<T>(url: string, body: unknown, inspect?: (result: T) => void): Promise<T> {
    await this.rateLimit();
    return this.withRetry(url, async () => {
      const text = await this.fetchTextPlain(url, "application/json", JSON.stringify(body));
      this.lastRequestAt = Date.now();
      const result = JSON.parse(text) as T;
      inspect?.(result);
      return result;
    });
  }

  // Plain fetch() with bot-challenge detection. Classifies on the body first,
  // then the status, so a Cloudflare interstitial is still recognised whatever
  // status it arrives with — while a bare 503 from an overloaded origin is
  // treated as retryable instead of as a block.
  /** Sequential, retry-aware HTML access with no browser/challenge fallback. */
  protected async fetchHtmlDirect(url: string, userAgent = USER_AGENT): Promise<string> {
    await this.rateLimit();
    try { return await this.withRetry(url, () => this.fetchTextPlain(url, "text/html", undefined, userAgent)); }
    finally { this.lastRequestAt = Date.now(); }
  }

  /** Untrusted variation links must stay on their configured store, including redirects/DNS. */
  protected async fetchStoreHtml(url: string, baseUrl: string): Promise<string> {
    return (await this.fetchStoreResponse(url, baseUrl, "text/html")).text;
  }

  protected async fetchStoreJsonWithHeaders<T>(url: string, baseUrl: string): Promise<{ data: T; headers: Headers }> {
    const response = await this.fetchStoreResponse(url, baseUrl, "application/json");
    return { data: JSON.parse(response.text) as T, headers: response.headers };
  }

  private async fetchStoreResponse(url: string, baseUrl: string, accept: string): Promise<{ text: string; headers: Headers }> {
    await this.rateLimit();
    try {
      return await this.withRetry(url, async () => {
        this.crawlStats.httpRequests++;
        const response = await fetchStorePage(url, baseUrl, USER_AGENT, PLAIN_FETCH_TIMEOUT_MS, accept);
        const classified = this.classifyPlainResponse(response.status, (name) => response.headers.get(name), response.text, url, response.headers);
        this.crawlStats.downloadedBytes += Buffer.byteLength(classified.text, "utf8");
        return classified;
      });
    } finally { this.lastRequestAt = Date.now(); }
  }

  protected async fetchTextPlain(url: string, accept: string, postBody?: string, userAgent = USER_AGENT): Promise<string> {
    return (await this.fetchTextResponsePlain(url, accept, postBody, userAgent)).text;
  }

  private async fetchTextResponsePlain(url: string, accept: string, postBody?: string, userAgent = USER_AGENT): Promise<{ text: string; headers: Headers }> {
    this.crawlStats.httpRequests++;
    // Node's fetch() has no default timeout: a server that accepts the
    // connection and then never responds hangs the whole scrape forever.
    // Matches the 30s used on the Playwright paths.
    const response = await fetch(url, {
      method: postBody === undefined ? "GET" : "POST",
      body: postBody,
      headers: {
        "User-Agent": userAgent,
        Accept: accept,
        // These pages are ~380KB of HTML that gzip to ~49KB. undici sets this
        // by default, but pinning it keeps the win if that ever changes.
        "Accept-Encoding": "gzip, deflate, br",
        ...(postBody === undefined ? {} : { "Content-Type": "application/json" }),
      },
      signal: AbortSignal.timeout(PLAIN_FETCH_TIMEOUT_MS),
    });

    const text = await response.text();
    const classified = this.classifyPlainResponse(response.status, (name) => response.headers.get(name), text, url, response.headers);
    this.crawlStats.downloadedBytes += Buffer.byteLength(classified.text, "utf8");
    return classified;
  }

  /**
   * Classify the response while retaining headers for callers that need them.
   */
  private classifyPlainResponse(
    status: number,
    getHeader: (name: string) => string | null,
    text: string,
    url: string,
    headers: Headers = new Headers(),
  ): { text: string; headers: Headers } {
    // Some rate limiters return an HTML challenge body with status 429. Preserve
    // the status and Retry-After for sources that use a persistent cooldown.
    if (this.stopOnRateLimit && status === 429) {
      const after = getHeader("Retry-After");
      const ms = after && /^\d+$/.test(after) ? Number(after) * 1000 : after ? Date.parse(after) - Date.now() : NaN;
      throw new RetryableHttpError(429, url, Number.isFinite(ms) ? Math.max(0, ms) : undefined);
    }

    if (isChallengeBody(text)) {
      throw new ChallengeDetectedError("Cloudflare interstitial body");
    }
    if (status === 403) {
      throw new ChallengeDetectedError(`HTTP 403 — likely bot challenge`);
    }
    if (RETRYABLE_STATUSES.has(status)) {
      const after = getHeader("Retry-After");
      const milliseconds = after && /^\d+$/.test(after)
        ? Number(after) * 1000
        : after ? Date.parse(after) - Date.now() : NaN;
      throw new RetryableHttpError(status, url, Number.isNaN(milliseconds) ? undefined : Math.max(0, milliseconds));
    }
    if (status < 200 || status >= 300) {
      throw new Error(`HTTP ${status} fetching ${url}`);
    }
    return { text, headers };
  }

  // Fetch a JSON endpoint by navigating a real browser page (handles Referer/cookies/CF).
  //
  // A Cloudflare interstitial answers with a 403 "Just a moment" document and then
  // clears itself once its script has run. Reading the body immediately treated that
  // as a refusal, so the browser fallback could never do the one thing it exists for.
  private async fetchJsonViaBrowser<T>(url: string): Promise<T> {
    this.crawlStats.httpRequests++;
    const context = await this.getContext();
    const page = await context.newPage();
    let delivered = false;
    try {
      const { response, text } = await this.navigateForContent(page, url);
      if (isChallengeBody(text) || !response?.ok()) {
        throw new Error(`HTTP ${response?.status() ?? "?"} fetching JSON from ${url}`);
      }
      delivered = true;
      this.crawlStats.downloadedBytes += Buffer.byteLength(text, "utf8");
      return JSON.parse(text) as T;
    } finally {
      await page.close().catch(() => {});
      await this.countBrowserRequest();
      // Ending in a challenge means this session is being challenged. Retrying into
      // the same one keeps failing; replacing it is what gets the next request through.
      if (!delivered) await this.recycleContext().catch(() => {});
    }
  }

  async close(): Promise<void> {
    await this.context?.close();
    await this.browser?.close();
    this.context = null;
    this.browser = null;
  }

  abstract scrapeAll(): AsyncGenerator<ScrapedCard>;
}
