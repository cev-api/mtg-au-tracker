"use client";

import { useEffect, useState } from "react";
import { highlanderLabel, type HighlanderPoints } from "./legality";

const key = "mtgmarket:preferences:format-legality-expanded";
const formats = [
  ["standard", "Standard"], ["pioneer", "Pioneer"], ["modern", "Modern"], ["legacy", "Legacy"],
  ["vintage", "Vintage"], ["commander", "Commander"], ["oathbreaker", "Oathbreaker"], ["pauper", "Pauper"],
  ["alchemy", "Alchemy"], ["historic", "Historic"], ["brawl", "Brawl"], ["standardbrawl", "Standard Brawl"],
  ["timeless", "Timeless"], ["penny", "Penny Dreadful"],
] as const;
const additionalNames: Record<string, string> = {
  competitivebrawl: "Competitive Brawl", duel: "Duel Commander", explorer: "Explorer",
  future: "Future Standard", gladiator: "Gladiator", oldschool: "Old School",
  paupercommander: "Pauper Commander", premodern: "Premodern", predh: "PreDH", tlr: "The Lord of the Rings",
};

const statuses: Record<string, { label: string; className: string }> = {
  legal: { label: "Legal", className: "legality-legal" },
  banned: { label: "Banned", className: "legality-banned" },
  restricted: { label: "Restricted", className: "legality-restricted" },
  not_legal: { label: "Not legal", className: "text-cream-dim bg-muted" },
};

export function FormatLegality({ legalities, highlanderPoints, highlanderUpdatedAt }: {
  legalities: Record<string, string> | null | undefined;
  highlanderPoints: HighlanderPoints | null;
  highlanderUpdatedAt: string | null;
}) {
  const [expanded, setExpanded] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    try {
      const saved = localStorage.getItem(key);
      if (saved === "false") setExpanded(false);
      else if (saved === "true") setExpanded(true);
    } catch { /* Storage can be unavailable; retain the current-session preference. */ }
  }, []);

  function toggle() {
    const next = !expanded;
    setExpanded(next);
    try { localStorage.setItem(key, String(next)); } catch { /* Ignore storage failures. */ }
  }

  const points = highlanderLabel(legalities?.vintage, highlanderPoints, highlanderUpdatedAt);
  const additional = Object.entries(legalities ?? {}).filter(([id]) => !formats.some(([key]) => id === key));
  return <section className="mt-3 max-w-md @container" aria-label="Format legality">
    <button type="button" onClick={toggle} aria-expanded={expanded} aria-controls="format-legality-content" className="text-sm font-medium text-cream-dim hover:text-cream">
      Format legality <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
    </button>
    {expanded && <div id="format-legality-content" className="mt-2 space-y-2">
      <div className="grid grid-cols-2 @xs:grid-cols-3 @sm:grid-cols-4 gap-1">
        {formats.map(([id, name]) => {
          const status = statuses[legalities?.[id] ?? ""] ?? { label: "Legality unavailable", className: "text-cream-dim border border-subtle" };
          return <button type="button" key={id} onClick={() => setSelected(`${name}: ${status.label}`)} title={`${name}: ${status.label}`} aria-label={`${name}: ${status.label}`} className={`rounded px-1 py-1 text-center text-xs font-medium ${status.className}`}>{name}</button>;
        })}
      </div>
      <div className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-cream-dim">{Object.entries(statuses).map(([id, status]) => <span key={id} className="inline-flex items-center gap-1"><span className={`legality-dot legality-dot-${id}`} />{status.label}</span>)}{formats.some(([id]) => !statuses[legalities?.[id] ?? ""]) && <span className="inline-flex items-center gap-1"><span className="legality-dot legality-dot-unknown" />Unavailable</span>}</div>
      {selected && <p role="status" className="text-xs text-cream-dim">{selected}</p>}
      {additional.length > 0 && <details className="text-xs text-cream-dim"><summary>More formats</summary><ul className="mt-1 space-y-1">{additional.map(([id, value]) => <li key={id}>{additionalNames[id] ?? id}: <span className={`rounded px-1 ${statuses[value]?.className ?? "text-cream-dim"}`}>{statuses[value]?.label ?? "Legality unavailable"}</span></li>)}</ul></details>}
      <p className="border-t border-subtle pt-2 text-xs text-cream-dim flex justify-between gap-2" title="60-card singleton, up to 15-card sideboard, seven points; decks with no Reserved List cards get one extra point."><a href="https://7ph.com.au/#points" className="hover:underline">Australian Highlander (7PH) ↗</a><span>{points}</span></p>
    </div>}
  </section>;
}
