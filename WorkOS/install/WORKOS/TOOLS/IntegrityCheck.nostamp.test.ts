/**
 * --no-stamp writes nothing (Verification rule 9: a bad and a good specimen).
 * Each run gets an empty config root, so the checks find nothing to read; the stamp block still
 * runs on every plain run, which is what makes the plain run the specimen the test can see.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function runIn(flags: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "ic-stamp-"));
  roots.push(root);
  const env: Record<string, string> = { ...process.env, CLAUDE_CONFIG_DIR: root } as Record<string, string>;
  delete env.WORKOS_DIR;
  delete env.CLAUDE_PLUGIN_ROOT;
  Bun.spawnSync(["bun", join(import.meta.dir, "IntegrityCheck.ts"), "--json", ...flags], { env, stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  return join(root, "WORKOS", "MEMORY", "STATE", "integrity");
}

describe("IntegrityCheck --no-stamp", () => {
  test("a plain run stamps the state folder (the test can see a write)", () => {
    const dir = runIn([]);
    expect(existsSync(join(dir, "last-run.json"))).toBe(true);
    expect(existsSync(join(dir, "runs.jsonl"))).toBe(true);
  }, 130_000);

  test("a --no-stamp run leaves the state folder absent", () => {
    expect(existsSync(runIn(["--no-stamp"]))).toBe(false);
  }, 130_000);
});
