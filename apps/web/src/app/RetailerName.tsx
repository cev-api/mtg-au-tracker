/** Render the verified state in a compact badge while keeping the name readable. */
export function RetailerName({ label }: { label: string }) {
  const match = /^(.*?) \[(ACT|NSW|NT|QLD|SA|TAS|VIC|WA)\](.*)$/.exec(label);
  if (!match) return <>{label}</>;
  return <>{match[1]} <span className="inline-flex align-middle items-center rounded-full border border-accent/25 bg-accent/10 px-1.5 py-px text-[10px] font-semibold leading-tight tracking-wide text-accent-light" aria-label={`Location: ${match[2]}`}>{match[2]}</span>{match[3]}</>;
}
