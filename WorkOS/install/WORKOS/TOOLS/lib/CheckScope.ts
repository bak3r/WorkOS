/**
 * CheckScope — the one list of trees under the config root that no /ic checker reads as this install's own system.
 * IntegrityCheck, ReferenceCheck, SkillHygieneGate and ProseInCode import it, so a tree added here leaves every scan
 * at once instead of one checker at a time. Ported from upstream 10.0.311.1 (public issues #2683, #3220, #3298).
 *
 * Each entry is a copy or a payload someone else owns:
 *   skills/WorkOS/install     the installer payload: the release's copy of the tree for the next install
 *   skills/synced             claude.ai skill sync, vendor-owned and rewritten every sync
 *   skills/.trash             where the harness moves a retired synced skill
 *   .workos-backup            the installer's pre-update copies and retired files
 */
import { sep } from "node:path";

/** Root-relative directories, forward slashes, no trailing slash. */
export const OUT_OF_SCOPE_DIRS: readonly string[] = [
  "skills/WorkOS/install",
  "skills/synced",
  "skills/.trash",
  ".workos-backup",
];

/** A root-relative path in forward-slash form, or null for one outside the root. */
function normalize(rel: string): string | null {
  const p = rel.split(sep).join("/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (p === "" || p === "." || p === ".." || p.startsWith("../") || p.startsWith("/")) return null;
  return p;
}

/** Whether a root-relative path (file or directory) is inside a tree no checker scans. */
export function isOutOfScope(rel: string): boolean {
  const p = normalize(rel);
  if (p === null) return false;
  return OUT_OF_SCOPE_DIRS.some((d) => p === d || p.startsWith(d + "/"));
}

/** ripgrep exclusion globs for a search run from `base` (a root-relative directory such as "skills"), anchored to it. */
export function outOfScopeRgGlobs(base: string): string[] {
  const b = normalize(base);
  if (b === null) return [];
  return OUT_OF_SCOPE_DIRS.filter((d) => d.startsWith(b + "/")).map((d) => `!/${d.slice(b.length + 1)}/**`);
}

/** `find` arguments that prune every out-of-scope tree under `root`, to splice into a `( … ) -prune` group. */
export function outOfScopeFindArgs(root: string): string[] {
  return OUT_OF_SCOPE_DIRS.flatMap((d) => ["-o", "-path", `${root.replace(/\/+$/, "")}/${d}`]);
}
