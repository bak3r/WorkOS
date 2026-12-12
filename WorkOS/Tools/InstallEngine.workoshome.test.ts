import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { detectHarness, fableUnavailable } from "./InstallEngine";

// docker-sandbox's kits/workos: ~/.claude is symlinks into $WORKOS_HOME/.claude,
// so an install must target the real root.
const saved = { c: process.env.CLAUDE_CONFIG_DIR, w: process.env.WORKOS_HOME };
afterEach(() => {
  if (saved.c === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.c;
  if (saved.w === undefined) delete process.env.WORKOS_HOME; else process.env.WORKOS_HOME = saved.w;
});

test("WORKOS_HOME names the config root when CLAUDE_CONFIG_DIR is unset", () => {
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.WORKOS_HOME = "/Users/dev/WorkOSHome";
  const h = detectHarness("/home/agent");
  expect(h.configRoot).toBe("/Users/dev/WorkOSHome/.claude");
  expect(h.skillsDir).toBe("/Users/dev/WorkOSHome/.claude/skills");
});

test("an explicit CLAUDE_CONFIG_DIR still wins over WORKOS_HOME", () => {
  process.env.CLAUDE_CONFIG_DIR = "/explicit/.claude";
  process.env.WORKOS_HOME = "/Users/dev/WorkOSHome";
  expect(detectHarness("/home/agent").configRoot).toBe("/explicit/.claude");
});

test("fableUnavailable: a managed list with no Fable means opus, no provider flag needed", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "managed-"));
  try {
    writeFileSync(join(dir, "managed-settings.json"), JSON.stringify({ availableModels: ["anthropic.claude-opus-5"] }));
    expect(fableUnavailable("/nonexistent", {} as NodeJS.ProcessEnv, dir)).toBe(true);
    mkdirSync(join(dir, "managed-settings.d"));
    writeFileSync(join(dir, "managed-settings.d", "60.json"), JSON.stringify({ availableModels: ["fable"] }));
    expect(fableUnavailable("/nonexistent", {} as NodeJS.ProcessEnv, dir)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
