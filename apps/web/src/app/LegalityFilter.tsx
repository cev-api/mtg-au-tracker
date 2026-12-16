"use client";

import { useState } from "react";

export type LegalityChoice = {
  value: string;
  label: string;
  count?: number;
  selected: boolean;
  /** Server-rendered catalogues navigate by link; client search toggles via onToggle. */
  href?: string;
};

export type LegalityChoiceGroup = {
  id: string;
  label: string;
  choices: LegalityChoice[];
};

function selectedCount(group: LegalityChoiceGroup): number {
  return group.choices.filter((choice) => choice.selected).length;
}

function ChoiceRow({ choice, onToggle }: { choice: LegalityChoice; onToggle?: (value: string) => void }) {
  const content = (
    <>
      <span
        aria-hidden="true"
        className={`grid h-3 w-3 shrink-0 place-items-center rounded border ${
          choice.selected ? "border-accent bg-accent text-[9px] leading-none text-surface" : "border-subtle"
        }`}
      >
        {choice.selected ? "✓" : ""}
      </span>
      <span className="min-w-0 flex-1 truncate">{choice.label}</span>
      {choice.count !== undefined && (
        <span className="shrink-0 text-xs tabular-nums text-cream-dim/50">{choice.count.toLocaleString()}</span>
      )}
    </>
  );
  const className = `flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors hover:bg-muted ${
    choice.selected ? "text-cream" : "text-cream-dim"
  }`;

  return choice.href ? (
    <a href={choice.href} aria-current={choice.selected ? "true" : undefined} className={className}>
      {content}
    </a>
  ) : (
    <button
      type="button"
      aria-pressed={choice.selected}
      onClick={() => onToggle?.(choice.value)}
      className={className}
    >
      {content}
    </button>
  );
}

/**
 * Two-level legality selector: formats first, then the statuses/points for the
 * chosen format. Keeps ~25 formats navigable without a wall of options.
 */
export function LegalityFormatChooser({ groups, onToggle }: {
  groups: LegalityChoiceGroup[];
  onToggle?: (value: string) => void;
}) {
  const [openFormat, setOpenFormat] = useState<string | null>(null);
  const current = groups.find((group) => group.id === openFormat) ?? null;

  if (current) {
    return (
      <div className="min-w-0">
        <button
          type="button"
          onClick={() => setOpenFormat(null)}
          className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs text-cream-dim transition-colors hover:text-cream"
        >
          <span aria-hidden="true">←</span> All formats
        </button>
        <div className="border-t border-subtle px-3 py-2 text-xs font-medium text-cream">{current.label}</div>
        <div className="max-h-64 overflow-y-auto pb-1">
          {current.choices.map((choice) => (
            <ChoiceRow key={choice.value} choice={choice} onToggle={onToggle} />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="max-h-72 overflow-y-auto">
      {groups.map((group) => {
        const active = selectedCount(group);
        return (
          <button
            key={group.id}
            type="button"
            onClick={() => setOpenFormat(group.id)}
            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm text-cream-dim transition-colors hover:bg-muted hover:text-cream"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{group.label}</span>
              {active > 0 && (
                <span className="shrink-0 rounded-full bg-accent/15 px-1.5 py-px text-[10px] font-semibold text-accent-light">
                  {active}
                </span>
              )}
            </span>
            <span aria-hidden="true" className="shrink-0 text-cream-dim/50">›</span>
          </button>
        );
      })}
    </div>
  );
}
