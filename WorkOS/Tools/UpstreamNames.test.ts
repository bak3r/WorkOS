/**
 * WorkOS ships under its own name: neither the upstream project's name nor its former
 * name appears anywhere in the skill or the install payload, in any spelling. Ports from
 * upstream land text that says where they came from; this check fails the release until
 * that text is reworded (Ales, 2026-11-24; widened 2026-12-12 to the spaced and former
 * names after one slipped through, and with no exceptions once the installer stopped
 * migrating upstream installs).
 *
 * Only this file is exempt, because it has to spell the names to look for them. People's
 * handles in attribution lines are kept as written (HANDLES).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SKILL_ROOT = join(import.meta.dir, "..");
const NAMES = [/life[\s_-]?os/i, /\bpai\b/i];
/** Contributor handles quoted in attribution comments: a person's name, not the product's. */
const HANDLES = ["@pai-scaffolde"];
const SELF = ["Tools/UpstreamNames.test.ts", "install/skills/WorkOS/Tools/UpstreamNames.test.ts"];

function* files(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (e.isFile() && statSync(p).size < 5_000_000) yield p;
  }
}

const hit = (s: string) => {
  const t = HANDLES.reduce((acc, h) => acc.split(h).join(""), s);
  return NAMES.some((re) => re.test(t));
};

describe("upstream name", () => {
  test("appears nowhere in the skill or the payload", () => {
    const hits: string[] = [];
    for (const p of files(SKILL_ROOT)) {
      const rel = relative(SKILL_ROOT, p);
      if (SELF.includes(rel)) continue;
      if (hit(rel)) hits.push(rel);
      readFileSync(p, "utf8").split("\n").forEach((l, i) => { if (hit(l)) hits.push(`${rel}:${i + 1}`); });
    }
    expect(hits).toEqual([]);
  });
});
