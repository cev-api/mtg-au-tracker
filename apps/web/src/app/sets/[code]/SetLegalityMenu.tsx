"use client";

import { Dropdown } from "@/app/Dropdown";
import { LegalityFormatChooser, type LegalityChoiceGroup } from "@/app/LegalityFilter";

export function SetLegalityMenu({ groups, activeCount }: {
  groups: LegalityChoiceGroup[];
  activeCount: number;
}) {
  return (
    <Dropdown
      label={activeCount > 0 ? `Legality (${activeCount})` : "Legality"}
      ariaLabel="Filter set catalogue by format legality"
      align="right"
      active={activeCount > 0}
      buttonClassName="h-9"
    >
      <div className="w-64">
        <LegalityFormatChooser groups={groups} />
      </div>
    </Dropdown>
  );
}
