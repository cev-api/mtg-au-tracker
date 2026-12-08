/**
 * Verified marketplace-seller → direct-retailer links.
 *
 * A marketplace seller is only ever equated with a directly scraped store here.
 * Nothing infers a link at runtime: no name normalisation, no substring match, no
 * "looks similar". Two Good Games venues are different shops with different stock,
 * and collapsing them would publish one retailer's prices as another's.
 *
 * ## How an entry was verified
 *
 * Two independent factors must both agree, and the evidence string records them so
 * a future reader can re-check rather than trust:
 *
 *   1. the marketplace's seller name equals the registered store's name, and
 *   2. that store's own base-URL domain carries the same distinctive token.
 *
 * A seller that fails either check is left unlinked — it then appears on the site
 * under its own name, which is correct for a retailer we do not scrape directly.
 * Venue-level stores (`gggreensborough`, `goodgamescannington`, …) stay separate
 * from the national `good_games` web store on purpose: they hold different stock
 * and ship from different places.
 *
 * ## What a link does
 *
 * It suppresses the marketplace copy of an offer when the direct retailer already
 * has one for that printing (see market/card-listings.ts), so the site shows the
 * retailer once and prefers its own scrape. The marketplace still supplies the
 * printing when the direct scrape is missing it.
 */

export interface VerifiedSellerLink {
  /** Marketplace store id, e.g. "game_locker". */
  marketplaceStoreId: string;
  /** The marketplace's own seller identifier. */
  sellerId: string;
  /** Seller name as the marketplace publishes it (used to spot a rename). */
  sellerName: string;
  /** The directly scraped store this seller is verified to be. */
  linkedStoreId: string;
  /** The two factors that were checked. */
  evidence: string;
}

export const VERIFIED_SELLER_LINKS: VerifiedSellerLink[] = [
  { marketplaceStoreId: "game_locker", sellerId: "c21f5489-8956-46ab-9c43-2cde301845fe", sellerName: "Good Games Adelaide", linkedStoreId: "good_games_adelaide", evidence: "name match; ggadelaide.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "34b128de-ad63-4917-9743-1239002ffed4", sellerName: "Good Games Cannington", linkedStoreId: "good_games_cannington", evidence: "name match; goodgamescannington.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "5e2d72b1-3253-46c9-9077-02a69bd4c0d6", sellerName: "Good Games Greensborough", linkedStoreId: "good_games_greensborough", evidence: "name match; gggreensborough.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "9df84179-43dd-4fd2-b174-ce8bee5e544f", sellerName: "Good Games Modbury", linkedStoreId: "good_games_modbury", evidence: "name match; ggmodbury.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "32b886fb-007a-4266-a752-9f781444735b", sellerName: "Good Games Morley", linkedStoreId: "good_games_morley", evidence: "name match; goodgamesmorley.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "fad4f0be-8fe4-46bc-9c33-40d704968fee", sellerName: "Good Games North", linkedStoreId: "good_games_north", evidence: "name match; goodgamesnorth.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "87a9f5b1-f94e-46a8-821a-c021d016c180", sellerName: "Turtle TCG", linkedStoreId: "turtle_tcg", evidence: "name match; turtletcg.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "c2cdbdeb-e3c6-4dcd-b533-fd88502e3379", sellerName: "Mint Collectables", linkedStoreId: "mint_collectables", evidence: "name match; mintcollectables.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "e1fd1566-fb60-415d-8fe9-a50d07bf291d", sellerName: "Horizon Trading Cards", linkedStoreId: "horizon_trading_cards", evidence: "name match; horizontradingcards.com" },
  { marketplaceStoreId: "game_locker", sellerId: "b0753340-d05e-457a-b433-c455874b3c60", sellerName: "KC Collectibles", linkedStoreId: "kc_collectibles", evidence: "name match; kccollectibles.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "71310668-8be5-4bb0-972e-62146c51ecf8", sellerName: "Turn Order Games", linkedStoreId: "turn_order_games", evidence: "name match; turnordergames.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "623d9aaf-2b78-4fe1-ae1f-ca7b61607568", sellerName: "Duellers Den", linkedStoreId: "duellers_den", evidence: "name match; duellersden.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "398fd85a-78c1-4670-9365-ff38dd004985", sellerName: "The CollectorSmith", linkedStoreId: "the_collectorsmith", evidence: "name match; thecollectorsmith.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "0a4d9fb3-0f8c-4a62-bc04-c0a6854c6a3b", sellerName: "Zen Collective", linkedStoreId: "zen_collective", evidence: "name match; zencollectiveshop.co" },
  { marketplaceStoreId: "game_locker", sellerId: "25be9293-1cda-4f1d-98be-ab35ad09e656", sellerName: "Chromatic Games", linkedStoreId: "chromatic_games", evidence: "name match; chromaticgamestcg.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "ab2baff3-8680-4ebe-b11e-0be686661dae", sellerName: "Cardboard Vault Pty Ltd", linkedStoreId: "cardboard_vault", evidence: "name match (Pty Ltd suffix ignored); cardboardvault.au" },
  { marketplaceStoreId: "game_locker", sellerId: "35583016-4460-47d5-90ea-545f697452cc", sellerName: "Omega Games Busselton", linkedStoreId: "omega_games", evidence: "name match; omegagames.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "f4b7846b-1573-4b79-8430-5ea7685807bf", sellerName: "The Adventurers Guild", linkedStoreId: "adventurers_guild", evidence: "name match; theadventurersguild.com.au" },
  { marketplaceStoreId: "game_locker", sellerId: "277d1bfc-57bc-49a9-a57b-c4a468a3418a", sellerName: "Wonderland Games Gold Coast", linkedStoreId: "wonderland_games", evidence: "name match (venue suffix); wonderlandgames.com.au" },
];

/**
 * Links for one marketplace, keyed by seller id. Built once per scrape so the
 * sort/lookup is not repeated per row.
 */
export function sellerLinksFor(marketplaceStoreId: string): Map<string, VerifiedSellerLink> {
  const out = new Map<string, VerifiedSellerLink>();
  for (const link of VERIFIED_SELLER_LINKS) {
    if (link.marketplaceStoreId === marketplaceStoreId) out.set(link.sellerId, link);
  }
  return out;
}
