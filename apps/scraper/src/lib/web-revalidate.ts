import { INTERNAL_REVALIDATE_SECRET, WEB_INTERNAL_URL } from "./config.js";
import { logger } from "./logger.js";

const log = logger.child({ component: "web-revalidate" });

/**
 * Ask the web app to invalidate its cached card/printing pages after a price
 * publication. Best-effort: a missing web service must never fail a scrape that
 * has already committed prices.
 */
export async function requestWebRevalidation(reason: string): Promise<void> {
  if (process.env.WEB_REVALIDATE_DISABLED === "true") return;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (INTERNAL_REVALIDATE_SECRET) headers["x-revalidate-secret"] = INTERNAL_REVALIDATE_SECRET;
  try {
    const response = await fetch(`${WEB_INTERNAL_URL}/api/internal/revalidate`, {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      log.debug({ reason, status: response.status }, "Web revalidation was not accepted");
    }
  } catch (err) {
    log.debug({ err, reason }, "Web revalidation request failed (non-fatal)");
  }
}
