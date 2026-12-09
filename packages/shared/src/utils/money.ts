/** Exact cents for already-parsed AUD amounts. Reject extra precision instead of rounding silently. */
export function audCents(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) throw new Error(`Invalid AUD amount: ${value}`);
  return (
    BigInt(match[1]) * BigInt(100) + BigInt((match[2] ?? "").padEnd(2, "0"))
  );
}

export function centsToAud(cents: bigint): string {
  const negative = cents < BigInt(0);
  const value = negative ? -cents : cents;
  return `${negative ? "-" : ""}${value / BigInt(100)}.${(value % BigInt(100)).toString().padStart(2, "0")}`;
}
