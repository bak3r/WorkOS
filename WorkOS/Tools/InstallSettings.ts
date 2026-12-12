#!/usr/bin/env bun
/**
 * InstallSettings — Setup step 4's settings placement, as a deterministic tool.
 * Places the payload's `install/settings.system.json` into the harness
 * `settings.json` with the one transform the copy-by-hand step kept getting
 * wrong: **`env` values are expanded at write time** (`$HOME`/`${HOME}`/`~` →
 * the real home). The harness injects env values verbatim with NO shell
 * expansion (WorkOS#1404/#1451) — a literal `"$HOME/..."` value creates a real
 * `$HOME/` directory on disk that silently captures runtime state. Command
 * strings (hooks, statusLine) are shell-evaluated and ship untouched.
 *
 * Semantics match the sibling installers (DeployCore/InstallHooks):
 *   - settings.json absent → write the expanded template whole.
 *   - settings.json present → merge (lib/settings-merge.ts): permissions allow/deny/ask
 *     are UNIONED (the developer's rules are never removed; the only exception is an exact
 *     match of a rule WorkOS itself retired in install/settings.retired.json, listed as
 *     `permissionRulesToRetire` in the dry run and removed only on --apply), env keys and other top-level
 *     keys are added only when absent, model / availableModels / theme / plugin keys are
 *     never added or changed, and security-relevant keys (skip*PermissionPrompt, autoMode,
 *     defaultMode, allowedHttpHookUrls, includeGitInstructions, autoMemoryEnabled,
 *     cleanupPeriodDays) are added only when absent and LISTED in the dry-run as
 *     `securityRelevantSettingsToAdd` so the human sees them before saying yes.
 *   - Dry-run by default; `--apply` mutates; the ledger backs settings.json up first.
 *   - REFUSES the author's live source tree (`--allow-dev` to override).
 *
 * Usage:
 *   bun InstallSettings.ts [--config-root <dir>] [--skill-root <dir>] [--apply] [--allow-dev]
 */

import { existsSync, readFileSync } from "node:fs";
import { atomicWriteText } from "./lib/atomic-write";
import { Ledger } from "./lib/ledger";
import { planSettingsMerge, retirePermissions, securityKeysIn } from "./lib/settings-merge";
import { join } from "node:path";
import { homedir } from "node:os";
import { detectDevTree } from "./InstallEngine";
import { twinSettingsRoot, unsafeConfigRootReason } from "./lib/root-twin";

interface Args { configRoot: string; skillRoot: string; apply: boolean; allowDev: boolean; }

function parseArgs(): Args {
  const a = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = a.indexOf(flag);
    return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : undefined;
  };
  const home = process.env.HOME || homedir(); // public issue #1729, @umair-a11y
  return {
    configRoot: get("--config-root") || process.env.CLAUDE_CONFIG_DIR || (process.env.WORKOS_HOME ? join(process.env.WORKOS_HOME, ".claude") : join(home, ".claude")),
    skillRoot: get("--skill-root") || join(import.meta.dir, ".."),
    apply: a.includes("--apply"),
    allowDev: a.includes("--allow-dev"),
  };
}

/** Expand a LEADING $HOME / ${HOME} / ~ path segment. Mid-string refs are left alone. */
export function expandLeadingHome(value: string, home: string): string {
  if (!home) return value;
  if (value === "$HOME" || value === "${HOME}" || value === "~") return home;
  if (value.startsWith("$HOME/")) return home + value.slice("$HOME".length);
  if (value.startsWith("${HOME}/")) return home + value.slice("${HOME}".length);
  if (value.startsWith("~/")) return home + value.slice(1);
  return value;
}

function expandEnvBlock(settings: Record<string, unknown>, home: string): number {
  const env = settings.env;
  if (!env || typeof env !== "object") return 0;
  let n = 0;
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    if (typeof v === "string") {
      const expanded = expandLeadingHome(v, home);
      if (expanded !== v) { (env as Record<string, unknown>)[k] = expanded; n++; }
    }
  }
  return n;
}

const args = parseArgs();
const home = process.env.HOME || homedir(); // public issue #1729, @umair-a11y
const templatePath = join(args.skillRoot, "install", "settings.system.json");
const targetPath = join(args.configRoot, "settings.json");

if (detectDevTree(args.configRoot) && !args.allowDev) {
  console.log(JSON.stringify({ ok: false, error: "dev tree detected — refusing to touch the author's live settings (--allow-dev to override)" }, null, 2));
  process.exit(2);
}
const unsafeRoot = unsafeConfigRootReason(home, args.configRoot);
if (unsafeRoot) {
  console.log(JSON.stringify({ ok: false, error: `${unsafeRoot} Nothing was written.` }, null, 2));
  process.exit(2);
}
if (!existsSync(templatePath)) {
  console.log(JSON.stringify({ ok: false, error: `payload settings.system.json not found at ${templatePath}` }, null, 2));
  process.exit(1);
}

