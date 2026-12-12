/**
 * IsaThorough gate fidelity (Verification rule 9): a thin ISA fails the gate, a thorough one passes,
 * and a work-repo ISA under MEMORY/WORK is held to the project bar, not the advisory task bar.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateText } from "./IsaThorough";
import { alignmentStatus } from "./IsaAlign";
import { scoreText } from "./lib/IsaThoroughness";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "isa-thorough-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const TODAY = "2026-12-12";
let n = 0;

function isaAt(text: string): string {
  const dir = join(ROOT, "MEMORY", "WORK", `w-${++n}`);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "ISA.md");
  writeFileSync(p, text);
  return p;
}

const THIN = (fm: string) => `---\nphase: climbing\nstarted: 2026-12-01\n${fm}---\n\n## Criteria\n- [ ] C1: it works properly and fast\n`;
const CANONICAL = readFileSync(join(import.meta.dir, "../../skills/ISA/Examples/canonical-isa.md"), "utf8");
const linked = (text: string) => text.replace(/^---\n/, "---\nrepo: /work/example-service\nbranch: feature/ABC-1-x\n");

describe("IsaThorough gate", () => {
  test("bad specimen: a thin ISA linked to a work repo is held to the project bar and fails", () => {
    const p = isaAt(THIN("repo: /work/example-service\n"));
    const t = scoreText(readFileSync(p, "utf8"), p);
    expect(t.scale).toBe("project");
    expect(t.score).toBeLessThan(t.bar);
    const g = gateText(readFileSync(p, "utf8"), p, TODAY);
    expect(g.pass).toBe(false);
    expect(g.reason).toContain("discuss");
  });

  test("good specimen: a thorough ISA linked to a work repo passes", () => {
    const text = linked(CANONICAL).replace(/^phase:.*$/m, "phase: climbing");
    const p = isaAt(text);
    const g = gateText(text, p, TODAY);
    expect({ pass: g.pass, score: g.score }).toMatchObject({ pass: true });
    expect(g.score).toBeGreaterThanOrEqual(7);
  });

  test("the principal's proceed (a discuss skipped row dated today) lets a thin ISA through", () => {
    const text = THIN("repo: /work/example-service\n") + `\n## Decisions\n- ${TODAY}: discuss skipped — principal: "just build it"\n`;
    const p = isaAt(text);
    expect(gateText(text, p, TODAY).pass).toBe(true);
  });

  test("an unlinked task ISA below the bar is advisory, never a stop", () => {
    const p = isaAt(THIN(""));
    const g = gateText(readFileSync(p, "utf8"), p, TODAY);
    expect(g.pass).toBe(true);
    expect(g.reason).toContain("advisory");
  });

  test("IsaAlign status asks for a deepen round on the thin work ISA", () => {
    const p = isaAt(THIN("repo: /work/example-service\n"));
    const s = alignmentStatus(readFileSync(p, "utf8"), p);
    expect(s.verdict).toBe("DISCUSS");
    expect(s.reasons.some((r) => /thoroughness/.test(r.text))).toBe(true);
  });
});
