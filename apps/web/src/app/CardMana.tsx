import { ManaText } from "@/app/ManaText";
export function CardMana({ manaCost }: { manaCost?: string | null }) {
  if (!manaCost) return null;
  return (
    <span className="inline-block whitespace-nowrap text-xs" aria-label={`Mana cost ${manaCost}`}><ManaText text={manaCost} /></span>
  );
}
