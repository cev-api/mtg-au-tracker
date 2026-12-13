import { describe, expect, it } from "vitest";
import { sealedOnlineAvailability } from "./availability.js";

describe("sealed online availability", () => {
  it("does not advertise Vault pickup-only preorders as shippable stock", () => {
    const notice = "This product is only available preorder as IN-STORE PICKUP ONLY. Shipping will become available once the product has released.";
    expect(sealedOnlineAvailability("vault_games", true, notice)).toBeNull();
    expect(sealedOnlineAvailability("vault_games", false, notice)).toBe(false);
    expect(sealedOnlineAvailability("another_store", true, notice)).toBe(true);
    expect(sealedOnlineAvailability("vault_games", true, "Pickup available, or ship nationwide.")).toBe(true);
  });
});
