/**
 * @version 1.0.0
 * ClaudeChildEnv: the one rule for the environment of a headless `claude` child.
 * Ported from upstream 10.0.215.1 (lib/ClaudeChildEnv.ts, public issue #2525).
 *
 * - ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN outrank the harness login in Anthropic's credential
 *   precedence, and bun auto-loads ~/.claude/.env, so a stray key would silently win. Removed.
 *   Bedrock auth (CLAUDE_CODE_USE_BEDROCK + AWS credentials) does not use them and passes through.
 * - ANTHROPIC_BASE_URL: a local proxy plus stripped keys gives 401 retries until timeout. Removed.
 *   Bedrock uses its own endpoint settings.
 * - CLAUDECODE: the nested-session guard. Removed.
 * - WORKOS_NOTIFICATION_CHANNEL: a headless child is marked `headless` so LoadContext skips
 *   interactive-session context. An explicit channel other than `desktop` passes through.
 * - CLAUDE_CODE_DISABLE_FILE_MENTIONS: set to 1 by default. A headless child reads prompts that carry
 *   outside text (MR descriptions, tickets, fetched pages), and the CLI expands an `@path` in that text
 *   into the file's contents, so a stranger could attach the config root's .env to a job whose output
 *   they later see (upstream advisory GHSA-3vv7-x96m-jjhp). `fileMentions: "on"` is only for a caller
 *   whose whole prompt is its own text and whose `@` names a file it just made.
 * - CLAUDE_CONFIG_DIR: the CLI reads only this to find its config root, so an install located by
 *   WORKOS_SKILLS_DIR alone would start the child on ~/.claude. When nothing in the base names a root
 *   and the root WorkOS resolves is not the default, it is pinned.
 *
 * Pure: it returns a copy and never touches the base.
 */
import { homedir } from "node:os";
import { claudeDirFor, defaultClaudeDir } from "../Paths";

export const SCRUBBED_VARS = ["CLAUDECODE", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] as const;

export interface ClaudeChildEnvOptions {
  /** "keep" (default): unset or desktop becomes headless, other channels pass. "headless": always headless. */
  channel?: "keep" | "headless";
  /** "off" (default): `@path` mentions in the prompt stay text. "on": the CLI may expand them. */
  fileMentions?: "off" | "on";
}

export function claudeChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  opts: ClaudeChildEnvOptions = {},
  home: string = homedir(),
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const k of SCRUBBED_VARS) delete env[k];
  const ch = env.WORKOS_NOTIFICATION_CHANNEL;
  env.WORKOS_NOTIFICATION_CHANNEL = opts.channel === "headless" || !ch || ch === "desktop" ? "headless" : ch;
  if (opts.fileMentions === "on") delete env.CLAUDE_CODE_DISABLE_FILE_MENTIONS;
  else env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = "1";
  if (!env.CLAUDE_CONFIG_DIR && !env.CLAUDE_PLUGIN_ROOT) {
    const root = claudeDirFor(env, home);
    if (root !== defaultClaudeDir(home)) env.CLAUDE_CONFIG_DIR = root;
  }
  return env;
}
