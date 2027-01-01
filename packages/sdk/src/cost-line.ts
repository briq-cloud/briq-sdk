/** Euro cents as the API writes them: two decimals, more for an amount under a euro that needs them. */
function euros(cents: number): string {
  const units = cents / 100;
  const abs = Math.abs(units);
  const decimals =
    abs === 0 || abs >= 1 ? 2 : Math.min(6, Math.max(2, 1 - Math.floor(Math.log10(abs))));
  const text = abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: decimals,
  });
  return `${units < 0 ? '-' : ''}€${text}`;
}

/** The `costLine` of a list read in several answers, which the API writes for one answer only. */
export function costLine(briqs: { costCentsSoFar: number; sleepsAt?: string | null }[]): string {
  const cents = briqs.reduce((sum, b) => sum + b.costCentsSoFar, 0);
  const sleeps = briqs.flatMap((b) => b.sleepsAt ?? []).sort()[0];
  const at = sleeps ? new Date(sleeps).toISOString().slice(11, 16) : null;
  return `cost so far ${euros(cents)}${at ? ` · sleeps at ${at} UTC unless used` : ''}`;
}
