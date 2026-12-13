#!/usr/bin/env bun
/**
 * Verify — READ-ONLY check that an installed WorkOS has every file its version ships,
 * with the right contents. Run it after an install or an update.
 *
 * It reads the install marker (<configRoot>/WORKOS/VERSION), loads that version's release
 * manifest (Tools/data/workos-<version>.sha256: a sha256 for every file the release ships,
 * plus segment hashes for files that carry identity placeholders), and checks each file at
 * the place WorkOS installs it:
 *
 *   skill    <root>/skills/WorkOS/**   the whole skill dir install.sh copies (required)
 *   skills   <root>/skills/<name>/**   the skills library DeployCore lays down (required)
 *   runtime  <root>/WORKOS/**          everything but USER/, MEMORY/ (required)
 *   hooks    <root>/hooks/**           optional: only when hooks were installed
 *   agents   <root>/agents/**          optional component
 *   commands <root>/commands/**        optional component
 *
 * Each file is one of:
 *   ok       same bytes as this release (or this release with the identity names filled in)
 *   missing  not there
 *   stale    the copy an OLDER release shipped: the update did not reach it
 *   edited   matches no release: changed after install (kept on purpose by the update, or not)
 * An optional area with none of its files present is reported "not installed", not missing.
 * Test files are never deployed (install.sh deletes them from the skill dir), so they are skipped.
 *
 * Also checked: the marker equals the manifest version, every hook command in settings.json
 * points at a file that exists, and CLAUDE.md carries the WorkOS block.
 *
 * Usage: bun Verify.ts [--config-root <dir>] [--skill-root <dir>] [--json] [--files]
 *   --files  list every missing / stale / edited file (default: the first 10 per area)
 * Exit: 0 = complete (edited files are warnings), 1 = something is missing, stale or broken,
 *       2 = cannot verify (no marker, no manifest for that version).
 */

import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { isTestFile } from "./InstallEngine";
import { findBlock } from "./lib/claude-md";
import { commandRefs, loadWorkosManifests, matchTemplate } from "./lib/inventory";
import { isDefaultConfigRoot } from "./lib/root-twin";

type Status = "ok" | "missing" | "stale" | "edited";
type Area = "skill" | "skills" | "runtime" | "hooks" | "agents" | "commands";
const OPTIONAL = new Set<Area>(["hooks", "agents", "commands"]);
const AREAS: Area[] = ["skill", "skills", "runtime", "hooks", "agents", "commands"];

interface Tpl { toks: string[]; segs: { len: number; hash: string; prefix: Buffer }[] }
interface VersionManifest { version: string; files: Map<string, string>; templates: Map<string, Tpl[]> }

function arg(a: string[], flag: string): string | undefined {
  const i = a.indexOf(flag);
  return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : undefined;
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** One release's manifest, parsed the same way lib/inventory.ts parses them all. */
export function loadVersionManifest(dir: string, version: string): VersionManifest | null {
  const p = join(dir, `workos-${version}.sha256`);
  if (!existsSync(p)) return null;
  const m: VersionManifest = { version, files: new Map(), templates: new Map() };
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("T\t")) {
      const [, path, toks, segs] = line.split("\t");
      const tpl: Tpl = {
        toks: toks.split(","),
        segs: segs.split(",").map((s) => {
          const [len, hash, prefix] = s.split(":");
          return { len: Number(len), hash, prefix: Buffer.from(prefix ?? "", "hex") };
        }),
      };
      (m.templates.get(path) ?? m.templates.set(path, []).get(path)!).push(tpl);
      continue;
    }
    if (line.indexOf("  ") !== 64) continue;
    m.files.set(line.slice(66), line.slice(0, 64));
  }
  return m;
}

/** Manifest key → [area, root-relative install path], or null when WorkOS does not install it at a fixed place. */
export function placement(key: string): [Area, string] | null {
  if (isTestFile(key.slice(key.lastIndexOf("/") + 1))) return null; // install.sh deletes tests; copiers skip them
  if (key.startsWith("WorkOS/")) return ["skill", `skills/${key}`];
  if (!key.startsWith("install/")) return null;
  const rel = key.slice("install/".length);
  const parts = rel.split("/");
  const name = parts[parts.length - 1];
  if (parts[0] === "skills") {
    if (parts[1] === "WorkOS") return null; // the skill dir is checked from its own WorkOS/ keys
    return isTestFile(name) ? null : ["skills", rel];
  }
  if (parts[0] === "WORKOS") {
    if (parts.length < 2 || parts[1] === "USER" || parts[1] === "MEMORY" || parts[1] === "VERSION") return null;
    return isTestFile(name) ? null : ["runtime", rel];
  }
  if (parts[0] === "hooks" || parts[0] === "agents" || parts[0] === "commands") {
    if (parts.length < 2 || isTestFile(name)) return null;
    // hooks/retired.json and similar payload-only lists still deploy with the tree.
    return [parts[0] as Area, rel];
  }
  return null; // CLAUDE.template.md, settings.*.json, install.sh, package.json: merged or placed elsewhere
}

