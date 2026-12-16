import type { HighlanderPoints } from "@/lib/legality";

export type { HighlanderPoints };

export function highlanderLabel(vintage: string | undefined, points: HighlanderPoints | null, updatedAt: string | null): string {
  if (!updatedAt || !vintage) return "Unavailable";
  if (vintage === "banned") return "Banned";
  if (vintage === "not_legal") return "Not legal";
  if (vintage !== "legal" && vintage !== "restricted") return "Unavailable";
  if (points?.companionOnly) return `0 pts (${points.points} as companion)`;
  return `${points?.points ?? 0} pts`;
}
