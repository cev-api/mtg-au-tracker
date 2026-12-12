import locations from "./retailer-locations.json";

const byId = new Map(locations.map((store) => [store.id, store]));
// Only identities already verified in the marketplace seller registry.
export const marketplaceSellers: Record<string, string> = {
  "c21f5489-8956-46ab-9c43-2cde301845fe": "good_games_adelaide",
  "34b128de-ad63-4917-9743-1239002ffed4": "good_games_cannington",
  "5e2d72b1-3253-46c9-9077-02a69bd4c0d6": "good_games_greensborough",
  "9df84179-43dd-4fd2-b174-ce8bee5e544f": "good_games_modbury",
  "32b886fb-007a-4266-a752-9f781444735b": "good_games_morley",
  "fad4f0be-8fe4-46bc-9c33-40d704968fee": "good_games_north",
  "87a9f5b1-f94e-46a8-821a-c021d016c180": "turtle_tcg",
  "c2cdbdeb-e3c6-4dcd-b533-fd88502e3379": "mint_collectables",
  "e1fd1566-fb60-415d-8fe9-a50d07bf291d": "horizon_trading_cards",
  "b0753340-d05e-457a-b433-c455874b3c60": "kc_collectibles",
  "71310668-8be5-4bb0-972e-62146c51ecf8": "turn_order_games",
  "623d9aaf-2b78-4fe1-ae1f-ca7b61607568": "duellers_den",
  "398fd85a-78c1-4670-9365-ff38dd004985": "the_collectorsmith",
  "0a4d9fb3-0f8c-4a62-bc04-c0a6854c6a3b": "zen_collective",
  "25be9293-1cda-4f1d-98be-ab35ad09e656": "chromatic_games",
  "ab2baff3-8680-4ebe-b11e-0be686661dae": "cardboard_vault",
  "35583016-4460-47d5-90ea-545f697452cc": "omega_games",
  "f4b7846b-1573-4b79-8430-5ea7685807bf": "adventurers_guild",
  "277d1bfc-57bc-49a9-a57b-c4a468a3418a": "wonderland_games",
};

/** Display the verified location without changing retailer IDs or stored names. */
export function retailerLabel(name: string, storeId?: string | null, sellerId?: string | null): string {
  if (storeId === "ebay_au") return name;
  const via = name.indexOf(" (via ");
  const seller = via < 0 ? name : name.slice(0, via);
  const marketplace = storeId === "game_locker" || storeId === "ebay_au" || via >= 0;
  const id = marketplace ? (storeId === "game_locker" && sellerId ? marketplaceSellers[sellerId] : undefined) : storeId;
  const state = id ? byId.get(id)?.state : undefined;
  return state ? `${seller} [${state}]${via < 0 ? "" : name.slice(via)}` : name;
}
