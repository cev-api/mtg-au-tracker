import { describe, expect, it } from "vitest";
import { parseMagentoSealedPage } from "./magento.js";
const tile = (stock: string) => `<li class="product-item"><a class="product-item-link" href="https://example.com/item">Example Box</a><div data-product-id="42"><span data-price-type="finalPrice" data-price-amount="123.45"></span><span data-price-type="oldPrice" data-price-amount="150"></span></div>${stock}</li>`;
describe("Magento sealed listing parsing", () => {
  it("reads actual sale price and explicit availability", () => {
    expect(parseMagentoSealedPage(tile('<form data-role="tocart-form"></form>')).offers[0]).toMatchObject({ sourceKey: "42", priceAud: "123.45", originalPriceAud: "150", inStock: true });
    expect(parseMagentoSealedPage(tile('<span class="sold-out-label">Out of Stock</span>')).offers[0].inStock).toBe(false);
    expect(parseMagentoSealedPage(tile("")).offers[0].inStock).toBeNull();
  });
  it("fails an incomplete tile instead of silently publishing a partial scrape", () => {
    expect(() => parseMagentoSealedPage('<li class="product-item">Broken</li>')).toThrow(/Incomplete/);
  });
});
