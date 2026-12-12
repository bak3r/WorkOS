/**
 * GHSA-9mrq-6fc8-fmc7 (upstream): on a relocated config root the shipped `~/.claude`
 * rules guarded the wrong directory. InstallSettings now adds a twin on the real root.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rebaseRootRef, twinSettingsRoot, unsafeConfigRootReason } from "./lib/root-twin";

const tmp: string[] = [];
const mk = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "rt-"))); tmp.push(d); return d; };
afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

describe("root-twin", () => {
  test("rewrites whole-token ~/.claude only", () => {
    expect(rebaseRootRef("Read(~/.claude/.env)", "/h", "/ws/.claude", true)).toBe("Read(//ws/.claude/.env)");
    expect(rebaseRootRef("Bash(cat ~/.claude/.env)", "/h", "/ws/.claude")).toBe("Bash(cat /ws/.claude/.env)");
    expect(rebaseRootRef("Bash(rm -rf ~/.claude)", "/h", "/h/alt/.claude")).toBe("Bash(rm -rf ~/alt/.claude)");
    expect(rebaseRootRef("Read(~/.claude.json)", "/h", "/ws/.claude", true)).toBe("Read(~/.claude.json)");
  });

  test("refuses roots that would widen the rules", () => {
    expect(unsafeConfigRootReason("/h", "/h")).toContain("home directory");
    expect(unsafeConfigRootReason("/h/x", "/h")).toContain("ancestor");
    expect(unsafeConfigRootReason("/h", "/")).not.toBeNull();
    expect(unsafeConfigRootReason("/h", "rel/.claude")).toContain("absolute");
    expect(unsafeConfigRootReason("/h", "/ws/.claude")).toBeNull();
  });

  test("twins keep the original, sit beside it, and are idempotent", () => {
    const s = { permissions: { deny: ["Bash(cat ~/.claude/.env)", "Bash(sudo:*)"] } };
    expect(twinSettingsRoot(s, "/h", "/ws/.claude")).toBe(1);
    expect(s.permissions.deny).toEqual(["Bash(cat ~/.claude/.env)", "Bash(cat /ws/.claude/.env)", "Bash(sudo:*)"]);
    expect(twinSettingsRoot(s, "/h", "/ws/.claude")).toBe(0);
  });
});

describe("InstallSettings with a relocated root", () => {
  const run = (home: string, root: string) => spawnSync("bun", [join(import.meta.dir, "InstallSettings.ts"), "--config-root", root, "--skill-root", join(import.meta.dir, ".."), "--apply"],
    { encoding: "utf8", env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: "", WORKOS_CONFIG_DIR: "" } });

  test("default root: no twins, the template rules as shipped", () => {
    const home = mk(); const root = join(home, ".claude"); mkdirSync(root);
    const r = run(home, root);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).rootTwinsAdded).toBe(0);
    expect(readFileSync(join(root, "settings.json"), "utf8")).not.toContain(root + "/.env");
  });

  test("relocated root: every .env guard has a twin on the real root", () => {
    const home = mk(); const root = join(mk(), ".claude"); mkdirSync(root);
    const r = run(home, root);
    expect(r.status).toBe(0);
    const s = JSON.parse(readFileSync(join(root, "settings.json"), "utf8"));
    expect(s.permissions.ask).toContain(`Read(/${root}/.env)`);
    expect(s.permissions.deny).toContain(`Bash(cat ${root}/.env)`);
    expect(s.permissions.deny).toContain(`Bash(rm -rf ${root})`);
    expect(s.permissions.ask).toContain("Read(~/.claude/.env)");
  });

  test("a retired rule takes its twin with it on update", () => {
    const home = mk(); const root = join(mk(), ".claude"); mkdirSync(root);
    const retired = JSON.parse(readFileSync(join(import.meta.dir, "..", "install", "settings.retired.json"), "utf8"));
    const allowRetired: string[] = (retired.permissions?.allow ?? []).map((x: { rule: string }) => x.rule).filter((r: string) => r.includes("~/.claude"));
    if (allowRetired.length === 0) return; // nothing root-bound is retired yet
    const twin = allowRetired[0].replace("~/.claude", `/${root}`);
    writeFileSync(join(root, "settings.json"), JSON.stringify({ permissions: { allow: [twin] } }));
    run(home, root);
    expect(JSON.parse(readFileSync(join(root, "settings.json"), "utf8")).permissions.allow).not.toContain(twin);
  });

  test("home as the root is refused and nothing is written", () => {
    const home = mk();
    const r = run(home, home);
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout).error).toContain("home directory");
  });
});
