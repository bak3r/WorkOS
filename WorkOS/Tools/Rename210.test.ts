/**
 * 2.1.0 renames: WORKOS_SYSTEM_PROMPT.md → CONSTITUTION.md, OPERATIONAL_RULES.md → PREFERENCES.md.
 * An updated 2.0.x install keeps its rules and its switched-on constitution import.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setSystemPromptImport } from "./InstallEngine";
import { blockState, buildBlock } from "./lib/claude-md";
import { Ledger, readManifest } from "./lib/ledger";
import { carryPreferences } from "./lib/preferences-rename";
import { executeRollback, planRollback } from "./Rollback";

const tmp: string[] = [];
const mk = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "r210-"))); tmp.push(d); return d; };
afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const put = (p: string, t: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t); };

describe("carryPreferences", () => {
  const TEMPLATE = "# Preferences\n_(stub)_\n";
  const setup = () => {
    const root = mk(); const data = join(mk(), "USER"); const tpl = join(mk(), "USER");
    put(join(tpl, "CONFIG/PREFERENCES.md"), TEMPLATE);
    return { root, data, tpl };
  };

  test("an old rules file becomes PREFERENCES.md, and Rollback restores it", () => {
    const { root, data, tpl } = setup();
    put(join(data, "CONFIG/OPERATIONAL_RULES.md"), "my rules\n");
    expect(carryPreferences(data, tpl, null, false).action).toBe("would-carry");
    expect(existsSync(join(data, "CONFIG/PREFERENCES.md"))).toBe(false); // dry run writes nothing
    const ledger = new Ledger(root, "ScaffoldUser");
    expect(carryPreferences(data, tpl, ledger, true).action).toBe("carried");
    expect(readFileSync(join(data, "CONFIG/PREFERENCES.md"), "utf8")).toBe("my rules\n");
    expect(existsSync(join(data, "CONFIG/OPERATIONAL_RULES.md"))).toBe(false);
    const run = readManifest(root).at(-1)!.run;
    expect(executeRollback(root, run, planRollback(readManifest(root), run).steps).failures).toEqual([]);
    expect(readFileSync(join(data, "CONFIG/OPERATIONAL_RULES.md"), "utf8")).toBe("my rules\n");
    expect(existsSync(join(data, "CONFIG/PREFERENCES.md"))).toBe(false);
  });

  test("the default rollback (user data kept) still puts the old rules file back", () => {
    const { root, data, tpl } = setup();
    put(join(data, "CONFIG/OPERATIONAL_RULES.md"), "my rules\n");
    carryPreferences(data, tpl, new Ledger(root, "ScaffoldUser"), true);
    const run = readManifest(root).at(-1)!.run;
    const plan = planRollback(readManifest(root), run, { keepUserData: true });
    expect(executeRollback(root, run, plan.steps).failures).toEqual([]);
    expect(readFileSync(join(data, "CONFIG/OPERATIONAL_RULES.md"), "utf8")).toBe("my rules\n");
    expect(readFileSync(join(data, "CONFIG/PREFERENCES.md"), "utf8")).toBe("my rules\n"); // user data kept
    expect(plan.skipped.length).toBeGreaterThan(0);
  });

  test("the default rollback never overwrites a file that sits at the old path now", () => {
    const { root, data, tpl } = setup();
    put(join(data, "CONFIG/OPERATIONAL_RULES.md"), "my rules\n");
    carryPreferences(data, tpl, new Ledger(root, "ScaffoldUser"), true);
    put(join(data, "CONFIG/OPERATIONAL_RULES.md"), "written since\n");
    const run = readManifest(root).at(-1)!.run;
    const { failures } = executeRollback(root, run, planRollback(readManifest(root), run, { keepUserData: true }).steps);
    expect(failures.length).toBe(1);
    expect(readFileSync(join(data, "CONFIG/OPERATIONAL_RULES.md"), "utf8")).toBe("written since\n");
  });

  test("a blank scaffolded PREFERENCES.md is replaced by the old rules", () => {
    const { root, data, tpl } = setup();
    put(join(data, "CONFIG/OPERATIONAL_RULES.md"), "my rules\n");
    put(join(data, "CONFIG/PREFERENCES.md"), TEMPLATE);
    expect(carryPreferences(data, tpl, new Ledger(root, "ScaffoldUser"), true).action).toBe("carried");
    expect(readFileSync(join(data, "CONFIG/PREFERENCES.md"), "utf8")).toBe("my rules\n");
  });

  test("two files of the principal's own are both kept", () => {
    const { root, data, tpl } = setup();
    put(join(data, "CONFIG/OPERATIONAL_RULES.md"), "old rules\n");
    put(join(data, "CONFIG/PREFERENCES.md"), "new rules\n");
    expect(carryPreferences(data, tpl, new Ledger(root, "ScaffoldUser"), true).action).toBe("kept-both");
    expect(readFileSync(join(data, "CONFIG/OPERATIONAL_RULES.md"), "utf8")).toBe("old rules\n");
    expect(readFileSync(join(data, "CONFIG/PREFERENCES.md"), "utf8")).toBe("new rules\n");
  });

  test("no old file, nothing to do", () => {
    const { data, tpl } = setup();
    expect(carryPreferences(data, tpl, null, true).action).toBe("none");
  });
});

describe("old import names", () => {
  test("setSystemPromptImport renames an active 2.0.x import instead of adding a second", () => {
    const f = join(mk(), "CLAUDE.md");
    put(f, "# WorkOS\n@WORKOS/DOCUMENTATION/ARCHITECTURE_SUMMARY.md\n@WORKOS/WORKOS_SYSTEM_PROMPT.md\n");
    expect(setSystemPromptImport(f, true, true).active).toBe(true);
    const lines = readFileSync(f, "utf8").split("\n");
    expect(lines.filter((l) => l.includes("CONSTITUTION.md"))).toEqual(["@WORKOS/CONSTITUTION.md"]);
    expect(lines.some((l) => l.includes("WORKOS_SYSTEM_PROMPT"))).toBe(false);
  });

  test("setSystemPromptImport reuses a dormant 2.0.x placeholder", () => {
    const f = join(mk(), "CLAUDE.md");
    put(f, "# WorkOS\n# @WORKOS/WORKOS_SYSTEM_PROMPT.md\n");
    expect(setSystemPromptImport(f, true, true).action).toBe("activated");
    expect(readFileSync(f, "utf8")).toBe("# WorkOS\n@WORKOS/CONSTITUTION.md\n");
  });

  test("a block in someone else's CLAUDE.md keeps its imports under the new names", () => {
    const state = blockState("@WORKOS/WORKOS_SYSTEM_PROMPT.md\n@WORKOS/USER/CONFIG/OPERATIONAL_RULES.md\n");
    expect(state.systemPrompt).toBe(true);
    const tpl = "# @WORKOS/CONSTITUTION.md\n# @WORKOS/USER/CONFIG/PREFERENCES.md\n";
    const { block } = buildBlock(tpl, state, () => false);
    expect(block).toContain("\n@WORKOS/CONSTITUTION.md\n");
    expect(block).toContain("\n@WORKOS/USER/CONFIG/PREFERENCES.md\n");
  });
});
