import type { SealedCatalogueProduct } from "./catalogue.js";

/** Only manually reviewed entries with stable local IDs and evidence are accepted. */
export function parseSupplementary(input: unknown): SealedCatalogueProduct[] {
  if (!Array.isArray(input)) throw new Error("Supplementary catalogue must be an array");
  const ids = new Set<string>();
  return input.map((raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid supplementary product");
    const p = raw as Record<string, unknown>;
    if (p.reviewed !== true || typeof p.id !== "string" || !/^supplementary:[a-z0-9][a-z0-9-]*$/.test(p.id) || typeof p.name !== "string" || !p.name.trim() || typeof p.evidence !== "string" || !p.evidence.trim()) throw new Error("Supplementary products require a stable ID, name and review evidence");
    if (ids.has(p.id)) throw new Error(`Duplicate supplementary ID: ${p.id}`);
    ids.add(p.id);
    const string = (v: unknown) => typeof v === "string" && v.trim() ? v : null;
    const number = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
    return { id: p.id, game: "mtg", source: "supplementary", name: p.name,
      setCode: string(p.setCode)?.toLowerCase() ?? null, setName: string(p.setName),
      category: string(p.category), subtype: string(p.subtype), releaseDate: string(p.releaseDate),
      cardCount: number(p.cardCount), productSize: number(p.productSize), boosterCount: number(p.boosterCount),
      identifiers: p.identifiers && typeof p.identifiers === "object" && !Array.isArray(p.identifiers) ? p.identifiers as Record<string, unknown> : {},
      contents: p.contents ?? null, sourceData: p };
  });
}
