/**
 * preferences-rename — carry a 2.0.x `CONFIG/OPERATIONAL_RULES.md` into `CONFIG/PREFERENCES.md`.
 *
 * WorkOS 2.1.0 renamed the principal's rules file (upstream did the same in 9.2.58.0). The
 * scaffold only copies missing template files, so without this an update would lay a blank
 * PREFERENCES.md beside the old file and the next session would load no rules, silently
 * (upstream public issue #2439). Runs before the scaffold's copyMissing.
 *
 *   - no old file → nothing to do;
 *   - PREFERENCES.md absent, or still byte-identical to the shipped template → the old file's
 *     text becomes PREFERENCES.md and the old file moves into the run's backup;
 *   - both hold the principal's own rules → neither is touched; the report says merge by hand.
 * Every write and move goes through the ledger, so Rollback restores the old layout.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ledger } from "./ledger";

export const LEGACY_PREFERENCES = "CONFIG/OPERATIONAL_RULES.md";
export const PREFERENCES = "CONFIG/PREFERENCES.md";

export type CarryResult =
  | { action: "none"; note: string }
  | { action: "carried" | "would-carry"; from: string; to: string; note: string }
  | { action: "kept-both"; note: string };

export function carryPreferences(dataUser: string, templateUser: string, ledger: Ledger | null, apply: boolean): CarryResult {
  const oldPath = join(dataUser, LEGACY_PREFERENCES);
  const newPath = join(dataUser, PREFERENCES);
  if (!existsSync(oldPath)) return { action: "none", note: `no ${LEGACY_PREFERENCES} to carry` };
  const templatePath = join(templateUser, PREFERENCES);
  const template = existsSync(templatePath) ? readFileSync(templatePath, "utf8") : null;
  if (existsSync(newPath) && readFileSync(newPath, "utf8") !== template) {
    return { action: "kept-both", note: `kept ${LEGACY_PREFERENCES} and ${PREFERENCES}: each holds your own rules; merge them by hand, then delete ${LEGACY_PREFERENCES}` };
  }
  if (!apply) return { action: "would-carry", from: oldPath, to: newPath, note: `would carry ${LEGACY_PREFERENCES} into ${PREFERENCES}` };
  if (!ledger) throw new Error("carryPreferences: --apply needs a ledger");
  ledger.beforeWrite(newPath, "modify", `carried ${LEGACY_PREFERENCES} into ${PREFERENCES} (2.1.0 rename)`);
  writeFileSync(newPath, readFileSync(oldPath));
  ledger.moveToBackup(oldPath, `${LEGACY_PREFERENCES} renamed to ${PREFERENCES} in 2.1.0`);
  return { action: "carried", from: oldPath, to: newPath, note: `carried ${LEGACY_PREFERENCES} into ${PREFERENCES}; the old file is in the backup` };
}
