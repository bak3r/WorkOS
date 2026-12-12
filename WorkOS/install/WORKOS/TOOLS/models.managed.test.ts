import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fableOffered, managedAvailableModels } from "./models";

// docker-sandbox's ADP gateway pins its lineup in managed settings and sets no
// Bedrock flag: the max rung must still fall back to opus there.
function managed(files: Record<string, unknown>) {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "managed-"));
  mkdirSync(join(dir, "managed-settings.d"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(body));
  return dir;
}
const noProvider = { HOME: "/nonexistent" } as NodeJS.ProcessEnv;

test("a managed list without Fable turns Fable off, with no provider flag", () => {
  const dir = managed({ "managed-settings.json": { availableModels: ["anthropic.claude-sonnet-5", "anthropic.claude-opus-5", "anthropic.claude-haiku-4-5"] } });
  try {
    expect(fableOffered(noProvider, dir)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a managed list naming Fable keeps it; a later drop-in wins", () => {
  const dir = managed({
    "managed-settings.json": { availableModels: ["opus"] },
    "managed-settings.d/50-x.json": { availableModels: ["opus", "claude-fable-5"] },
  });
  try {
    expect(managedAvailableModels(dir)).toEqual(["opus", "claude-fable-5"]);
    expect(fableOffered(noProvider, dir)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("no managed list and no provider flag keeps Fable", () => {
  const dir = managed({ "managed-settings.json": { env: {} } });
  try {
    expect(managedAvailableModels(dir)).toBeNull();
    expect(fableOffered(noProvider, dir)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
