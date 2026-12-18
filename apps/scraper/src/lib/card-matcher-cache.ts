import { CardMatcher } from "../matching/card-matcher.js";
import { logger } from "./logger.js";

const log = logger.child({ component: "card-matcher" });

let cached: Promise<CardMatcher> | null = null;

/**
 * Share one read-only CardMatcher across scheduled store, Game Locker and eBay
 * runs. The 155k-printing index is expensive to build and to hold more than once
 * in this process.
 */
export function getSharedCardMatcher(): Promise<CardMatcher> {
  if (!cached) {
    log.info("Building card matcher index");
    const pending = (async () => {
      const matcher = new CardMatcher();
      await matcher.build();
      return matcher;
    })();
    cached = pending;
    pending.catch(() => {
      if (cached === pending) cached = null;
    });
  }
  return cached;
}

/** Drop the shared index after printings change (or before Scryfall import). */
export function invalidateCardMatcher(): void {
  cached = null;
}
