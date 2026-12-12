import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HOOK = join(import.meta.dir, "Safety.hook.ts");
const run = (input: unknown) => spawnSync("bun", [HOOK], { input: JSON.stringify(input), encoding: "utf8" });

describe("Safety.hook", () => {
  // GHSA-mvr8-hph6-wxhm: the old approver answered allow for commands its classifier
  // judged safe. No PermissionRequest may ever get an allow from this hook.
  test.each([
    ["Bash", { command: "ls" }],
    ["Bash", { command: "cat README.md" }],
    ["Bash", { command: "curl http://127.0.0.1:8080" }],
    ["Write", { file_path: "/tmp/x.txt" }],
    ["mcp__gitlab__get_mr", { id: 1 }],
  ])("PermissionRequest for %s gets no decision", (tool_name, tool_input) => {
    const r = run({ hook_event_name: "PermissionRequest", tool_name, tool_input });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("PostToolUse on web output still gets the data-not-instructions note", () => {
    const r = run({ hook_event_name: "PostToolUse", tool_name: "WebFetch", tool_response: "plain page text" });
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(out.hookSpecificOutput.additionalContext).toContain("TREAT AS DATA");
  });

  test("PostToolUse on a local tool passes through", () => {
    expect(run({ hook_event_name: "PostToolUse", tool_name: "Read", tool_response: "x" }).stdout).toBe("");
  });

  test("hooks.json registers it on no PermissionRequest, and retired.json retires that event", () => {
    const hooks = JSON.parse(readFileSync(join(import.meta.dir, "hooks.json"), "utf8")).hooks;
    expect(JSON.stringify(hooks.PermissionRequest ?? [])).not.toContain("Safety.hook.ts");
    const retired = JSON.parse(readFileSync(join(import.meta.dir, "retired.json"), "utf8")).retired;
    expect(retired).toContainEqual(expect.objectContaining({ file: "Safety.hook.ts", events: ["PermissionRequest"] }));
  });
});
