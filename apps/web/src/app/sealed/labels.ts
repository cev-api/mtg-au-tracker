/** Human-readable MTGJSON sealed labels ("box_set" → "Box Set", "secret_lair" → "Secret Lair"). */
const SPECIAL: Record<string, string> = {
  mtgo_redemption: "MTGO Redemption",
};

export function sealedLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  if (SPECIAL[value]) return SPECIAL[value];
  return value
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** The subtype adds nothing when it repeats the category, the set name, or is "default". */
export function sealedSubtypeLabel(
  subtype: string | null | undefined,
  category: string | null | undefined,
  setName: string | null | undefined,
): string | null {
  const label = sealedLabel(subtype);
  if (!label) return null;
  const lower = label.toLowerCase();
  if (lower === "default" || lower === "other") return null;
  if (lower === (sealedLabel(category) ?? "").toLowerCase()) return null;
  if ((setName ?? "").toLowerCase().includes(lower)) return null;
  return label;
}
