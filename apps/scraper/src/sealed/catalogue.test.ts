import { describe, expect, it } from "vitest";
import { parseSetList } from "./catalogue.js";

const product = { uuid: "one", name: "Example Box", category: "booster_box", subtype: "play", identifiers: { tcgplayerProductId: "42" }, contents: { sealed: [{ count: 36, uuid: "pack" }] } };
const fixture = { data: [{ code: "ABC", name: "Example", sealedProduct: [product] }] };

describe("MTGJSON sealed catalogue", () => {
  it("preserves source data and does not invent product metadata", () => {
    expect(parseSetList(fixture)).toEqual([{ id: "one", game: "mtg", source: "mtgjson", name: "Example Box", setCode: "abc", setName: "Example", category: "booster_box", subtype: "play", releaseDate: null, cardCount: null, productSize: null, boosterCount: null, identifiers: product.identifiers, contents: product.contents, sourceData: product }]);
  });
  it("counts packs only through complete fixed references", () => {
    const pack = { uuid: "pack", name: "Pack", category: "booster_pack" };
    const box = { uuid: "box", name: "Box", category: "booster_box", contents: { sealed: [{ uuid: "pack", count: 36 }] } };
    const result = parseSetList({ data: [{ code: "ABC", name: "Example", sealedProduct: [pack, box] }] });
    expect(result.map((p) => p.boosterCount)).toEqual([1, 36]);
  });
  it("is deterministic on refresh", () => expect(parseSetList(fixture)).toEqual(parseSetList(fixture)));
  it("rejects duplicate identities and incomplete feeds", () => {
    expect(() => parseSetList({ data: [{ code: "A", name: "A", sealedProduct: [product, product] }] })).toThrow(/Duplicate/);
    expect(() => parseSetList({ data: [] })).toThrow(/no sealed products/);
    expect(() => parseSetList({})).toThrow(/Invalid/);
  });
});
