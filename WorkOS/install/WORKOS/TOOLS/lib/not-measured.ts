/**
 * A check that found nothing because it had nothing to look at (its note starts with "skipped",
 * e.g. no settings.json in a payload tree) measured nothing. It must never read as a green pass:
 * IntegrityCheck shows it as NOT MEASURED and counts it in the verdict (Verification rule 9,
 * gate fidelity; ported from upstream public issue #2600).
 */
export function isNotMeasured(c: { blockingCount: number; infoCount: number; note?: string }): boolean {
  return c.blockingCount === 0 && c.infoCount === 0 && /^skipped\b/.test(c.note ?? "");
}
