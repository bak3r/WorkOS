#!/usr/bin/env bun
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in WORKOS_DIR/WORKOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["WORKOS_DIR", "WORKOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  // public issue #1729, @umair-a11y — homedir() instead of "~"/"" (HOME is unset on Windows)
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? homedir());
}

/**
 * ScaffoldUser — Setup step 5. existsSync-GUARDED copy of the shipped
 * `install/USER` template tree into the user's data home (`<configDir>/USER`,
 * default ~/.config/WORKOS/USER). Never overwrites a populated file — existing
 * user content always wins. Refuses on a dev tree unless --allow-dev.
 *
 * Usage:
 *   bun ScaffoldUser.ts [--config-root <dir>] [--config-dir <dir>] [--skill-root <dir>] [--apply] [--allow-dev]
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { copyMissing, detectDevTree } from "./InstallEngine";
import { Ledger } from "./lib/ledger";
import { carryPreferences } from "./lib/preferences-rename";

// Normalize env path vars that Claude Code injects without shell expansion (WorkOS#1404)
for (const k of ["WORKOS_DIR", "WORKOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? homedir());
}


function main(): void {
  const a = process.argv.slice(2);
  const get = (f: string): string | undefined => {
    const i = a.indexOf(f);
    return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : undefined;
  };
  const home = process.env.HOME || homedir(); // public issue #1729, @umair-a11y
  const configRoot = get("--config-root") || process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const configDir = get("--config-dir") || process.env.WORKOS_CONFIG_DIR || join(home, ".config", "WORKOS");
  const skillRoot = get("--skill-root") || join(import.meta.dir, "..");
  const apply = a.includes("--apply");
  const allowDev = a.includes("--allow-dev");

  if (detectDevTree(configRoot) && !allowDev) {
    console.log(JSON.stringify({ ok: false, refused: "dev-tree", detail: `${configRoot} is a source tree — refusing to scaffold.` }, null, 2));
    process.exit(2);
  }

  const templateUser = join(skillRoot, "install", "USER");
  const dataUser = join(configDir, "USER");
  if (!existsSync(templateUser)) {
    console.log(JSON.stringify({ ok: false, error: `template USER not found at ${templateUser}` }, null, 2));
    process.exit(1);
  }

  if (!apply) {
    // Dry-run: count what WOULD copy by diffing against a non-existent target view.
    const preferences = carryPreferences(dataUser, templateUser, null, false);
    console.log(JSON.stringify({ ok: true, dryRun: true, from: templateUser, to: dataUser, preferences, note: "re-run with --apply to copy missing template files" }, null, 2));
    process.exit(0);
  }

  // The data home lives outside the config root; the ledger records it (absolute path) so
  // Rollback can remove a scaffold this run created (only with --remove-user-data; it is kept by default).
  const ledger = new Ledger(configRoot, "ScaffoldUser");
  // Before copyMissing, so a 2.0.x rules file becomes PREFERENCES.md instead of sitting beside a blank one.
  const preferences = carryPreferences(dataUser, templateUser, ledger, true);
  const { copied, failures } = copyMissing(templateUser, dataUser, ledger);
  console.log(JSON.stringify({ ok: failures.length === 0, written: true, from: templateUser, to: dataUser, preferences, copied, failures }, null, 2));
  process.exit(failures.length === 0 ? 0 : 1);
}

main();
