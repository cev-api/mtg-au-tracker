/**
 * Single source of truth for store registration.
 *
 * ## Adding a new Shopify store — checklist
 *
 * 1. Add an entry to STORE_REGISTRY below, with a `shopify: { collectionHandle }` block.
 * 2. Add to package.json for manual testing (e.g. "scrape:newstore": "tsx src/stores/run-store.ts new_store").
 * 3. Run seed:  docker compose run --rm scraper pnpm --filter @mtg-au/scraper seed
 * 4. Test run: docker compose run --rm scraper pnpm --filter @mtg-au/scraper scrape:stores
 *
 * No scraper code changes are needed for Shopify stores. seedStores() (seed.ts)
 * and the web app's shipping fallback both derive from this file, so a store
 * exists in exactly one place — no more synchronized edits across three files.
 */

// The subset of fields ShopifyScraper actually needs to scrape a store.
// Kept separate from StoreConfig so scraper code and tests can construct
// one without also supplying registration-only fields (name, logoUrl, etc).
import { CATALOGUE_SET_ALIASES, GOOD_GAMES_SET_ALIASES } from "./catalogue-set-aliases.js";

const HOKO_SET_ALIASES = { ...CATALOGUE_SET_ALIASES,
  "Secrets of Strixhaven": "sos",
  "Secrets of Strixhaven: Mystical Archive": "soa",
  "Dominaria Remastered": "dmr",
  "Marvel Super Heroes": "msh",
  "Final Fantasy": "fin",
  "Avatar: The Last Airbender": "tla",
};

export interface ShopifyStoreConfig {
  id: string;               // matches stores.id in DB (e.g. "good_games")
  baseUrl: string;          // e.g. "https://tcg.goodgames.com.au"
  // Shopify collection slug (e.g. "mtg-singles-all-products"). null when the
  // store sells nothing but MTG singles and has no collection naming them —
  // Shopify's virtual "all" collection isn't exposed to the Storefront API. The
  // whole in-stock catalogue is then walked with no product-type filter.
  collectionHandle?: string | null;
  /** Explicit, ordered collection scope. Mutually exclusive with collectionHandle. */
  collectionHandles?: readonly string[];
  /** Exact allowlist for mixed collections and large catalogue fallback. */
  productTypes?: readonly string[];
  /** Reject ambiguous printing/finish assignments for newly onboarded stores. */
  strictMatching?: true;
  /** Opt-in SKU convention; never interpret another store's short inventory IDs this way. */
  skuFormat?: import("./sku-parser.js").SkuFormat;
  // Per-store product-title dialect. Omit for the default parser (SKU first,
  // then the title conventions in title-parsers/standard.ts). Each value maps to
  // one file in title-parsers/, which documents the shape it reads.
  //   "all-in-title"       name + collector# + set + foil + condition all in the
  //                        title, single "Default Title" variant (Raptor Games).
  //                        e.g. "Zenos yae Galvus (Borderless) 384 Rare FINAL FANTASY Foil NM/M"
  //   "flag-prefix"        "[FOIL] Mountain (Chocobo Track Foil) #481 - LAND FIC - Commander: FINAL FANTASY"
  //   "set-slash-collector" "Haru-Onna PLST/SOK-132" — Scryfall set + collector after the name
  titleFormat?: "retailer-catalogue" | "all-in-title" | "flag-prefix" | "set-slash-collector" | "pipe-printing" | "bracket-code" | "variant-code" | "collector-set-title" | "out-of-action" | "sku-printing" | "crystal-collectables" | "description-printing";
  // true: variants represent physical store locations (e.g. "Bendigo", "Geelong"),
  // not condition/foil. Collapse per-foil-type; condition implied NM; foil from SKU;
  // inStock = true if any location variant is available. (GUF-style stores.)
  locationVariants?: true;
  /** Source-specific set vocabulary, resolved before strict matching; never changes matcher defaults. */
  setAliases?: Readonly<Record<string, string>>;
  /** Some Good Games reskins publish "printed name // oracle name". */
  reskinNameSuffix?: true;
  sourceNameCleanup?: true;
  /** Verified single-card inventory tag for mixed BinderPOS product types. */
  requiredTags?: readonly string[];
  genericSetNames?: readonly string[];
  // true: the store's "Foil" tag is product-wide, not per-variant (it marks any
  // product with a foil variant), so finish comes from the variant options alone.
  ignoreFoilTags?: true;
}

// The subset of fields CrystalCommerceScraper needs. Same split as
// ShopifyStoreConfig: scraper code and tests can build one without the
// registration-only fields.
export interface CrystalCommerceStoreConfig {
  id: string;              // matches stores.id in DB (e.g. "games_cube")
  baseUrl: string;         // e.g. "https://www.thegamescube.com"
  categoryPrefix: string;  // category slug prefix for MTG singles (e.g. "magic_singles")
  // Safety stop on the per-category pagination loop. With the in-stock filter
  // applied, real categories run 1-3 pages; a much higher number means the
  // "next page" detection has broken and we're looping.
  maxPagesPerCategory: number;
}

export interface WooCommerceStoreConfig {
  id: string;              // matches stores.id in DB (e.g. "mana_reserve")
  baseUrl: string;         // e.g. "https://manareserve.com.au"
  /** WooCommerce product_cat term id for MTG singles, from /wp-json/wc/store/v1/products/categories. */
  categoryId?: number;
  /** Several categories that together hold the singles catalogue (duplicates are absorbed). */
  categoryIds?: number[];
  /** Product pages fetched in parallel for per-variation prices. Default 4. */
  concurrency?: number;
}

export interface MagentoStoreConfig {
  id: string;              // matches stores.id in DB
  baseUrl: string;         // e.g. "https://njcollectables.com.au"
  /** Category path for MTG singles, without a leading slash. */
  categoryPath: string;
  /** Rows per page the storefront honours. Above ~36 NJ Collectables reverts to 24. */
  productListLimit?: number;
  /** Safety stop on pagination. */
  maxPages?: number;
}

export interface StoreConfig {
  id: string;
  name: string;
  baseUrl: string;
  scraperEnabled: boolean;
  /** Pause singles retrieval without hiding the retailer's existing listings. */
  singlesScrapingDisabled?: boolean;
  logoUrl: string | null;
  // Flat-rate postage estimate in AUD; null = per-item/unknown (e.g. eBay, whose
  // shipping is per-seller and comes back on each store_prices row instead).
  flatShippingAud: number | null;
  // A multi-vendor marketplace: one scrape source, many named sellers. Listings
  // carry a seller_id and the site presents the seller, not the marketplace.
  // Links to independently scraped retailers live in marketplace-sellers.config.ts.
  marketplace?: boolean;
  /** Pause a sealed source without deleting its configuration or existing observations. */
  sealedScrapingDisabled?: boolean;
  /** Independently verified sealed collection, separate from singles capability. */
  sealedShopify?: { collectionHandle: string; collectionHandles?: string[]; baseUrl?: string; requireMtgEvidence?: boolean };
  /** Verified WooCommerce Store API categories containing MTG sealed products. */
  sealedWooCommerce?: { categoryIds: number[]; baseUrl?: string };
  /** Rendered Odoo category; online availability requires independent verification. */
  sealedOdoo?: { categoryPath: string };
  /** Verified rendered Neto product category. */
  sealedNeto?: { categoryPath: string };
  /** Verified e-retailer ASP.NET category. */
  sealedAspNet?: { categoryUrl: string };
  sealedMagento?: { categoryPath: string };
  sealedMarketplace?: "game_locker";
  /** Flat sealed-order postage from the store's published shipping policy, AUD. */
  sealedShippingAud?: number | null;
  /** Order value at which that postage becomes free, AUD. */
  sealedFreeShippingThresholdAud?: number | null;
  // Present only for stores scraped via the generic Shopify scraper.
  shopify?: Omit<ShopifyStoreConfig, "id" | "baseUrl">;
  // Present only for stores scraped via the generic CrystalCommerce scraper.
  crystalCommerce?: Omit<CrystalCommerceStoreConfig, "id" | "baseUrl">;
  // Present only for stores scraped via the generic WooCommerce Store API scraper.
  wooCommerce?: Omit<WooCommerceStoreConfig, "id" | "baseUrl">;
  // Present only for stores scraped via the generic Magento HTML scraper.
  magento?: Omit<MagentoStoreConfig, "id" | "baseUrl">;
}