const template = JSON.parse(readFileSync(templatePath, "utf8")) as Record<string, unknown>;
const expandedCount = expandEnvBlock(template, home);
// The runtime roots follow the install, not a hardcoded ~: an explicit config root
// (docker-sandbox: $WORKOS_HOME/.claude) and an explicit WORKOS_CONFIG_DIR
// (the persisted USER home, Setup.md sandbox notes) must win over the template defaults.
const tplEnvRoots = template.env as Record<string, unknown> | undefined;
if (tplEnvRoots && "WORKOS_DIR" in tplEnvRoots) tplEnvRoots.WORKOS_DIR = join(args.configRoot, "WORKOS");
if (tplEnvRoots && "WORKOS_CONFIG_DIR" in tplEnvRoots && process.env.WORKOS_CONFIG_DIR) tplEnvRoots.WORKOS_CONFIG_DIR = process.env.WORKOS_CONFIG_DIR;

// The shipped rules name the root as ~/.claude. On a relocated root (docker-sandbox) each one gets a twin on
// the real root, so the .env and root-removal guards cover the directory the session actually uses
// (upstream GHSA-9mrq-6fc8-fmc7; lib/root-twin.ts). At the default root this adds nothing.
const rootTwins = twinSettingsRoot(template, home, args.configRoot);

const report: Record<string, unknown> = { ok: true, apply: args.apply, target: targetPath, envValuesExpanded: expandedCount, rootTwinsAdded: rootTwins };

if (!existsSync(targetPath)) {
  report.mode = "create";
  report.topLevelKeys = Object.keys(template).length;
  report.securityRelevantSettingsToAdd = securityKeysIn(template);
  if (args.apply) {
    new Ledger(args.configRoot, "InstallSettings").beforeWrite(targetPath, "settings-key", "settings.json created from the template");
    // Atomic — never leave a half-written settings.json (public PR #1643, @elhoim)
    atomicWriteText(targetPath, JSON.stringify(template, null, 2) + "\n");
  }
} else {
  let current: Record<string, unknown>;
  try {
    current = JSON.parse(readFileSync(targetPath, "utf8")) as Record<string, unknown>;
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: `settings.json is not valid JSON (${e instanceof Error ? e.message : String(e)}) — fix it and re-run; nothing was written.` }, null, 2));
    process.exit(1);
  }
  const plan = planSettingsMerge(current, template);
  report.mode = "merge";
  report.addedKeys = plan.addedKeys;
  report.addedEnv = plan.addedEnv;
  report.permissionsAdded = {
    allow: plan.permissions.allow.length, deny: plan.permissions.deny.length, ask: plan.permissions.ask.length,
    otherKeys: plan.permissions.otherKeys,
  };
  report.securityRelevantSettingsToAdd = plan.security;
  report.leftToYou = plan.untouched;
  if (!args.apply && plan.permissions.allow.length + plan.permissions.deny.length + plan.permissions.ask.length > 0) {
    report.permissionRulesToAdd = plan.permissions;
  }
  // Rules an earlier release shipped and this one retired (install/settings.retired.json).
  // The union above never removes anything, so without this an updated install would keep
  // them forever. Listed in the dry run; removed only on --apply.
  const retiredPath = join(args.skillRoot, "install", "settings.retired.json");
  const retiredRules = existsSync(retiredPath) ? JSON.parse(readFileSync(retiredPath, "utf8")).permissions ?? {} : {};
  const toRules = (xs: unknown) => (Array.isArray(xs) ? xs.map((x: { rule: string }) => x.rule) : []);
  // A retired rule retires its root twin too, or a relocated install would keep the twin forever.
  const retiring = { permissions: { allow: toRules(retiredRules.allow), deny: toRules(retiredRules.deny), ask: toRules(retiredRules.ask) } };
  twinSettingsRoot(retiring, home, args.configRoot);
  const { merged: final, removed } = retirePermissions(plan.merged, retiring.permissions);
  const removedCount = removed.allow.length + removed.deny.length + removed.ask.length;
  if (removedCount > 0) report[args.apply ? "permissionRulesRetired" : "permissionRulesToRetire"] = removed;
  if (args.apply && (plan.changed || removedCount > 0)) {
    new Ledger(args.configRoot, "InstallSettings").beforeWrite(targetPath, "settings-key",
      `merged: keys ${plan.addedKeys.join(",") || "-"}; env ${plan.addedEnv.join(",") || "-"}; permissions +${plan.permissions.allow.length}/${plan.permissions.deny.length}/${plan.permissions.ask.length}, -${removedCount} retired`);
    atomicWriteText(targetPath, JSON.stringify(final, null, 2) + "\n");
  } else if (args.apply) {
    report.note = "nothing to add — no write, no backup";
  }
}

console.log(JSON.stringify(report, null, 2));
process.exit(0);