/** The skill dir also carries the payload under skills/WorkOS/install/, listed once as install/<X>. */
function skillPayloadPath(key: string): string | null {
  return key.startsWith("install/") && !isTestFile(key.slice(key.lastIndexOf("/") + 1)) ? `skills/WorkOS/${key}` : null;
}

function statusOf(buf: Buffer, key: string, m: VersionManifest, older: ReturnType<typeof loadWorkosManifests>): Status {
  const want = m.files.get(key);
  if (want && sha(buf) === want) return "ok";
  for (const t of m.templates.get(key) ?? []) if (matchTemplate(buf, t as never)) return "ok";
  const past = older.byPath.get(key);
  if (past?.has(sha(buf))) return "stale";
  for (const t of older.templates.get(key) ?? []) if (matchTemplate(buf, t)) return "stale";
  return "edited";
}

function readFile(path: string): Buffer | null {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return statSync(path).isFile() ? readFileSync(path) : null;
    return st.isFile() ? readFileSync(path) : null;
  } catch { return null; }
}

export interface AreaReport { area: Area; optional: boolean; installed: boolean; expected: number; ok: number; missing: string[]; stale: string[]; edited: string[] }
export interface VerifyReport {
  ok: boolean;
  root: string;
  version: string | null;
  manifest: string | null;
  areas: AreaReport[];
  hooks: { registered: number; brokenRefs: string[] };
  claudeMd: { exists: boolean; hasWorkosBlock: boolean };
  problems: string[];
  warnings: string[];
}

