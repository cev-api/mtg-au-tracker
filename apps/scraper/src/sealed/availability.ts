/** The exact notice observed in Vault's product descriptions. */
export function vaultPickupOnly(storeId: string, description?: string | null): boolean {
  return storeId === "vault_games" && /\bonly available\s+(?:for\s+)?pre[ -]?order\s+as\s+in[ -]?store\s+pick[ -]?up\s+only\b/i.test(description ?? "");
}

/** Shopify availability alone does not establish that Vault will ship a preorder. */
export function sealedOnlineAvailability(storeId: string, available: boolean, description?: string | null): boolean | null {
  if (!available) return false;
  if (vaultPickupOnly(storeId, description)) return null;
  return true;
}