// Each of these six public storefronts was sampled independently, including its
// Secret Lair offers. Exact type + inventory tag covers every MTG set without
// walking a mixed catalogue or depending on the shop's changing navigation.
const GOOD_GAMES_SHOPIFY = {
  collectionHandle: null,
  productTypes: ["Magic: The Gathering TCG"],
  requiredTags: ["Inventory Type: SINGLES"],
  strictMatching: true,
  titleFormat: "retailer-catalogue",
  setAliases: GOOD_GAMES_SET_ALIASES,
  reskinNameSuffix: true,
  sourceNameCleanup: true,
  genericSetNames: ["Buy-A-Box Promos", "Prerelease Cards", "FNM Promos", "Game Day & Store Championship Promos"],
} satisfies Omit<ShopifyStoreConfig, "id" | "baseUrl">;

export const STORE_REGISTRY: StoreConfig[] = [
  { id: "fetch_tcg", name: "Fetch TCG", baseUrl: "https://www.fetchtcg.com", scraperEnabled: true, marketplace: true, logoUrl: null, flatShippingAud: null },
  { id: "mtg_mate", name: "MTG Mate", baseUrl: "https://www.mtgmate.com.au", scraperEnabled: true, logoUrl: null, flatShippingAud: 6.50 },
  { id: "card_critter", name: "Card Critter", baseUrl: "https://cardcritter.com.au", scraperEnabled: true, logoUrl: null, flatShippingAud: null },
  {
    // Multi-vendor marketplace. Twenty-five Australian Good Games venues sell
    // only here, so this is their only route into Scrymarket. Postage is per
    // seller and unknown, so it stays null rather than becoming free.
    id: "game_locker", name: "Game Locker", baseUrl: "https://gamelocker.co", scraperEnabled: true, sealedMarketplace: "game_locker",
    logoUrl: null, flatShippingAud: null, marketplace: true,
  },
  {
    // A full supported-finish crawl and page-scoped publication were verified
    // in a disposable database; listing pages are fetched sequentially.
    id: "bzaar", name: "Bzaar", baseUrl: "https://www.bzaar.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null, marketplace: true,
  },
  { id: "ryft", name: "Ryft", baseUrl: "https://www.ryft.com.au", scraperEnabled: false, sealedScrapingDisabled: true,
    logoUrl: null, flatShippingAud: 9.95, sealedShippingAud: 9.95, sealedFreeShippingThresholdAud: 150,
    sealedOdoo: { categoryPath: "/shop/category/trading-cards-magic-the-gathering-386" } },
  { id: "milsims", name: "Milsims Games", baseUrl: "https://www.milsims.com.au", scraperEnabled: false,
    logoUrl: null, flatShippingAud: null, sealedFreeShippingThresholdAud: 200,
    sealedNeto: { categoryPath: "/collectable-and-trading-card-games/magic-the-gathering/" } },
  { id: "the_games_shop", name: "The Games Shop", baseUrl: "https://www.thegamesshop.com.au", scraperEnabled: false,
    logoUrl: null, flatShippingAud: null,
    sealedAspNet: { categoryUrl: "https://www.thegamesshop.com.au/estore/category/trading%20card%20games/magic%20the%20gathering.aspx" } },
  {
    // Titles carry set and collector number ("(TMT-302)") and the SKU repeats
    // them with the finish ("MTG-TMT-302-F-…"), so it matches on identifiers
    // rather than names. Postage is a courier quote per order; unknown.
    id: "the_card_cave", name: "The Card Cave", baseUrl: "https://thecardcave.com.au",
    scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering-sealed" }, sealedFreeShippingThresholdAud: 300, logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-singles" },
  },
  {
    // WooCommerce Store API. The "Singles" category holds 17,448 products and the
    // SKU is a printing identifier (MTG-TRK-244 = set + collector), so it matches
    // exactly. Postage is a flat rate per order; unknown from the API.
    id: "mana_reserve", name: "The Mana Reserve", baseUrl: "https://manareserve.com.au",
    scraperEnabled: true, logoUrl: null, flatShippingAud: null,
    wooCommerce: { categoryId: 17 },
  },
  {
    // Magento/Adobe Commerce. Titles are "Set - Collector - Card - Rarity [- Foil]",
    // so every listing is an identified printing without opening a product page.
    // The REST API needs a token we do not have (401), so this reads the
    // storefront's server-rendered category listing.
    id: "nj_collectables", name: "NJ Collectables", baseUrl: "https://njcollectables.com.au", sealedMagento: { categoryPath: "trading-card-games/magic-the-gathering" },
    scraperEnabled: true, logoUrl: null, flatShippingAud: null,
    magento: { categoryPath: "tcg-singles/magic-singles", productListLimit: 36 },
  },
  // Public singles catalogues handled by SinglesCatalogueScraper.
  { id: "magic_hothub", name: "Magic Hothub", baseUrl: "https://www.magiccards.com.au", scraperEnabled: true, logoUrl: null, flatShippingAud: null },
  { id: "decked_out_gaming", name: "Decked Out Gaming", baseUrl: "https://www.deckedoutgaming.com", scraperEnabled: true, logoUrl: null, flatShippingAud: null },
  { id: "warhold", name: "Warhold", baseUrl: "https://www.warhold.com.au", scraperEnabled: true, logoUrl: null, flatShippingAud: null },
  {
    id: "good_games", sealedShopify: { collectionHandle: "coming-soon-magic-the-gathering" }, sealedFreeShippingThresholdAud: 75, name: "Good Games", baseUrl: "https://www.goodgames.com.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: null, shopify: { ...GOOD_GAMES_SHOPIFY },
  },
  {
    id: "gameology", sealedShippingAud: 12, name: "Gameology", baseUrl: "https://www.gameology.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering-booster-boxes" }, logoUrl: null,
    flatShippingAud: 10.00, shopify: { collectionHandle: "magic-the-gathering-singles" },
  },
  {
    id: "plenty_of_games", name: "Plenty of Games", baseUrl: "https://plentyofgames.com.au", scraperEnabled: true, logoUrl: null, sealedShopify: { collectionHandle: "mtg-sealed" },
    flatShippingAud: 7.00, shopify: { collectionHandle: "mtg-singles-all-products", setAliases: CATALOGUE_SET_ALIASES },
  },
  {
    id: "games_portal", name: "Games Portal", baseUrl: "https://gamesportal.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "sealed-magic-products" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "magic-singles-instock" },
  },
  {
    id: "guf", name: "GUF", baseUrl: "https://guf.com.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-instock-all-stores", locationVariants: true },
  },
  {
    id: "inn_games", sealedShopify: { collectionHandle: "mtg-sealed-booster-boxes", collectionHandles: ["mtg-sealed-booster-boxes", "mtg-sealed-booster-packs"] }, name: "Inn Games", baseUrl: "https://inngames.com.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "irresistible_force", sealedShippingAud: 10, sealedFreeShippingThresholdAud: 200, name: "Irresistible Force", baseUrl: "https://tcg.irresistibleforce.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering", baseUrl: "https://irresistibleforce.com.au" },
    logoUrl: "https://tcg.irresistibleforce.com.au/cdn/shop/files/IF_TCG-01_50757609-f096-420c-869a-3521e3059de4.png?v=1755745472&width=180",
    flatShippingAud: 6.50, shopify: { collectionHandle: "magic-the-gathering-singles" },
  },
  {
    id: "legends_and_collectables", name: "Legends & Collectables", baseUrl: "https://legendsandcollectables.com", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering-seal-boxes" },
    logoUrl: "https://www.legendsandcollectables.com/cdn/shop/files/Legends_and_collectables_logo_large.png?v=1651373462",
    flatShippingAud: 6.50, shopify: { collectionHandle: "magic-the-gathering-singles" },
  },
  {
    id: "lots_moore", sealedShippingAud: 8.9, name: "Lots Moore", baseUrl: "https://online.lotsmoore.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "mana_market", name: "Mana Market", baseUrl: "https://manamarket.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering-sealed" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "magic-the-gathering-singles" },
  },
  {
    id: "pro_gamers", name: "Pro Gamers", baseUrl: "https://progamers.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed-booster-boxes" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "rhystic_nostalgia", name: "Rhystic Nostalgia Gaming", baseUrl: "https://rhysticnostalgiagaming.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed-instock" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "tabernacle_games", name: "Tabernacle Games", baseUrl: "https://tcg.tabernaclegames.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "sealed-mtg" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "cardhouse", name: "Cardhouse", baseUrl: "https://www.cardhouse.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles" },
  },
  {
    id: "tcg_singles", name: "TCG Singles", baseUrl: "https://tcgsingles.com.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 8.50, shopify: { collectionHandles: ["all-magic-the-gathering"], productTypes: ["MTG Single"] },
  },
  {
    // Paused 2026-12-09: old Shopify origin redirects to Square Online; no verified singles adapter.
    id: "chromatic_games", name: "Chromatic Games", baseUrl: "https://www.chromaticgames.com.au", scraperEnabled: false, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-in-stock" },
  },
  {
    id: "general_games", sealedShopify: { collectionHandle: "magic-the-gathering" }, name: "General Games", baseUrl: "https://www.generalgames.com.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles" },
  },
  {
    id: "elemental_arcade", name: "Elemental Arcade", baseUrl: "https://elementalarcade.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering-sealed-products" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "magic-the-gathering-tcg-singles" },
  },
  {
    id: "ronin_games", sealedShippingAud: 15, sealedFreeShippingThresholdAud: 120, name: "Ronin Games", baseUrl: "https://roningames.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering-sealed-product" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "from_the_deep", sealedShippingAud: 10, name: "From the Deep Games", baseUrl: "https://fromthedeepgames.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed" },
    logoUrl: "https://fromthedeepgames.com.au/cdn/shop/files/FROMTHE_DEEP_logo-01_-_Chris_Senior_2_large.png?v=1639066356",
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "crit_hit", sealedShopify: { collectionHandle: "magic-the-gathering" }, name: "Crit Hit", baseUrl: "https://www.crithit.com.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "magic-the-gathering-singles" },
  },
  {
    id: "hr_games", name: "HR Games", baseUrl: "https://hrgames.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.50, sealedShopify: { collectionHandle: "magic-the-gathering-sealed", requireMtgEvidence: true },
    shopify: { collectionHandle: "magic-the-gathering-singles" },
  },
  {
    id: "mega_games", sealedShopify: { collectionHandle: "magic-the-gathering" }, sealedShippingAud: 22, name: "Mega Games", baseUrl: "https://www.megagames.com.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles" },
  },
  {
    id: "ozzie_collectables", sealedShopify: { collectionHandle: "magic-the-gathering-mtg-booster-box", collectionHandles: ["magic-the-gathering-mtg-booster-box", "magic-the-gather-mtg-commander-deck"] }, name: "Ozzie Collectables", baseUrl: "https://www.ozziecollectables.com", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles" },
  },
  {
    id: "playmantis", sealedShippingAud: 10.99, sealedFreeShippingThresholdAud: 150, name: "Playmantis", baseUrl: "https://playmantis.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering-all-sealed-products" }, logoUrl: null,
    // Verified 2026-12-10: the singles collection has passed 25,000 products, so the
    // product-type fallback must be configured. All 25,000 sampled products are
    // "Single Card"; sealed product is "Sealed Product", and the store's other TCGs
    // (Cyberpunk, Hellbreak) are sealed only.
    flatShippingAud: 6.50, shopify: { collectionHandle: "magic-the-gathering-singles", strictMatching: true, skuFormat: "finish-prefixed-set-collector", productTypes: ["Single Card"] },
  },
  {
    id: "raptor_games", sealedShopify: { collectionHandle: "magic-the-gathering" }, name: "Raptor Games", baseUrl: "https://raptorgames.com", scraperEnabled: true,
    logoUrl: "https://raptorgames.com/cdn/shop/files/TEAMRAPTOR.png?v=1738217064&width=600",
    flatShippingAud: 6.50, shopify: { collectionHandle: "magic-the-gathering-singles", titleFormat: "all-in-title" },
  },
  {
    id: "kastle_cards_and_games", name: "Kastle Cards & Games", baseUrl: "https://kastlecardsandgames.com", scraperEnabled: true,
    logoUrl: "https://kastlecardsandgames.com/cdn/shop/files/600259512_122106647535159492_7530305649160251594_n.jpg?height=200&v=1767776369",
    flatShippingAud: 6.50, shopify: { collectionHandle: "magic-the-gathering" },
  },
  {
    id: "shuffled", name: "Shuffled", baseUrl: "https://shuffled.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-booster-boxes" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "the_card_hub_australia", name: "The Card Hub Australia", baseUrl: "https://thecardhubaustralia.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles" },
  },
  {
    id: "that_game_store", name: "That Game Store", baseUrl: "https://thatgamestore.com.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-australia-instock" },
  },
  {
    id: "area52", name: "Area52", baseUrl: "https://singles.area52.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "sealed-mtg-product" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "shuffle_and_cut_games", name: "Shuffle and Cut Games", baseUrl: "https://shuffleandcutgames.com", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed-1" }, logoUrl: null,
    flatShippingAud: 6.50, shopify: { collectionHandle: "mtg-singles" },
  },
  {
    id: "the_games_district", name: "The Games District", baseUrl: "https://thegamesdistrict.com", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed-product" }, logoUrl: null,
    flatShippingAud: 7.0, shopify: { collectionHandle: "mtg-singles" },
  },
  {
    id: "the_hall_of_heroes", name: "The Hall Of Heroes", baseUrl: "https://thehallofheroes.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed-product-1" }, logoUrl: null,
    flatShippingAud: 10.0, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "cherry_collectables", name: "Cherry Collectables", baseUrl: "https://www.cherrycollectables.com.au/", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering" }, logoUrl: null,
    flatShippingAud: 9.0, shopify: { collectionHandle: "magic-the-gathering-singles", titleFormat: "flag-prefix" },
  },
  {
    id: "awgaming", name: "Aether Wyvern Games", baseUrl: "https://awgames.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed-all" }, logoUrl: null,
    flatShippingAud: 9.0, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    id: "spellroo_gaming", name: "Spellroo Gaming", baseUrl: "https://www.spellroogaming.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering-sealed" }, logoUrl: null,
    flatShippingAud: 9.0, shopify: { collectionHandle: "magic-the-gathering-singles" },
  },
  {
    // Sells only MTG singles, filed in per-set collections with no umbrella one.
    id: "arcane_alfred", name: "Arcane Alfred", baseUrl: "https://www.arcanealfred.com.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 5.85, shopify: { collectionHandle: null, titleFormat: "set-slash-collector", ignoreFoilTags: true },
  },
  {
    // A sweep is ~3,500 requests that visibly degrades their server (see the
    // CrystalCommerce section in CLAUDE.md). If 503s appear, lower CC_CONCURRENCY.
    id: "games_cube", name: "The Games Cube", baseUrl: "https://www.thegamescube.com", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.50, crystalCommerce: { categoryPrefix: "magic_singles", maxPagesPerCategory: 25 },
  },
  {
    // Bespoke ASP.NET store — scraped by cardtastic.ts, registered in run-all.ts.
    id: "cardtastic", name: "Cardtastic", baseUrl: "https://www.cardtastic.com.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 11.0,
  },
  {
    // Bespoke BigCommerce scraper (grandjgames.ts), registered in run-all.ts.
    // $6.50 is an estimate — their shipping page names no rate (Dec 2026).
    id: "grand_j_games", name: "Grand J Games", baseUrl: "https://grandjgames.com", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.50,
  },
  {
    // Repaired origin. Enabled only after exact-SKU fixture and local database checks.
    id: "mtg_singles_aus", name: "MTG Singles Australia", baseUrl: "https://www.mtgsinglesaustralia.com", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandles: ["mtg-singles-instock"], strictMatching: true, productTypes: ["MTG Single"], titleFormat: "retailer-catalogue" },
  },
  {
    // Bounded public sample: UUID[:finish] SKUs and Name | Set | Collector titles.
    // Explicit collectionHandles prevents the adapter broadening past this scope.
    id: "natos_tcg", name: "Nato's TCG", baseUrl: "https://natostcg.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandles: ["magic-singles"], productTypes: ["MTG Single"], strictMatching: true, titleFormat: "pipe-printing" },
  },
  {
    // Hobbit singles only; never broaden to this store's mixed Magic collection.
    id: "out_of_action", name: "Out of Action", baseUrl: "https://outofaction.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandles: ["mtg-the-hobbit"], productTypes: ["Trading Card"], strictMatching: true, titleFormat: "out-of-action" },
    sealedShopify: { collectionHandle: "sealed-product", requireMtgEvidence: true }, sealedShippingAud: 10.95, sealedFreeShippingThresholdAud: 150,
  },
  {
    // Verified independent stock from Modbury on shared printings. Exact type and
    // inventory tag cover all MTG singles, including Secret Lair, without sealed stock.
    id: "good_games_north", name: "Good Games North", baseUrl: "https://www.goodgamesnorth.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { ...GOOD_GAMES_SHOPIFY },
  },
  {
    // The only other Australian Good Games venue with its own Shopify storefront
    // (the rest trade through the Game Locker marketplace, which publishes no
    // per-store catalogue). Per-set collections only, so this walks the whole
    // in-stock catalogue filtered to the MTG type and SINGLES tag.
    id: "good_games_cannington", name: "Good Games Cannington", baseUrl: "https://goodgamescannington.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { ...GOOD_GAMES_SHOPIFY },
  },
  { id: "dragons_beard", name: "The Dragon's Beard", baseUrl: "https://thedragonsbeard.com.au", scraperEnabled: true, logoUrl: null, flatShippingAud: 6.00, shopify: { collectionHandle: "mtg-singles" } },
  {
    // $3 is their "Singles - Standard" rate (shipping policy, Nov 2026).
    id: "dragons_lair", sealedShopify: { collectionHandle: "magic-sealed" }, name: "Dragon's Lair", baseUrl: "https://dragonslair.au", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 3.0, shopify: { collectionHandle: "mtg-singles-instock" },
  },
  {
    // No flat rate published — shipping is quoted at checkout (policy, Nov 2026).
    // $6 is an estimate until shipping rates are scraped.
    id: "archivum_custodio", name: "Archivum Custodio", baseUrl: "https://archivumcustodio.com", scraperEnabled: true, logoUrl: null,
    flatShippingAud: 6.0, shopify: { collectionHandle: "buy-singles" },
  },
  {
    id: "fabled_games", name: "Fabled Games", baseUrl: "https://fabledgames.store", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    // The main magic-the-gathering collection mixes singles; these three hold
    // only packs/boxes and the sealed-product collection is the widest scope.
    sealedShopify: { collectionHandle: "magic-the-gathering-sealed-product", collectionHandles: ["magic-the-gathering-sealed-product", "magic-the-gathering-booster-packs", "magic-the-gathering-booster-packs-copy", "magic-the-gathering-booster-boxes-copy"], requireMtgEvidence: true },
    shopify: { collectionHandle: "magic-the-gathering-singles", strictMatching: true, productTypes: ["MTG Single"] },
  },
  {
    id: "one_place_tcs", sealedShopify: { collectionHandle: "magic-the-gathering-singles-copy" }, name: "One Place Trading Card Shop", baseUrl: "https://oneplacetcs.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles", strictMatching: true, productTypes: ["MTG Single"] },
  },
  {
    id: "moon_mtg", name: "Moon MTG", baseUrl: "https://moonmtg.com", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "cards-in-stock", strictMatching: true, productTypes: [""], titleFormat: "variant-code" },
  },
  {
    id: "deck_forge", name: "Deck Forge", baseUrl: "https://deckforge.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-in-stock", strictMatching: true, productTypes: ["MTG Single"], titleFormat: "collector-set-title" },
  },
  {
    id: "games_arena_88", sealedShippingAud: 15, name: "88 Games Arena", baseUrl: "https://www.88gamesarena.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed-products-australia-88-games-arena" },
    logoUrl: null, flatShippingAud: 8,
    shopify: { collectionHandle: "mtg-singles-australia-88-games-arena", strictMatching: true, productTypes: ["Magic: The Gathering Singles"] },
  },
  {
    id: "heretics_haven", name: "Heretics Haven TCG", baseUrl: "https://tcg.hereticshaven.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: 10.2,
    shopify: { collectionHandle: "mtg-singles", strictMatching: true, productTypes: ["MTG Single"] },
  },
  {
    // Titles are "Name 304/190 (Set)  - Treatment". The numbered catalogue parser
    // reads the collector and the set, and drops to name matching for the few
    // listings whose only extra evidence is a language/treatment annotation.
    id: "adventurers_guild", sealedShopify: { collectionHandle: "magic-the-gathering" }, name: "The Adventurers Guild", baseUrl: "https://www.theadventurersguild.com.au", scraperEnabled: true,
    logoUrl: "https://cdn.shopify.com/s/files/1/0735/5219/9959/files/Untitled_design_2_412cced0-c5b7-480c-bd10-347a848f3d23.webp?height=628&pad_color=ffffff&v=1704772100&width=1200", flatShippingAud: null,
    shopify: { collectionHandle: "mtg-singles-1", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue", setAliases: CATALOGUE_SET_ALIASES },
  },
  {
    id: "good_games_adelaide", name: "Good Games Adelaide", baseUrl: "https://ggadelaide.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { ...GOOD_GAMES_SHOPIFY },
  },
  {
    id: "good_games_morley", name: "Good Games Morley", baseUrl: "https://goodgamesmorley.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { ...GOOD_GAMES_SHOPIFY },
  },
  {
    id: "rnr_hobbies", sealedShopify: { collectionHandle: "magic-the-gathering" }, name: "R&R Hobbies", baseUrl: "https://www.rnrhobbies.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: 14.5,
    shopify: { collectionHandle: "mtg-singles", strictMatching: true, productTypes: ["MTG Singles"], titleFormat: "bracket-code" },
  },
  {
    // "Sephiroth, Fabled SOLDIER (0317) (Borderless) - FINAL FANTASY (FIN)".
    // The collector sits before optional treatment brackets; listings without
    // one (e.g. "(Showcase) (Surge Foil) - Star Trek (TRK)") stay unmatched
    // unless the name/set/treatment combination leaves a single printing.
    id: "urban_empire", sealedShopify: { collectionHandle: "mtg" }, name: "Urban Empire Collectables", baseUrl: "https://urbanempirecollectables.com", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles", strictMatching: true, productTypes: ["Singles"], titleFormat: "collector-set-title", setAliases: CATALOGUE_SET_ALIASES },
  },
  {
    // "Timeless Lotus 143 Mythic Commander: Lorwyn Eclipsed Magic: The
    // Gathering NM". Set labels need the Commander/Universes Beyond conversions;
    // the trailing "NM" is optional so newer titles are not dropped.
    id: "hoko_collectables", name: "HOKO Collectables", baseUrl: "https://www.hokocollectables.com", scraperEnabled: true,
    logoUrl: null, flatShippingAud: 3,
    shopify: { collectionHandle: "mtg-singles", strictMatching: true, productTypes: ["MTG Single", "Magic: The Gathering Single", "Trading Card Single"], titleFormat: "collector-set-title", setAliases: HOKO_SET_ALIASES },
  },
  {
    // Singles sit inside the mixed "magic-the-gathering" collection; the product
    // type filters sealed products out. Set and collector live only in the SKU
    // (MTG-SIN-TLA-77); the title is emoji-decorated prose.
    id: "hololuck", sealedShippingAud: 10, sealedFreeShippingThresholdAud: 50, name: "Hololuck", baseUrl: "https://hololuck.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed" },
    logoUrl: null, flatShippingAud: 10,
    shopify: { collectionHandle: "magic-the-gathering", strictMatching: true, productTypes: ["Singles"], titleFormat: "sku-printing" },
  },
  {
    id: "eternal_magic", name: "Eternal Magic", baseUrl: "https://eternalmagic.cc", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed" },
    logoUrl: "https://eternalmagic.cc/cdn/shop/files/EM_logo-long_0efec138-fab7-44ec-bc7e-5ff8fcb01efe_1396x630.png?v=1758034765", flatShippingAud: null,
    shopify: { collectionHandle: "mtg-singles-instock", strictMatching: true, productTypes: ["MTG Single"] },
  },
  {
    id: "holo_collectables", name: "Holo Collectables", baseUrl: "https://holocollectables.com.au", scraperEnabled: false,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "mtg", strictMatching: true },
  },
  {
    // SKU carries language, set, collector and finish (MTG-EN-SOA-34-NO-1).
    // Titles put the set name in brackets, which the standard parser understands.
    id: "mighty_cool_games", name: "Mighty Cool Games", baseUrl: "https://mightycoolgames.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "mtg-singles-available", strictMatching: true, productTypes: ["MTG Single"], setAliases: CATALOGUE_SET_ALIASES },
  },
  {
    id: "jenes_mtg", name: "Jene's MTG", baseUrl: "https://jenesmtg.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: null, strictMatching: true, titleFormat: "pipe-printing" },
  },
  {
    id: "luna_cards", name: "Luna Cards", baseUrl: "https://www.lunacards.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed" },
    logoUrl: "https://www.lunacards.com.au/cdn/shop/files/Google_Account_DP.png?v=1725519178", flatShippingAud: null,
    shopify: { collectionHandle: null, strictMatching: true, productTypes: ["MTG Single"] },
  },
  {
    id: "good_games_modbury", name: "Good Games Modbury", baseUrl: "https://ggmodbury.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { ...GOOD_GAMES_SHOPIFY },
  },
  {
    id: "manacat", name: "ManaCat", baseUrl: "https://manacat.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    // Dedicated sealed handles; titles often omit "Magic: The Gathering".
    sealedShopify: { collectionHandle: "mtg-sealed", collectionHandles: ["mtg-sealed", "mtg-in-stock-sealed"] },
    shopify: { collectionHandle: "mtg-singles", strictMatching: true, titleFormat: "retailer-catalogue", productTypes: ["MTG Single"] },
  },
  {
    id: "games_shed", sealedFreeShippingThresholdAud: 150, name: "Games Shed", baseUrl: "https://gamesshed.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "sealed-mtg-collection" },
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles", strictMatching: true, titleFormat: "retailer-catalogue", productTypes: ["Magic: The Gathering Singles"] },
  },
  {
    id: "mayhem_collectables", name: "Mayhem Collectables", baseUrl: "https://www.mayhemcollectables.com.au", scraperEnabled: true, singlesScrapingDisabled: true,
    logoUrl: null, flatShippingAud: null,
    // The older "mtg-singles" and "…-gl" collections are empty; "mtg-all-stock"
    // holds the live stock and "mtg-all" the same catalogue including sold-out.
    shopify: { collectionHandle: "mtg-all-stock", strictMatching: true, titleFormat: "retailer-catalogue" },
  },
  {
    id: "card_armada", name: "Card Armada", baseUrl: "https://thecardarmada.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "mtg-singles", strictMatching: true, titleFormat: "retailer-catalogue", productTypes: ["MTG Singles"] },
  },
  {
    id: "frenly_bricks", name: "Frenly Bricks", baseUrl: "https://frenlybricks.store", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles", strictMatching: true, titleFormat: "retailer-catalogue", productTypes: ["Trading Cards"] },
    sealedShopify: { collectionHandle: "magic-the-gathering-sealed", collectionHandles: ["magic-the-gathering-sealed", "magic-the-gathering-booster-boxes", "mtg-sealed"] },
    sealedShippingAud: 9.95, sealedFreeShippingThresholdAud: 100,
  },
  {
    id: "turtle_tcg", sealedShopify: { collectionHandle: "magic-the-gathering" }, sealedShippingAud: 10, name: "Turtle TCG", baseUrl: "https://turtletcg.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "all-magic-singles", strictMatching: true, titleFormat: "retailer-catalogue", productTypes: ["Magic: The Gathering TCG"] },
  },
  {
    id: "cardbot", sealedShopify: { collectionHandle: "magic-the-gathering" }, sealedFreeShippingThresholdAud: 250, name: "CardBot", baseUrl: "https://cardbot.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering", strictMatching: true, titleFormat: "retailer-catalogue", productTypes: ["Magic: The Gathering TCG", "MTG Single", "MTG Singles"] },
  },
  {
    id: "mint_collectables", sealedShopify: { collectionHandle: "magic-of-the-gathering" }, name: "Mint Collectables", baseUrl: "https://mintcollectables.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue", setAliases: CATALOGUE_SET_ALIASES, sourceNameCleanup: true },
  },
  {
    id: "wonderland_games", name: "Wonderland Games", baseUrl: "https://www.wonderlandgames.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering-sealed" }, sealedShippingAud: 15, sealedFreeShippingThresholdAud: 250,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "mtg-singles-binderpos", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue" },
  },
  {
    id: "duellers_den", name: "Duellers Den", baseUrl: "https://duellersden.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles-gl", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue", setAliases: CATALOGUE_SET_ALIASES, sourceNameCleanup: true },
  },
  {
    id: "turn_order_games", name: "Turn Order Games", baseUrl: "https://www.turnordergames.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue" },
  },
  {
    id: "kc_collectibles", name: "KC Collectibles", baseUrl: "https://kccollectibles.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue" },
  },
  {
    id: "cardboard_vault", sealedFreeShippingThresholdAud: 150, name: "Cardboard Vault", baseUrl: "https://cardboardvault.au", scraperEnabled: true, sealedShopify: { collectionHandle: "magic-the-gathering-sealed" },
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles-1", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue" },
  },
  {
    id: "horizon_trading_cards", name: "Horizon Trading Cards", baseUrl: "https://horizontradingcards.com", scraperEnabled: true, sealedShopify: { collectionHandle: "mtg-sealed" },
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "mtg-singles", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue" },
  },
  {
    id: "good_games_greensborough", name: "Good Games Greensborough", baseUrl: "https://gggreensborough.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { ...GOOD_GAMES_SHOPIFY },
  },
  {
    id: "zen_collective", name: "Zen Collective", baseUrl: "https://zencollectiveshop.co", scraperEnabled: true, sealedShopify: { collectionHandle: "ptcg-magic-the-gathering" },
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "mtg-lorwyn-eclipsed", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue" },
  },
  {
    id: "wargaming_agency", name: "Wargaming Agency", baseUrl: "https://wargamingagency.com", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true },
    shopify: { collectionHandle: "magic-the-gathering-singles", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue" },
  },
  {
    id: "the_collectorsmith", name: "The CollectorSmith", baseUrl: "https://www.thecollectorsmith.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "mtg-singles-gl", strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue" },
  },
  {
    id: "heroes_quarters", sealedFreeShippingThresholdAud: 250, name: "Heroes Quarters", baseUrl: "https://heroesquarters.com.au", scraperEnabled: true, sealedShopify: { collectionHandle: "sealed-magic-the-gathering" },
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-singles", strictMatching: true, productTypes: ["Single"], titleFormat: "retailer-catalogue" },
  },
  {
    // The "tcg-singles" collection is empty; singles live in the store-wide
    // "Magic: The Gathering TCG" type alongside sealed. The numbered catalogue
    // parser rejects sealed titles because they carry no collector number.
    id: "omega_games", sealedShopify: { collectionHandle: "magic-the-gathering" }, name: "Omega Games Busselton", baseUrl: "https://omegagames.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: null, strictMatching: true, productTypes: ["Magic: The Gathering TCG"], titleFormat: "retailer-catalogue", setAliases: CATALOGUE_SET_ALIASES },
  },
  // Sealed-only integrations: the singles gate stays off until independently validated.
  { id: "arkhaven", name: "Arkhaven Games & Hobbies", baseUrl: "https://arkhaven.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "franks_collectable_cards", name: "Frank's Collectable Cards", baseUrl: "https://frankscollectablecards.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "dorky_desires", name: "Dorky Desires", baseUrl: "https://dorkydesires.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "online_coins_collectables", name: "Online Coins and Collectables", baseUrl: "https://onlinecoinsandcollectables.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "games_world", name: "Games World", baseUrl: "https://www.gamesworld.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedWooCommerce: { categoryIds: [1886, 2476, 2477, 2475, 2481, 2482] } },
  { id: "mind_games", name: "Mind Games", baseUrl: "https://www.m-g.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedWooCommerce: { categoryIds: [158] } },
  { id: "dark_wolf_collectibles", name: "Dark Wolf Collectibles", baseUrl: "https://darkwolfcollectibles.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedWooCommerce: { categoryIds: [77] } },
  { id: "tcg_overvault", name: "TCG Overvault", baseUrl: "https://tcgovervault.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedWooCommerce: { categoryIds: [1144] } },
  {
    // Titles carry name + (SET collector) and the SKU repeats it (MTG-FIN-1);
    // attributes declare condition, finish and language explicitly. Prices are
    // integer minor units (2061 = $20.61); the store's generated SEO description
    // prints the raw value as dollars, so it is not a price source.
    id: "xotiktcg", name: "XOTIK TCG", baseUrl: "https://xotiktcg.com", scraperEnabled: true, logoUrl: null, flatShippingAud: null,
    wooCommerce: { categoryIds: [87, 98, 111] },
    sealedWooCommerce: { categoryIds: [110] },
  },
  // Five sealed products, currently all out of stock; the source is configured so
  // restocks publish without another code change.
  { id: "the_collectors_syndicate", name: "The Collectors Syndicate", baseUrl: "https://tcsyndicate.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedWooCommerce: { categoryIds: [28] } },
  { id: "cards_and_combat", name: "Cards and Combat", baseUrl: "https://cardsandcombat.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", collectionHandles: ["magic-the-gathering", "mtg", "mtg-the-hobbit-1"] } },
  { id: "awno_games", name: "AWNO Games", baseUrl: "https://awnogames.com.au", scraperEnabled: true, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering" },
    // Titles carry name, collector and rarity; the product description adds the
    // set name and stated condition. Non-English stock is explicitly labelled.
    shopify: { collectionHandle: "mtg-singles", productTypes: ["Magic: The Gathering Singles"], strictMatching: true, titleFormat: "description-printing", setAliases: CATALOGUE_SET_ALIASES } },
  { id: "dragons_of_the_coast", name: "Dragons of the Coast", baseUrl: "https://dragonsofthecoast.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering" } },
  // Server-rendered bespoke storefront (Shopify variants behind it). Its own
  // Storefront token belongs to the store's widget and is not used.
  { id: "beskar_forge", name: "Beskar Forge Gaming", baseUrl: "https://beskarforge.com.au", scraperEnabled: true, logoUrl: null, flatShippingAud: null },
  { id: "gb_toys", name: "GB Toys", baseUrl: "https://gbtoys.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "lootable", name: "Lootable", baseUrl: "https://lootable.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering-sealed" } },
  { id: "crystal_collectables_tcg", name: "Crystal Collectables TCG", baseUrl: "https://crystalcollectablestcg.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    // Titles append "<set name> <SETCODE> Magic: The Gathering"; the sealed matcher
    // strips that verified suffix before tokenising.
    sealedShopify: { collectionHandle: "mtg-sealed" },
    shopify: { collectionHandle: "magic-the-gathering-singles", productTypes: ["Magic: The Gathering Singles"], strictMatching: true, titleFormat: "crystal-collectables" } },
  { id: "gate_keepers_tcg", sealedFreeShippingThresholdAud: 250, name: "Gate Keepers TCG & Collectables", baseUrl: "https://gatekeeperstcg.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-sealed" } },
  { id: "just_card_stuff", name: "Just Card Stuff", baseUrl: "https://justcardstuff.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "tcg-magic-the-gathering-sealed-product" } },
  { id: "tabletop_commons", sealedShippingAud: 11, sealedFreeShippingThresholdAud: 100, name: "Tabletop Commons", baseUrl: "https://tabletopcommons.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering-sealed" } },
  { id: "team_card_titan", name: "Team Card Titan", baseUrl: "https://teamcardtitan.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering-trading-card-game" } },
  { id: "troll_aus_melbourne", name: "Troll Aus Melbourne", baseUrl: "https://trollaustraliamelb.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "mtg-sealed" } },
  { id: "hobby_kitz", sealedFreeShippingThresholdAud: 200, name: "Hobby Kitz", baseUrl: "https://hobbykitz.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "beaches_tcg", name: "Beaches TCG", baseUrl: "https://beachestcg.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "collectible_madness", sealedFreeShippingThresholdAud: 175, name: "Collectible Madness", baseUrl: "https://collectiblemadness.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "eclipse_games", sealedShippingAud: 10, sealedFreeShippingThresholdAud: 300, name: "Eclipse Games", baseUrl: "https://eclipsegames.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering-tcg" } },
  { id: "fastbreak_cards_collectables", name: "FastBreak Cards & Collectables", baseUrl: "https://fastbreakcollectables.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "filmsmen", name: "Filmsmen", baseUrl: "https://vault-collectables.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "mtg" } },
  { id: "first_games", sealedShippingAud: 14, sealedFreeShippingThresholdAud: 250, name: "First Games", baseUrl: "https://firstgames.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "flinch_coffee_play", sealedShippingAud: 15, name: "Flinch Coffee & Play", baseUrl: "https://flinchcollectibles.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "fluke_box", name: "Fluke & Box", baseUrl: "https://flukeandbox.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "gamers_village", sealedShippingAud: 10, sealedFreeShippingThresholdAud: 220, name: "Gamers Village", baseUrl: "https://gamers-village.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering-ccg" } },
  { id: "gaming_grounds", name: "Gaming Grounds", baseUrl: "https://gaminggrounds.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "hobby_collectors_australia", name: "Hobby Collectors Australia", baseUrl: "https://hobbycollectorsaustralia.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "all-magic-the-gathering-products" } },
  { id: "hobbyco", sealedShippingAud: 9.9, sealedFreeShippingThresholdAud: 125, name: "Hobbyco", baseUrl: "https://hobbyco.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "kollecter", name: "Kollecter", baseUrl: "https://kollecter.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "low_pop_trading_co", name: "Low Pop Trading Co", baseUrl: "https://lowpop.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "flesh-and-blood-copy" } },
  { id: "metro_hobbies", name: "Metro Hobbies", baseUrl: "https://metrohobbies.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "sports_card_store", sealedShippingAud: 16, name: "Sports Card Store", baseUrl: "https://sportscardstore.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "mtg" } },
  { id: "the_combat_company", name: "The Combat Company", baseUrl: "https://thecombatcompany.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "the_final_boss_collectables", name: "The Final Boss Collectables", baseUrl: "https://thefinalbosscollectables.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering-tcg-boxes-and-packs" } },
  { id: "trainer_town", name: "Trainer Town", baseUrl: "https://trainertown.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" }, sealedShippingAud: 12, sealedFreeShippingThresholdAud: 500 },
  { id: "unplugged_games", name: "Unplugged Games", baseUrl: "https://unpluggedgames.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "vault_games", name: "Vault Games", baseUrl: "https://vaultgames.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" }, sealedShippingAud: 15, sealedFreeShippingThresholdAud: 200 },
  { id: "blacklist_cards", name: "Blacklist Cards", baseUrl: "https://blacklistcards.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering-products" } },
  { id: "collectors_colosseum", name: "Collectors Colosseum", baseUrl: "https://collectorscolosseum.online", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "games_empire", sealedShippingAud: 8.99, name: "Games Empire", baseUrl: "https://gamesempire.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "gap_games", sealedShippingAud: 10, name: "GAP Games", baseUrl: "https://gapgames.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "hobbishack", name: "HobbiShack", baseUrl: "https://hobbishack.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "mtg-boosters" } },
  { id: "pokebox", sealedShippingAud: 10, sealedFreeShippingThresholdAud: 250, name: "PokéBox", baseUrl: "https://pokebox.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering-trading-card-games" } },
  { id: "tcgroup_australia", sealedShippingAud: 10, name: "TCGroup Australia", baseUrl: "https://tcgroupau.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" } },
  { id: "the_vault", name: "The Vault", baseUrl: "https://the-vault.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null },
  // ── Verified from the 2026-12-14 retailer directory audit ────────────────
  // Each scope below was sampled from the live public catalogue before being
  // registered. Sealed-only stores keep scraperEnabled: false; their sealed
  // source is independent of the singles gate.
  {
    // Titles are "Name (0174) [Iconic Masters]" and the SKU is Format A
    // (SET-COLLECTOR-LANG-FINISH), so set, collector and finish are exact.
    id: "deckadice", name: "DeckADice", baseUrl: "https://www.deckadice.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles", productTypes: ["MTG Single"], strictMatching: true },
  },
  {
    // Titles put the set and collector in a parenthetical ("Tempt with Glory
    // (C13-024) - Commander 2013"); the SKU repeats set and collector.
    id: "reefside_games", name: "Reefside Games", baseUrl: "https://reefsidegames.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles", productTypes: ["MTG Single"], strictMatching: true },
  },
  {
    // No custom domain; this is the storefront's own host. Titles are
    // "Name [Set Name]" and the SKU is Format A, so the printing is exact.
    id: "scenic_isle_gaming", name: "Scenic Isle Gaming", baseUrl: "https://scenicisle.myshopify.com", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "mtg-singles-all-products", productTypes: ["MTG Single"], strictMatching: true },
  },
  {
    // Titles are "Name 254 (Reality Fracture) - Foil"; the standard parser
    // reads the collector before the set parenthetical and the finish suffix.
    id: "steel_city_games", name: "Steel City Games", baseUrl: "https://www.steelcitygames.com.au", scraperEnabled: true,
    logoUrl: null, flatShippingAud: null,
    shopify: { collectionHandle: "magic-the-gathering-singles", productTypes: ["Magic: The Gathering TCG"], strictMatching: true },
  },
  { id: "behold_games", name: "Behold Games", baseUrl: "https://beholdgames.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true } },
  { id: "card_traders_australia", name: "Card Traders Australia", baseUrl: "https://cardtradersaustralia.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true } },
  {
    // The MTG collection's handle is "sports-1" (titled "Magic"); only three
    // sealed products at review, all MTG.
    id: "ace_collectibles", name: "ACE Collectibles", baseUrl: "https://www.acecollectibles.com.au", scraperEnabled: false,
    logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "sports-1", requireMtgEvidence: true },
  },
  { id: "games_chain", name: "Games Chain", baseUrl: "https://www.gameschain.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true } },
  { id: "games_corner", name: "The Games Corner", baseUrl: "https://www.thegamescorner.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true } },
  { id: "gametraders_rouse_hill", name: "Gametraders Rouse Hill", baseUrl: "https://www.gametradersrousehill.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", collectionHandles: ["magic-the-gathering", "magic-the-gathering-all"], requireMtgEvidence: true } },
  { id: "kings_comics", name: "Kings Comics", baseUrl: "https://kingscomics.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true } },
  { id: "popin_collectables", name: "POPin Collectables", baseUrl: "https://popincollectables.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering-card-game", requireMtgEvidence: true } },
  { id: "goldfields_toys_games", name: "Goldfields Toys & Games", baseUrl: "https://goldfieldsgames.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "mtg-booster-packs-boxes", collectionHandles: ["mtg-booster-packs-boxes", "mtg-commander-decks", "mtg-starter-sets-bundle-packs"], requireMtgEvidence: true } },
  { id: "hobby_bastion", name: "Hobby Bastion", baseUrl: "https://www.hobbybastion.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true } },
  {
    // Titles often shorten the game to "MTG"; the handle is the store's MTG
    // sealed section only.
    id: "pop_culture_larrikin", name: "Pop Culture Larrikin", baseUrl: "https://popculturelarrikin.com", scraperEnabled: false,
    logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "mtg-sealed" },
  },
  // T One Australia is not registered: its "Sealed Magic The Gathering" collection holds
  // individual Secret Lair deck cards, not sealed product, and nothing there matches the
  // MTGJSON sealed catalogue.
  {
    // The handle and product type ("MTG Sealed") are MTG-only, but titles omit
    // the game name ("Star Trek - Prerelease Pack").
    id: "top_deck_games", name: "Top Deck Games", baseUrl: "https://topdeckgames.com.au", scraperEnabled: false,
    logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "mtg-sealed" },
  },
  { id: "sjay2k", name: "Sjay2k", baseUrl: "https://www.sjay2k.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic", requireMtgEvidence: true } },
  { id: "bazinga_cards", name: "Bazinga Cards, Collectibles & Arcade", baseUrl: "https://www.bazingacards.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "mtg", requireMtgEvidence: true } },
  { id: "card_x_collectables", name: "Card X Collectables", baseUrl: "https://www.cxcollectables.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", collectionHandles: ["magic-the-gathering", "magic-the-gathering-secret-lair", "magic-the-gathering-universes-beyond", "magic-the-gathering-universes-within"], requireMtgEvidence: true } },
  { id: "gametraders_seaford", name: "Gametraders Seaford", baseUrl: "https://gametradersseaford.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-boosters", collectionHandles: ["magic-boosters", "magic-tcg"], requireMtgEvidence: true } },
  { id: "savvy_trainer", name: "Savvy Trainer", baseUrl: "https://savvytrainertcg.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true } },
  { id: "troll_aus", name: "Troll Australia", baseUrl: "https://www.trollaustralia.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering-sealed", requireMtgEvidence: true } },
  { id: "diablos_vault", name: "Diablo's Vault", baseUrl: "https://www.diablosvault.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering-1", collectionHandles: ["magic-the-gathering-1", "magic-the-gathering-secret-lair", "mtg-booster-boxes"], requireMtgEvidence: true } },
  { id: "wargamers_hub", name: "WarGamers Hub", baseUrl: "https://www.wargamershub.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true } },
  { id: "everson_emporium", name: "Everson Emporium", baseUrl: "https://eetcg.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering-tcg", requireMtgEvidence: true } },
  { id: "gametraders_chermside", name: "Gametraders Chermside", baseUrl: "https://www.gametraderschermside.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "trading-cards-magic", requireMtgEvidence: true } },
  { id: "pro_hobbies", name: "Pro Hobbies", baseUrl: "https://www.prohobbies.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "mtg-boosters-boxes", requireMtgEvidence: true } },
  { id: "blackheart_games", name: "Blackheart Games & Hobbies", baseUrl: "https://www.blackheartgames.com.au", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "tcg-mtg", requireMtgEvidence: true } },
  {
    // The handle is MTG-only, but many titles omit the game name.
    id: "t3_games", name: "T3 Games", baseUrl: "https://t3games.com.au", scraperEnabled: false,
    logoUrl: null, flatShippingAud: null, sealedShopify: { collectionHandle: "magic-the-gathering" },
  },
  { id: "hbt_collectables", name: "HBT Collectables", baseUrl: "https://www.hbtcollectables.com", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true } },
  { id: "collectors_space", name: "Collectors Space", baseUrl: "https://collectors-space.shop", scraperEnabled: false, logoUrl: null, flatShippingAud: null,
    sealedShopify: { collectionHandle: "magic-the-gathering", requireMtgEvidence: true } },
  { id: "ebay_au", name: "eBay AU", baseUrl: "https://www.ebay.com.au", scraperEnabled: true, logoUrl: null, flatShippingAud: null },
];

/**
 * Registry entries that are scraped via the generic Shopify scraper.
 *
 * Disabled stores are excluded here, not just in the caller. runAllStores() re-reads
 * the gate from stores.scraper_enabled, but run-store.ts goes straight to SCRAPERS —
 * so leaving a disabled store in this list means `scrape:gamescube` happily scrapes a
 * store marked disabled pending its owner's permission.
 */
export function shopifyStores(): ShopifyStoreConfig[] {
  return STORE_REGISTRY.filter(
    (s): s is StoreConfig & { shopify: NonNullable<StoreConfig["shopify"]> } =>
      s.scraperEnabled && !s.singlesScrapingDisabled && s.shopify !== undefined
  ).map((s) => ({ id: s.id, baseUrl: s.baseUrl, ...s.shopify }));
}

/**
 * A registered store's base URL, without a trailing slash. For the bespoke scrapers
 * (MTG Mate, Cardtastic, Grand J Games), so the URL lives only in STORE_REGISTRY.
 */
export function storeBaseUrl(id: string): string {
  const store = STORE_REGISTRY.find((s) => s.id === id);
  if (!store) throw new Error(`No store "${id}" in STORE_REGISTRY`);
  return store.baseUrl.replace(/\/+$/, "");
}

/** Registry entries that are scraped via the generic CrystalCommerce scraper. Disabled stores excluded — see shopifyStores(). */
export function crystalCommerceStores(): CrystalCommerceStoreConfig[] {
  return STORE_REGISTRY.filter(
    (s): s is StoreConfig & { crystalCommerce: NonNullable<StoreConfig["crystalCommerce"]> } =>
      s.scraperEnabled && s.crystalCommerce !== undefined
  ).map((s) => ({ id: s.id, baseUrl: s.baseUrl, ...s.crystalCommerce }));
}

export function wooCommerceStores(): WooCommerceStoreConfig[] {
  return STORE_REGISTRY.filter(
    (s): s is StoreConfig & { wooCommerce: NonNullable<StoreConfig["wooCommerce"]> } =>
      s.scraperEnabled && !s.singlesScrapingDisabled && s.wooCommerce !== undefined
  ).map((s) => ({ id: s.id, baseUrl: s.baseUrl, ...s.wooCommerce }));
}

/** Sealed scheduling is independent of the singles gate. */
export function sealedStores(): StoreConfig[] {
  return STORE_REGISTRY.filter((s) => !s.sealedScrapingDisabled
    && (s.sealedShopify || s.sealedWooCommerce || s.sealedOdoo || s.sealedNeto || s.sealedAspNet || s.sealedMagento || s.sealedMarketplace));
}

export function magentoStores(): MagentoStoreConfig[] {
  return STORE_REGISTRY.filter(
    (s): s is StoreConfig & { magento: NonNullable<StoreConfig["magento"]> } =>
      s.scraperEnabled && s.magento !== undefined
  ).map((s) => ({ id: s.id, baseUrl: s.baseUrl, ...s.magento }));
}
