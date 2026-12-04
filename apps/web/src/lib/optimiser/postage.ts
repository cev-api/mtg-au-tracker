import type { Offer, Prefs, StoreInfo } from "./types";
import { EBAY_STORE_ID } from "../affiliate";

/** A user-supplied order rate (including pickup at $0) takes precedence over unknown postage. */
export function flatPostage(store: StoreInfo, prefs: Prefs): number | null {
  // Marketplace sellers ship separately; an order override cannot collapse them.
  if (store.storeId === EBAY_STORE_ID) return store.flatCents;
  return prefs.postageOverrides[store.storeId] ?? store.flatCents;
}

export function hasKnownPostage(offer: Offer, store: StoreInfo, prefs: Prefs): boolean {
  return flatPostage(store, prefs) !== null || offer.shippingCents !== null;
}
