/** MTGJSON SetList conversion. Keep the complete source record for provenance. */
export interface SealedCatalogueProduct {
  id: string;
  game: "mtg";
  source: "mtgjson" | "supplementary";
  name: string;
  setCode: string | null;
  setName: string | null;
  category: string | null;
  subtype: string | null;
  releaseDate: string | null;
  cardCount: number | null;
  productSize: number | null;
  boosterCount: number | null;
  identifiers: Record<string, unknown>;
  contents: unknown | null;
  sourceData: Record<string, unknown>;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Reject malformed or duplicate identities rather than silently replacing data. */
export function parseSetList(input: unknown): SealedCatalogueProduct[] {
  if (!object(input) || !Array.isArray(input.data)) throw new Error("Invalid MTGJSON SetList data");
  const result: SealedCatalogueProduct[] = [];
  const seen = new Set<string>();
  for (const set of input.data) {
    if (!object(set) || typeof set.code !== "string" || typeof set.name !== "string") {
      throw new Error("Invalid MTGJSON set");
    }
    if (set.sealedProduct === undefined) continue;
    if (!Array.isArray(set.sealedProduct)) throw new Error(`Invalid sealedProduct for ${set.code}`);
    for (const product of set.sealedProduct) {
      if (!object(product) || typeof product.uuid !== "string" || !product.uuid || typeof product.name !== "string" || !product.name) {
        throw new Error(`Invalid sealed product in ${set.code}`);
      }
      if (seen.has(product.uuid)) throw new Error(`Duplicate sealed product UUID: ${product.uuid}`);
      seen.add(product.uuid);
      result.push({
        id: product.uuid, game: "mtg", source: "mtgjson", name: product.name,
        setCode: set.code.toLowerCase(), setName: set.name,
        category: optionalString(product.category), subtype: optionalString(product.subtype),
        releaseDate: optionalString(product.releaseDate), cardCount: optionalNumber(product.cardCount),
        productSize: optionalNumber(product.productSize), boosterCount: null,
        identifiers: object(product.identifiers) ? product.identifiers : {},
        contents: product.contents ?? null, sourceData: product,
      });
    }
  }
  if (!result.length) throw new Error("MTGJSON SetList contains no sealed products");
  // Resolve only fully described, fixed sealed contents. Variable contents and
  // unresolved references remain unknown rather than implying zero packs.
  const byId = new Map(result.map((p) => [p.id, p]));
  function countBoosters(product: SealedCatalogueProduct, ancestors: Set<string>): number | null {
    if (product.category === "booster_pack") return 1;
    if (ancestors.has(product.id) || !object(product.contents) || product.contents.variable || product.contents.pack) return null;
    const sealed = product.contents.sealed;
    if (!Array.isArray(sealed) || sealed.length === 0) return null;
    const path = new Set(ancestors).add(product.id);
    let total = 0;
    for (const child of sealed) {
      if (!object(child) || typeof child.uuid !== "string" || typeof child.count !== "number" || !Number.isInteger(child.count) || child.count <= 0) return null;
      const referenced = byId.get(child.uuid);
      if (!referenced) return null;
      const count = countBoosters(referenced, path);
      if (count === null) return null;
      total += child.count * count;
    }
    return total || null;
  }
  for (const product of result) product.boosterCount = countBoosters(product, new Set());
  return result;
}
