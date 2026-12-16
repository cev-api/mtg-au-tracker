/**
 * Shared scraper types — used by both the scraper service and (eventually) the web UI.
 */

// Raw data extracted from a store page before it's matched to a Scryfall printing.
export interface ScrapedCard {
  rawName: string;
  sourceTitle?: string;          // Unstripped product and variant text; preserves special foil evidence
  language?: string;
  scryfallId?: string;             // Verified source Scryfall ID, without a finish suffix
  unmatchedReason?: string;        // Source evidence is incomplete; retain for review, never guess a printing
  requiresExactPrinting?: true;    // A newly parsed offer must resolve uniquely, including on a legacy source
  requireExactLanguage?: true;     // Source supplies an explicit variant language; never relax it
  requiredPromoType?: string;      // Source-confirmed special finish must exist on the exact Scryfall printing
  alternateName?: string;          // Source-provided oracle name; only tried with exact printing checks
  sourceNameCleanup?: true;        // Verified catalogue spelling; still requires exact set/collector
  sellerId?: string;               // Marketplace seller the offer belongs to, never a Scryfall id
  sellerName?: string;             // Seller name as the marketplace publishes it; display only
  resolveSetFromCollector?: true;  // Source uses a generic promo category; requires a unique exact candidate
  setCode: string | null;        // Scryfall set code if the store provides it (e.g. "dmu")
  setName: string | null;        // Human-readable set name if available
  collectorNumber: string | null; // Collector number if the store provides it (e.g. "149")
  price: string;                 // AUD as decimal string e.g. "8.00"
  priceType: "sell" | "buylist";
  condition: string | null;      // "NM", "LP", "MP", "HP", "DMG"
  isFoil: boolean;
  finish?: "nonfoil" | "foil" | "etched"; // more specific than isFoil; undefined = derive from isFoil
  /** The source identifies the printing by Scryfall id but states no language; the printing's own language applies. */
  languageFromScryfallId?: true;
  /** The source states no finish; use the exact printing's only supported finish, or stay unmatched. */
  finishFromExactPrinting?: true;
  treatment?: string;            // canonical variant: "borderless" | "showcase" | "extendedart" | "fullart"
  inStock: boolean;
  sourceUrl: string;             // Full URL to the product page
  sourcePageKey?: string;        // Exact incremental page identity where the URL query is significant
  inventoryQuantity?: number | null; // Only reported quantities; never synthetic Shopify zero
  sourceProductId?: string | null;
  sourceVariantId?: string | null;
  sourceSku?: string | null;
  sourceCreatedAt?: string | null;
  sourceModifiedAt?: string | null;
  originalPrice?: string | null;
  shippingCost?: string | null;  // AUD shipping cost as decimal string, "0.00" for free, null if unknown
  variantId?: number | null;     // Shopify variant id, for cart permalinks (/cart/<id>:<qty>); null elsewhere
  stockQty?: number | null;      // Units in stock, where the store says; null if unknown
}

// Interface all store scrapers must implement.
export interface StoreScraper {
  scrapeAll(): AsyncGenerator<ScrapedCard>;
}
