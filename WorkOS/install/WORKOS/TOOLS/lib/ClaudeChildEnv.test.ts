import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeChildEnv } from "./ClaudeChildEnv";

const HOME = "/home/dev";

describe("claudeChildEnv", () => {
  test("switches @path file mentions off by default (GHSA-3vv7)", () => {
    expect(claudeChildEnv({}, {}, HOME).CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
    expect(claudeChildEnv({ CLAUDE_CODE_DISABLE_FILE_MENTIONS: "0" }, {}, HOME).CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
    expect("CLAUDE_CODE_DISABLE_FILE_MENTIONS" in claudeChildEnv({ CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" }, { fileMentions: "on" }, HOME)).toBe(false);
  });

  test("scrubs stray keys, proxy and nested guard; Bedrock auth passes through", () => {
    const env = claudeChildEnv({
      ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_BASE_URL: "http://proxy", CLAUDECODE: "1",
      CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-central-1", AWS_PROFILE: "work",
    }, {}, HOME);
    for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDECODE"]) expect(k in env).toBe(false);
    expect(env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-central-1", AWS_PROFILE: "work" });
  });

  test("marks the child headless unless the caller set a real channel", () => {
    expect(claudeChildEnv({}, {}, HOME).WORKOS_NOTIFICATION_CHANNEL).toBe("headless");
    expect(claudeChildEnv({ WORKOS_NOTIFICATION_CHANNEL: "desktop" }, {}, HOME).WORKOS_NOTIFICATION_CHANNEL).toBe("headless");
    expect(claudeChildEnv({ WORKOS_NOTIFICATION_CHANNEL: "other" }, {}, HOME).WORKOS_NOTIFICATION_CHANNEL).toBe("other");
    expect(claudeChildEnv({ WORKOS_NOTIFICATION_CHANNEL: "other" }, { channel: "headless" }, HOME).WORKOS_NOTIFICATION_CHANNEL).toBe("headless");
  });

  test("pins CLAUDE_CONFIG_DIR only for a non-default root nothing else names", () => {
    expect("CLAUDE_CONFIG_DIR" in claudeChildEnv({}, {}, HOME)).toBe(false);
    expect(claudeChildEnv({ WORKOS_SKILLS_DIR: "/ws/.claude/skills" }, {}, HOME).CLAUDE_CONFIG_DIR).toBe("/ws/.claude");
    expect(claudeChildEnv({ CLAUDE_CONFIG_DIR: "/ws/.claude" }, {}, HOME).CLAUDE_CONFIG_DIR).toBe("/ws/.claude");
  });

  test("never mutates the base", () => {
    const base = { ANTHROPIC_API_KEY: "k" };
    claudeChildEnv(base, {}, HOME);
    expect(base.ANTHROPIC_API_KEY).toBe("k");
  });

  test("every headless claude spawn in WORKOS/TOOLS goes through it", () => {
    for (const f of ["Inference.ts", "CarrierProbe.ts"]) {
      const src = readFileSync(join(import.meta.dir, "..", f), "utf8");
      expect(src).toContain("claudeChildEnv(process.env");
      expect(src).not.toMatch(/delete env\.CLAUDECODE/);
    }
  });
});