export function verify(root: string, skillRoot: string, home = process.env.HOME || homedir()): VerifyReport {
  const dataDir = process.env.WORKOS_RELEASE_MANIFESTS || join(skillRoot, "Tools", "data");
  const r: VerifyReport = { ok: false, root, version: null, manifest: null, areas: [], hooks: { registered: 0, brokenRefs: [] }, claudeMd: { exists: false, hasWorkosBlock: false }, problems: [], warnings: [] };
  const marker = join(root, "WORKOS", "VERSION");
  if (!existsSync(marker)) { r.problems.push(`no install marker at ${marker}: WorkOS is not installed here (or the install never finished)`); return r; }
  r.version = readFileSync(marker, "utf8").trim();
  const m = loadVersionManifest(dataDir, r.version);
  if (!m) { r.problems.push(`no release manifest for ${r.version} in ${dataDir}: cannot verify this version`); return r; }
  r.manifest = join(dataDir, `workos-${r.version}.sha256`);
  const all = loadWorkosManifests(dataDir);

  const by = new Map<Area, AreaReport>(AREAS.map((a) => [a, { area: a, optional: OPTIONAL.has(a), installed: false, expected: 0, ok: 0, missing: [], stale: [], edited: [] }]));
  const check = (area: Area, rel: string, key: string) => {
    const a = by.get(area)!;
    a.expected++;
    const buf = readFile(join(root, rel));
    if (!buf) { a.missing.push(rel); return; }
    const s = statusOf(buf, key, m, all);
    if (s === "ok") a.ok++; else a[s].push(rel);
  };
  for (const key of m.files.keys()) {
    const p = placement(key);
    if (p) check(p[0], p[1], key);
    const sp = skillPayloadPath(key);
    if (sp) check("skill", sp, key);
  }
  for (const a of by.values()) {
    a.installed = a.ok + a.stale.length + a.edited.length > 0;
    if (a.optional && !a.installed) continue; // declined component: not a defect
    if (a.missing.length) r.problems.push(`${a.area}: ${a.missing.length} of ${a.expected} files missing`);
    if (a.stale.length) r.problems.push(`${a.area}: ${a.stale.length} files are an older release's copy (update incomplete)`);
    if (a.edited.length) r.warnings.push(`${a.area}: ${a.edited.length} files differ from every release (edited after install)`);
  }
  r.areas = [...by.values()];

  // settings.json: every command a hook runs must exist.
  const sp = join(root, "settings.json");
  const homeIsRoot = isDefaultConfigRoot(home, root);
  if (existsSync(sp)) {
    try {
      const j = JSON.parse(readFileSync(sp, "utf8"));
      for (const groups of Object.values(j.hooks ?? {}) as any[]) {
        for (const g of groups ?? []) for (const h of g?.hooks ?? []) {
          if (typeof h?.command !== "string") continue;
          r.hooks.registered++;
          // On a relocated root, $HOME/.claude is Claude Code's own dir, not this install: the hook cannot start.
          if (!homeIsRoot && /(^|[\s"'`=;&|(])(~|\$HOME|\$\{HOME\})\/\.claude\//.test(h.command)) { r.hooks.brokenRefs.push(`$HOME/.claude is not this config root  (${h.command})`); continue; }
          // Only what the command RUNS must exist; a .json it reads or writes (settings.user.json in the
          // USER tree, the settings it regenerates) says nothing about the install.
          for (const ref of commandRefs(h.command, root, home)) if (!ref.endsWith(".json") && !existsSync(join(root, ref))) r.hooks.brokenRefs.push(`${ref}  (${h.command})`);
        }
      }
    } catch (e) { r.problems.push(`settings.json does not parse: ${String(e)}`); }
  }
  if (r.hooks.brokenRefs.length) r.problems.push(`settings.json: ${r.hooks.brokenRefs.length} hook commands cannot start (missing file, or $HOME/.claude on a relocated root: run InstallHooks.ts --apply)`);
  if (by.get("hooks")!.installed && r.hooks.registered === 0) r.warnings.push("hook files are installed but settings.json registers none (run InstallHooks.ts --apply)");

  const cm = join(root, "CLAUDE.md");
  r.claudeMd.exists = existsSync(cm);
  r.claudeMd.hasWorkosBlock = r.claudeMd.exists && (findBlock(readFileSync(cm, "utf8")) !== null || readFileSync(cm, "utf8").startsWith("# WorkOS"));
  if (!r.claudeMd.exists) r.problems.push("CLAUDE.md is missing");
  else if (!r.claudeMd.hasWorkosBlock) r.problems.push("CLAUDE.md has no WorkOS block (run ActivateImports.ts --apply)");

  r.ok = r.problems.length === 0;
  return r;
}

function main(): void {
  const a = process.argv.slice(2);
  const home = process.env.HOME || homedir();
  const root = arg(a, "--config-root") || process.env.CLAUDE_CONFIG_DIR || (process.env.WORKOS_HOME ? join(process.env.WORKOS_HOME, ".claude") : join(home, ".claude"));
  const skillRoot = arg(a, "--skill-root") || join(import.meta.dir, "..");
  const r = verify(root, skillRoot, home);
  if (a.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.version && r.manifest ? (r.ok ? 0 : 1) : 2);
  }
  const all = a.includes("--files");
  const out: string[] = [`WorkOS verify — ${root}`];
  if (!r.version || !r.manifest) {
    out.push(...r.problems.map((p) => `  ✗ ${p}`));
    console.log(out.join("\n"));
    process.exit(2);
  }
  out.push(`  version ${r.version}, checked against ${r.manifest}`, "");
  for (const x of r.areas) {
    if (x.optional && !x.installed) { out.push(`  ·  ${x.area.padEnd(8)} not installed (optional)`); continue; }
    const bad = x.missing.length + x.stale.length;
    const mark = bad ? "✗" : x.edited.length ? "⚠" : "✓";
    out.push(`  ${mark}  ${x.area.padEnd(8)} ${x.ok}/${x.expected} ok` + (x.missing.length ? `, ${x.missing.length} missing` : "") + (x.stale.length ? `, ${x.stale.length} stale` : "") + (x.edited.length ? `, ${x.edited.length} edited` : ""));
    for (const [label, list] of [["missing", x.missing], ["stale", x.stale], ["edited", x.edited]] as const) {
      for (const f of all ? list : list.slice(0, 10)) out.push(`       ${label}: ${f}`);
      if (!all && list.length > 10) out.push(`       … ${list.length - 10} more ${label} (--files lists all)`);
    }
  }
  out.push("", `  ${r.hooks.brokenRefs.length ? "✗" : "✓"}  settings ${r.hooks.registered} hook commands, ${r.hooks.brokenRefs.length} pointing at a missing file`);
  for (const b of r.hooks.brokenRefs) out.push(`       broken: ${b}`);
  out.push(`  ${r.claudeMd.hasWorkosBlock ? "✓" : "✗"}  CLAUDE.md ${r.claudeMd.exists ? (r.claudeMd.hasWorkosBlock ? "has the WorkOS block" : "has no WorkOS block") : "missing"}`);
  out.push("", r.ok ? (r.warnings.length ? "RESULT: installed correctly, with warnings:" : "RESULT: installed correctly.") : "RESULT: NOT complete:");
  for (const p of r.problems) out.push(`  ✗ ${p}`);
  for (const w of r.warnings) out.push(`  ⚠ ${w}`);
  console.log(out.join("\n"));
  process.exit(r.ok ? 0 : 1);
}

if (import.meta.main) main();
