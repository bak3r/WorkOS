/**
 * InstallEngine — shared install logic for the WorkOS bare-skill installer.
 *
 * This is a standalone install engine, reshaped for the bare-skill context
 * from the now-retired pre-6.x GUI installer engine (detect logic + types):
 * no web/electron wizard, no separate types module, plus
 * the bare-skill extras the wizard never needed — harness detection (the skill
 * installs into Claude Code / Cursor / OpenClaw) and dev-tree refusal
 * (never mutate the author's source repo).
 *
 * All detection here is READ-ONLY and non-destructive. The 7 setup Tools import
 * from this one sibling module (flat 2-level skill structure forbids a lib/ dir).
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

// ── Types (inlined — the skill ships without the engine's types.ts) ──

export type Platform = "darwin" | "linux" | "windows";

export interface OsInfo {
  platform: Platform;
  arch: string;
  version: string;
  name: string;
}

export interface ToolInfo {
  installed: boolean;
  version?: string;
  path?: string;
}

export type Harness = "claude-code" | "opencode" | "cursor" | "openclaw" | "unknown";

export interface HarnessInfo {
  name: Harness;
  /** Where this harness loads skills from (absolute), if known. */
  skillsDir?: string;
  /** The config root the harness resolves (e.g. ~/.claude). */
  configRoot?: string;
  /**
   * "detected" = the harness binary was found on PATH; "assumed" = inferred
   * from a config dir alone, or the clean-machine default. The Setup workflow
   * must confirm an "assumed" harness with the user before branching (#1448 —
   * a leftover ~/.claude dir sent an OpenCode install down the Claude Code path).
   */
  confidence: "detected" | "assumed";
}

export interface EnvDetection {
  os: OsInfo;
  harness: HarnessInfo;
  /** Has a graphical session (vs headless/SSH) — gates GUI-dependent steps. */
  display: boolean;
  /** Running inside an SSH session. */
  ssh: boolean;
  bun: ToolInfo;
  git: ToolInfo;
  /**
   * What is already installed. `workos` is keyed on `<configRoot>/WORKOS/VERSION`, which
   * only DeployCore writes — settings.json exists on any harness that has ever run, WorkOS
   * or not (public issue #1727, @rpriven).
   */
  existingInstall: { workos: boolean };
  /**
   * This IS the author's live source tree — refuse all mutation. Marker: the
   * private maintenance skill (`skills/_WORKOS`) only exists in the source repo,
   * never in a public install.
   */
  isDevTree: boolean;
  settingsExists: boolean;
  claudeMdExists: boolean;
  homeDir: string;
  configRoot: string;
  /**
   * The config root is not $HOME/.claude — CLAUDE_CONFIG_DIR was redirected, or
   * docker-sandbox's kits/workos set WORKOS_HOME. Setup recommends (never
   * auto-applies) the opt-in system-prompt import: the sandbox starts plain
   * `claude`, so the launcher's --append-system-prompt-file never runs there.
   */
  sandbox: boolean;
  timezone: string;
}

// ── Low-level probes (from engine detect.ts, unchanged) ──

function tryExec(cmd: string): string | null {
  try {
    return execSync(cmd, { timeout: 5000, stdio: ["pipe", "pipe", "pipe"] }).toString().trim();
  } catch {
    return null;
  }
}

export function detectOS(): OsInfo {
  const platform: Platform =
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
  const arch = process.arch;
  let version = "";
  let name = "";
  if (platform === "darwin") {
    version = tryExec("sw_vers -productVersion") || "";
    name = `macOS ${version}`.trim();
  } else if (platform === "linux") {
    name = tryExec("cat /etc/os-release 2>/dev/null | grep PRETTY_NAME | cut -d= -f2 | tr -d '\"'") || "Linux";
    version = tryExec("uname -r") || "";
  } else {
    name = "Windows";
    version = tryExec("ver") || "";
  }
  return { platform, arch, version, name };
}

export function detectTool(name: string, versionCmd: string): ToolInfo {
  const path = tryExec(`command -v ${name}`);
  if (!path) return { installed: false };
  const out = tryExec(versionCmd);
  const m = out?.match(/(\d+\.\d+[.\d]*)/);
  return { installed: true, version: m?.[1] || out || undefined, path };
}

// ── Harness detection (NEW — bare-skill needs to know where it landed) ──

/**
 * Detect which harness is hosting this install and where it loads skills from.
 * Signal strength (#1448): config dir + harness binary on PATH beats config dir
 * alone beats binary alone — a leftover ~/.claude dir on a machine without the
 * claude CLI must not out-rank a live OpenCode install. Anything short of a
 * binary match is reported as confidence "assumed", never as fact.
 *
 * An explicit CLAUDE_CONFIG_DIR wins outright: it is the user naming the config
 * root, so it must not be out-ranked by another harness's leftover dir or fall
 * back to ~/.claude just because the dir does not exist yet. Next comes
 * WORKOS_HOME, set by docker-sandbox's kits/workos: there ~/.claude is a set of
 * symlinks into $WORKOS_HOME/.claude, and an install must write the real root,
 * or a new top-level entry would land in the sandbox and die with it.
 */
export function detectHarness(home: string): HarnessInfo {
  const explicitRoot = process.env.CLAUDE_CONFIG_DIR
    || (process.env.WORKOS_HOME ? join(process.env.WORKOS_HOME, ".claude") : undefined);
  if (explicitRoot) {
    return {
      name: "claude-code",
      configRoot: explicitRoot,
      skillsDir: join(explicitRoot, "skills"),
      confidence: tryExec("command -v claude") ? "detected" : "assumed",
    };
  }
  const candidates: Array<{ name: Harness; root: string; skills: string; bin: string }> = [
    { name: "claude-code", root: process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), skills: "skills", bin: "claude" },
    { name: "opencode", root: process.env.OPENCODE_CONFIG_DIR || join(home, ".config", "opencode"), skills: "skills", bin: "opencode" },
    { name: "cursor", root: join(home, ".cursor"), skills: "skills", bin: "cursor" },
    { name: "openclaw", root: join(home, ".openclaw"), skills: "skills", bin: "openclaw" },
  ];
  const hasBin = (c: (typeof candidates)[number]) => !!tryExec(`command -v ${c.bin}`);
  const info = (c: (typeof candidates)[number], confidence: HarnessInfo["confidence"]): HarnessInfo => ({
    name: c.name,
    configRoot: c.root,
    skillsDir: join(c.root, c.skills),
    confidence,
  });
  for (const c of candidates) {
    if (existsSync(c.root) && hasBin(c)) return info(c, "detected");
  }
  for (const c of candidates) {
    if (existsSync(c.root)) return info(c, "assumed");
  }
  for (const c of candidates) {
    if (hasBin(c)) return info(c, "detected");
  }
  // Default assumption when nothing is present yet (a clean machine pre-bootstrap).
  return { name: "claude-code", configRoot: join(home, ".claude"), skillsDir: join(home, ".claude", "skills"), confidence: "assumed" };
}

/**
 * Dev-tree refusal marker. The private maintenance skill (`skills/_WORKOS`) exists
 * ONLY in the author's source repo — never in a public install (release tooling
 * strips all `_ALLCAPS` skills). Its presence means "this is the live source;
 * do not mutate." A `.git` remote check is a secondary signal but `<your-release-skill>` alone
 * is decisive and cheap.
 */
export function detectDevTree(configRoot: string): boolean {
  return existsSync(join(configRoot, "skills", "_WORKOS"));
}

// ── Composite env detection (the DetectEnv Tool payload) ──

export function detectEnv(): EnvDetection {
  const home = homedir();
  const os = detectOS();
  const harness = detectHarness(home);
  const configRoot = harness.configRoot || join(home, ".claude");
  const settingsPath = join(configRoot, "settings.json");
  const claudeMdPath = join(configRoot, "CLAUDE.md");
  const ssh = !!(process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT);
  // GUI session: macOS always has one locally; Linux needs DISPLAY/WAYLAND and not pure-SSH.
  const display =
    os.platform === "darwin" ? !ssh : !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) && !ssh;

  return {
    os,
    harness,
    display,
    ssh,
    bun: detectTool("bun", "bun --version"),
    git: detectTool("git", "git --version"),
    // public issue #1727, @rpriven — WorkOS-specific marker, not settings.json.
    existingInstall: { workos: existsSync(join(configRoot, "WORKOS", "VERSION")) },
    isDevTree: detectDevTree(configRoot),
    settingsExists: existsSync(settingsPath),
    claudeMdExists: existsSync(claudeMdPath),
    homeDir: home,
    configRoot,
    sandbox: resolve(configRoot) !== resolve(join(home, ".claude")),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

/**
 * Is the `fable` alias unusable here? On Bedrock / Vertex the model list is the operator's
 * `availableModels`; when that list exists and names no Fable id, the `max` rung must run
 * on opus (models.ts resolves it at runtime; DeployComponents installs Max.md with
 * `model: opus`). Reads the process env and settings.json `env`. A managed `availableModels`
 * list decides first, on any provider: the docker-sandbox ADP gateway pins one there with no
 * Fable and sets no Bedrock flag. Mirrors models.ts managedAvailableModels().
 */
export function fableUnavailable(configRoot: string, env: NodeJS.ProcessEnv = process.env, managedDir?: string): boolean {
  const dir = managedDir ?? (process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code");
  let managed: unknown[] | null = null;
  const files = [join(dir, "managed-settings.json")];
  try {
    files.push(...readdirSync(join(dir, "managed-settings.d")).filter((f) => f.endsWith(".json")).sort()
      .map((f) => join(dir, "managed-settings.d", f)));
  } catch { /* no drop-ins */ }
  for (const f of files) {
    try {
      const v = JSON.parse(readFileSync(f, "utf-8"))?.availableModels;
      if (Array.isArray(v)) managed = v;
    } catch { /* absent or unreadable */ }
  }
  if (managed) return !managed.some((m) => typeof m === "string" && /fable/i.test(m));
  let settings: Record<string, any> = {};
  try { settings = JSON.parse(readFileSync(join(configRoot, "settings.json"), "utf-8")); } catch { /* absent/invalid → no list */ }
  const flag = (k: string) => env[k] === "1" || env[k] === "true" || settings.env?.[k] === "1" || settings.env?.[k] === "true";
  if (!flag("CLAUDE_CODE_USE_BEDROCK") && !flag("CLAUDE_CODE_USE_VERTEX")) return false;
  const models = settings.availableModels;
  if (!Array.isArray(models)) return false;
  return !models.some((m) => typeof m === "string" && /fable/i.test(m));
}

// ── Existing-content + API-key scan (from engine detect.ts, inlined types) ──

export interface ApiKeyScan {
  anthropic?: string;
}

/**
 * Scan shell rc files + config dirs for API-key VALUES. Returns provider → key.
 * Only well-formed assignments are accepted (no `$VAR` indirection, no
 * obvious placeholders). Read-only.
 */
export function scanApiKeys(home: string, configDir: string): ApiKeyScan {
  const candidates = [
    join(home, ".zshenv"),
    join(home, ".zshrc"),
    join(home, ".zprofile"),
    join(home, ".bashrc"),
    join(home, ".bash_profile"),
    join(home, ".profile"),
    join(configDir, ".env"),
    join(configDir, "credentials.env"),
    join(home, ".config", "WORKOS", ".env"),
  ];
  const patterns: Array<[keyof ApiKeyScan, RegExp]> = [
    ["anthropic", /(?:^|\n)\s*(?:export\s+)?ANTHROPIC_API_KEY\s*=\s*["']?([^"'\s#]+)/],
  ];
  const placeholder = /^(your-key-here|sk-xxxxxxxx|xxxxx|REPLACE_ME|TODO)/i;
  const found: ApiKeyScan = {};
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    for (const [provider, regex] of patterns) {
      if (found[provider]) continue;
      const m = content.match(regex);
      if (!m) continue;
      const value = m[1];
      if (value.startsWith("$")) continue;
      if (placeholder.test(value)) continue;
      if (value.length < 12) continue;
      found[provider] = value;
    }
  }
  return found;
}

function fileExists(root: string, rel: string): boolean {
  return existsSync(join(root, rel));
}

export interface ExistingUserContent {
  telosPresent: boolean;
  identityPresent: boolean;
  contactsPresent: boolean;
  projectsPresent: boolean;
  /** True if the user config tree already holds real (non-template) content. */
  populated: boolean;
}

/**
 * Read-only scan of a user config tree for already-present content, so setup
 * can branch on "populated tree" vs "fresh scaffold" without overwriting.
 */
export function detectExistingUserContent(workosUserDir: string): ExistingUserContent {
  // The work TELOS is the single-file schema (TELOS/TELOS.md); the legacy split
  // layout (TELOS/MISSION.md, TELOS/GOALS.md) is no longer shipped or read.
  const telosPresent = fileExists(workosUserDir, "TELOS/TELOS.md");
  const identityPresent =
    fileExists(workosUserDir, "PRINCIPAL/PRINCIPAL_IDENTITY.md") ||
    fileExists(workosUserDir, "PRINCIPAL_IDENTITY.md") ||
    fileExists(workosUserDir, "DIGITAL_ASSISTANT/DA_IDENTITY.md");
  const contactsPresent = fileExists(workosUserDir, "CONTACTS.md");
  const projectsPresent = fileExists(workosUserDir, "PROJECTS.md");
  return {
    telosPresent,
    identityPresent,
    contactsPresent,
    projectsPresent,
    populated: telosPresent || identityPresent,
  };
}

// ── Settings.json hook inspection (read-only; InstallHooks does the writes) ──

export interface SettingsHookScan {
  exists: boolean;
  hookEventCount: number;
  hookEntryCount: number;
}

/**
 * Read-only count of existing hooks in a harness settings.json, so ScanConflicts
 * can report what's already wired before InstallHooks proposes a merge.
 */
export function scanSettingsHooks(settingsPath: string): SettingsHookScan {
  if (!existsSync(settingsPath)) return { exists: false, hookEventCount: 0, hookEntryCount: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
  } catch {
    return { exists: true, hookEventCount: 0, hookEntryCount: 0 };
  }
  if (typeof parsed !== "object" || parsed === null) return { exists: true, hookEventCount: 0, hookEntryCount: 0 };
  const hooks = (parsed as Record<string, unknown>).hooks;
  if (typeof hooks !== "object" || hooks === null) return { exists: true, hookEventCount: 0, hookEntryCount: 0 };
  const events = Object.keys(hooks as Record<string, unknown>);
  let entries = 0;
  // Count hook ENTRIES (each command/url), not matcher groups — one group can hold many.
  for (const ev of events) {
    const bucket = (hooks as Record<string, unknown>)[ev];
    if (!Array.isArray(bucket)) continue;
    for (const g of bucket) {
      const hs = (g as { hooks?: unknown })?.hooks;
      entries += Array.isArray(hs) ? hs.length : 0;
    }
  }
  return { exists: true, hookEventCount: events.length, hookEntryCount: entries };
}

// ════════════════════════════════════════════════════════════════════
//  Mutating helpers (used by ScaffoldUser / LinkUser / ActivateImports /
//  InstallHooks). Each is purpose-built for the bare-skill installer but
//  follows the proven logic from the legacy engine actions.ts.
// ════════════════════════════════════════════════════════════════════

import { cpSync, lstatSync, mkdirSync, readdirSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Ledger } from "./lib/ledger";

// Extended 2026-07-25 (v7.15.0 re-audit). The set stopped at .ts, so .tsx/.js/.css
// files were invisible to substitution and shipped literal {{PRINCIPAL_NAME}} tokens.
const TEMPLATE_EXTENSIONS = new Set([
  ".md", ".json", ".txt", ".ts", ".toml", ".yaml", ".yml", ".sh",
  ".tsx", ".jsx", ".js", ".css",
]);
// `.workos-backup` holds pre-install copies — never copied from, scanned or rewritten.
const SKIP_DIRS = new Set(["node_modules", ".git", "MEMORY", ".workos-backup"]);

/**
 * Test files ship in the payload (so `bun test` runs against the release) but are
 * never deployed into the live config tree: a `*.test.ts` under <configRoot> would
 * be picked up by any `bun test` run there, and tests may write fixtures next to
 * themselves. Every payload→live copier (copyMissing, OverlaySystem, InstallHooks)
 * filters through this.
 */
export function isTestFile(name: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(name);
}

/**
 * Extension of a path's BASENAME, lowercased; "" when there is none.
 *
 * Was `filePath.slice(filePath.lastIndexOf("."))`, which searches the whole path:
 * for `~/.claude/skills/Fabric/Patterns/raycast/yt` that returns
 * ".claude/skills/Fabric/Patterns/raycast/yt" — the dot in `.claude`. Harmless by
 * accident (no such key in the set, so extension-less files were skipped), but it
 * would have mis-typed any file under a dotted directory the moment the set grew.
 */
function fileExtension(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

/** Does substitution render this file? (OverlaySystem renders the same set, so an update matches a fresh install.) */
export function isTemplateFile(filePath: string): boolean {
  return TEMPLATE_EXTENSIONS.has(fileExtension(filePath));
}

/**
 * Recursive, existsSync-GUARDED copy. Copies only files/dirs absent at dst —
 * NEVER overwrites a populated target. Returns count + any failures. (Ported
 * from engine actions.ts copyMissing.) With a ledger, every new top-most path is
 * recorded as an `add` before it is created, so Rollback can remove exactly it.
 */
export function copyMissing(src: string, dst: string, ledger?: Ledger): { copied: number; failures: string[] } {
  const failures: string[] = [];
  let copied = 0;
  const walk = (s: string, d: string): void => {
    if (!existsSync(s)) return;
    const stat = lstatSync(s);
    if (stat.isFile()) {
      if (!existsSync(d)) {
        try {
          ledger?.recordAdd(d);
          mkdirSync(dirname(d), { recursive: true });
          cpSync(s, d);
          copied++;
        } catch (err) {
          failures.push(`${s} → ${d}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return;
    }
    for (const entry of readdirSync(s, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const sp = join(s, entry.name);
      const dp = join(d, entry.name);
      if (entry.isDirectory()) {
        if (!existsSync(dp)) { ledger?.recordAdd(dp, undefined, "dir"); mkdirSync(dp, { recursive: true }); }
        walk(sp, dp);
      } else if (entry.isFile() && !isTestFile(entry.name) && !existsSync(dp)) {
        try {
          ledger?.recordAdd(dp);
          cpSync(sp, dp);
          copied++;
        } catch (err) {
          failures.push(`${sp} → ${dp}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  };
  walk(src, dst);
  return { copied, failures };
}

export interface TemplateVars {
  [placeholder: string]: string;
}

/**
 * Walk a tree and replace `{{PLACEHOLDER}}` tokens in template-extension files.
 * Atomic per-file (tmp + rename). Skips node_modules/.git/WORKOS_INSTALL/MEMORY.
 * (Simplified from engine actions.ts substituteTemplates.)
 */
export interface TreeScope {
  /** Only files this returns true for are read or written (Substitute: WorkOS-owned files). */
  filter?: (filePath: string) => boolean;
  /** Back up + record each file before it is rewritten. */
  ledger?: Ledger;
}

export function substituteTree(rootDir: string, vars: TemplateVars, scope: TreeScope = {}): { scanned: number; modified: number; applied: number } {
  let scanned = 0;
  let modified = 0;
  let applied = 0;
  const entries = Object.entries(vars);
  const processFile = (filePath: string): void => {
    if (!TEMPLATE_EXTENSIONS.has(fileExtension(filePath))) return;
    if (scope.filter && !scope.filter(filePath)) return;
    scanned++;
    const before = readFileSync(filePath, "utf-8");
    let after = before;
    for (const [placeholder, value] of entries) {
      // Only substitute properly-delimited {{TOKEN}} placeholders. A caller
      // passing a bare key (e.g. "HOME") would otherwise rewrite every HOME
      // substring across settings AND source — `const HOME` became
      // `const /home/<user>` and corrupted 146 .ts files on one install
      // (public issue #1484, @docxology).
      if (!/^\{\{[A-Z0-9_]+\}\}$/.test(placeholder)) continue;
      const parts = after.split(placeholder);
      applied += parts.length - 1;
      after = parts.join(value);
    }
    if (after !== before) {
      // Preserve the original mode: writeFileSync creates the tmp at umask
      // default (0644) and renameSync replaces the inode, so without this every
      // substituted hook lost its exec bit — 10 wired hooks silently dead on a
      // fresh install (public issue #1803, @mark-219).
      const mode = statSync(filePath).mode & 0o7777;
      scope.ledger?.beforeWrite(filePath, "modify", "identity placeholders substituted");
      const tmp = filePath + ".workos.tmp";
      writeFileSync(tmp, after, { mode });
      renameSync(tmp, filePath);
      modified++;
    }
  };
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      // Never substitute into the redistribution payload: rendering the nested
      // skills/WorkOS/install/ copy bakes THIS user's identity into ~121
      // template files that must stay generic for the next install.
      // (public issue #1828, @Piroshki, root cause @DRAZY)
      if (entry.name === "install" && dir.endsWith(join("skills", "WorkOS"))) continue;
      // Nor into the installer's own Tools/ and docs: they NAME the placeholders
      // (IDENTITY_PLACEHOLDERS below), and rendering them turned the checker's
      // token list into the user's name, so it then flagged every real name.
      if (entry.name === "WorkOS" && dir.endsWith(sep + "skills")) continue;
      const child = join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) processFile(child);
    }
  };
  if (existsSync(rootDir) && lstatSync(rootDir).isFile()) processFile(rootDir);
  else walk(rootDir);
  return { scanned, modified, applied };
}

/**
 * Identity placeholders the release sanitizer emits and `substituteTree` is
 * expected to fill. Scoped deliberately: the payload legitimately contains other
 * `{{TOKEN}}` forms (Fabric pattern bodies, prose
 * about placeholders), so a blanket `{{[A-Z_]+}}` sweep is noise, not a signal.
 */
const IDENTITY_PLACEHOLDERS = [
  "{{DA_NAME}}", "{{DA_FULL_NAME}}", "{{PRINCIPAL_NAME}}", "{{PRINCIPAL_FULL_NAME}}",
  "{{WORKOS_VERSION}}",
] as const;

/**
 * Post-substitution verification: report any identity placeholder still present
 * in the installed tree.
 *
 * Why this exists (Forge finding D, 2026-07-25 v7.15.0 audit): `substituteTree`
 * has no code caller. The install is AI-driven by design — `Workflows/Setup.md`
 * step 34 instructs the agent to call it — so a skipped or mis-rooted step ships
 * a system that addresses its owner as `{{PRINCIPAL_NAME}}` with nothing failing.
 * The old engine's `runSurvivingPlaceholdersCheck` covered this and was lost when
 * `engine/actions.ts` was retired; this restores it against the current engine.
 * Verification, not mutation: the caller decides whether to re-run substitution
 * or abort.
 */
export function checkSurvivingPlaceholders(rootDir: string, scope: TreeScope = {}): {
  passed: boolean; files: Array<{ file: string; placeholder: string; count: number }>; total: number;
} {
  const files: Array<{ file: string; placeholder: string; count: number }> = [];
  let total = 0;
  const processFile = (filePath: string): void => {
    if (!TEMPLATE_EXTENSIONS.has(fileExtension(filePath))) return;
    if (scope.filter && !scope.filter(filePath)) return;
    let src: string;
    try { src = readFileSync(filePath, "utf-8"); } catch { return; }
    for (const placeholder of IDENTITY_PLACEHOLDERS) {
      const count = src.split(placeholder).length - 1;
      if (count > 0) { files.push({ file: filePath, placeholder, count }); total += count; }
    }
  };
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name === "WorkOS" && dir.endsWith(sep + "skills")) continue; // same scope as substituteTree
      const child = join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) processFile(child);
    }
  };
  if (existsSync(rootDir) && lstatSync(rootDir).isFile()) processFile(rootDir);
  else walk(rootDir);
  return { passed: total === 0, files, total };
}

/**
 * Establish the system/user separation contract: the live `<configRoot>/WORKOS/USER`
 * becomes a SYMLINK to `<configDir>/USER` (the private user-data home). Copies any
 * live USER content into the data home first (existsSync-guarded), then replaces
 * the live dir with a symlink. Idempotent — a correct symlink is left untouched.
 * EXDEV (cross-filesystem) rename falls back to cp + rm. (Ported from engine.)
 */
/** Byte-compare two files; treats unreadable as "differs" (conservative). */
function filesDiffer(a: string, b: string): boolean {
  try {
    return !readFileSync(a).equals(readFileSync(b));
  } catch {
    return true;
  }
}

/**
 * Merge `src` into `dst` with LIVE-WINS semantics for the USER migration: a
 * missing dst file is copied; a byte-identical one is skipped; a DIFFERING one
 * is overwritten with src AFTER the displaced dst file is preserved aside as
 * `<file>.replaced-<stamp>`. Lossless in every direction — nothing is removed
 * without a recoverable copy. Symlinked entries are skipped (Dirent semantics).
 */
function mergeTree(src: string, dst: string, stamp: string): { copied: number; overwritten: number; preserved: number; failures: string[] } {
  let copied = 0;
  let overwritten = 0;
  let preserved = 0;
  const failures: string[] = [];
  const walk = (s: string, d: string): void => {
    if (!existsSync(s)) return;
    if (lstatSync(s).isFile()) {
      if (!existsSync(d)) {
        try { mkdirSync(dirname(d), { recursive: true }); cpSync(s, d); copied++; }
        catch (err) { failures.push(`${s} → ${d}: ${err instanceof Error ? err.message : String(err)}`); }
      } else if (filesDiffer(s, d)) {
        try { cpSync(d, `${d}.replaced-${stamp}`); cpSync(s, d); overwritten++; preserved++; }
        catch (err) { failures.push(`${s} → ${d}: ${err instanceof Error ? err.message : String(err)}`); }
      }
      return;
    }
    for (const entry of readdirSync(s, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const sp = join(s, entry.name);
      const dp = join(d, entry.name);
      if (entry.isDirectory()) { if (!existsSync(dp)) mkdirSync(dp, { recursive: true }); walk(sp, dp); }
      else if (entry.isFile()) walk(sp, dp);
    }
  };
  walk(src, dst);
  return { copied, overwritten, preserved, failures };
}

export function setupUserSeparation(
  configRoot: string,
  configDir: string,
): { action: "already-linked" | "linked" | "scaffolded-linked" | "link-repair-failed"; target: string; copied: number; overwritten?: number; preserved?: number; backup?: string; error?: string } {
  const liveUserDir = join(configRoot, "WORKOS", "USER");
  const dataUserDir = join(configDir, "USER");

  // Same path on both sides (configDir resolves inside configRoot) — nothing to
  // separate; the rename-aside branch below would EEXIST on its own symlink and
  // strand the backup tree. Public issue #1694, @dissembler21-png.
  if (resolve(liveUserDir) === resolve(dataUserDir)) {
    return { action: "already-linked", target: dataUserDir, copied: 0 };
  }

  // Branch (a): inspect any symlink occupying liveUserDir. lstatSync does NOT
  // follow the link, so it sees a DANGLING link (target moved, deleted, or
  // restored from backup) that existsSync — which follows — reports as absent.
  // Without this, a dangling link fell through every branch to symlinkSync on an
  // occupied path, EEXIST'd, and returned a success-shaped "scaffolded-linked"
  // action with the error buried in it. (Forge cross-vendor audit 2026-08-11, [C])
  const liveLstat = lstatSync(liveUserDir, { throwIfNoEntry: false });
  if (liveLstat?.isSymbolicLink()) {
    let dest: string | null = null;
    try { dest = readlinkSync(liveUserDir); } catch { /* unreadable link → treat as stale */ }
    if (dest === dataUserDir && existsSync(liveUserDir)) {
      // Correct link, target present → genuine no-op.
      return { action: "already-linked", target: dataUserDir, copied: 0 };
    }
    // Wrong target, or dangling (target missing) → remove the stale link so the
    // rebuild branches below recreate it. Unlinking a symlink never touches the
    // target's contents.
    try {
      unlinkSync(liveUserDir);
    } catch (err) {
      return { action: "link-repair-failed", target: dataUserDir, copied: 0, error: `could not remove stale/dangling USER symlink at ${liveUserDir}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  mkdirSync(dataUserDir, { recursive: true });
  let copied = 0;

  // Branch (b): live USER is a real dir → migrate into the data home LOSSLESSLY,
  // then symlink. We RENAME the live dir aside (never rm) so the user's real tree
  // ALWAYS survives, then merge it into the data home with live-wins so real
  // content beats any template stub ScaffoldUser placed first. The backup is
  // retained and reported; recovery is always possible, including if the symlink
  // step itself fails. This fixes the prior copyMissing-then-rm data-loss path
  // where a divergent dest stub was kept and the user's real file destroyed.
  if (existsSync(liveUserDir) && lstatSync(liveUserDir).isDirectory()) {
    const stamp = String(Date.now());
    const backupDir = `${liveUserDir}.pre-link-backup-${stamp}`;
    try {
      renameSync(liveUserDir, backupDir);
    } catch (err) {
      return { action: "linked", target: dataUserDir, copied: 0, error: `could not move live USER aside before symlink: ${err instanceof Error ? err.message : String(err)}` };
    }
    const merged = mergeTree(backupDir, dataUserDir, stamp);
    copied = merged.copied;
    try {
      mkdirSync(dirname(liveUserDir), { recursive: true });
      // public issue #1730, @umair-a11y — "junction" lets Windows link a dir without
      // elevation; the arg is ignored on POSIX.
      symlinkSync(dataUserDir, liveUserDir, "junction");
      return { action: "linked", target: dataUserDir, copied, overwritten: merged.overwritten, preserved: merged.preserved, backup: backupDir };
    } catch (err) {
      return { action: "linked", target: dataUserDir, copied, overwritten: merged.overwritten, preserved: merged.preserved, backup: backupDir, error: `symlink creation failed (live USER preserved at ${backupDir}): ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // Branch (c): fresh install — scaffold the data home (if empty) + symlink.
  try {
    mkdirSync(dirname(liveUserDir), { recursive: true });
    // public issue #1730, @umair-a11y — see junction note above.
    symlinkSync(dataUserDir, liveUserDir, "junction");
    return { action: "scaffolded-linked", target: dataUserDir, copied };
  } catch (err) {
    return { action: "scaffolded-linked", target: dataUserDir, copied, error: `symlink creation failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Validate the symlink contract: `<configRoot>/WORKOS/USER` is a symlink → `<configDir>/USER`.
 * (Ported from engine validate.ts runSymlinkContractCheck.)
 */
export function checkSymlinkContract(configRoot: string, configDir: string): { passed: boolean; detail: string } {
  const liveUserDir = join(configRoot, "WORKOS", "USER");
  const expected = join(configDir, "USER");
  if (!existsSync(liveUserDir)) return { passed: false, detail: `missing: ${liveUserDir}` };
  const st = lstatSync(liveUserDir);
  if (!st.isSymbolicLink()) return { passed: false, detail: `${liveUserDir} is not a symlink (system/user separation broken)` };
  let target: string;
  try {
    target = readlinkSync(liveUserDir);
  } catch (err) {
    return { passed: false, detail: `readlink failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (target !== expected) return { passed: false, detail: `symlink points to ${target}, expected ${expected}` };
  return { passed: true, detail: `${liveUserDir} → ${expected}` };
}

// ── Hooks merge (InstallHooks core — the one genuinely-new piece) ──

type HookEntry = { type?: string; command?: string; url?: string; [k: string]: unknown };
type MatcherGroup = { matcher?: string; hooks?: HookEntry[]; [k: string]: unknown };
type HooksMap = Record<string, MatcherGroup[]>;

/**
 * Normalize a hook command for dedup: collapse the harness/WorkOS path-var forms to
 * a single canonical token and squeeze whitespace, so the same hook expressed as
 * `${WORKOS_DIR}/x`, `$WORKOS_DIR/x`, or `~/.claude/x` dedupes to one.
 */
function normalizeCommand(cmd: string): string {
  return cmd
    .replace(/\$\{?WORKOS_DIR\}?|\$\{?CLAUDE_PROJECT_DIR\}?|\$\{?CLAUDE_PLUGIN_ROOT\}?|~\/\.claude|\$HOME\/\.claude|\$\{HOME\}\/\.claude/g, "§ROOT§")
    .replace(/\s+/g, " ")
    .trim();
}

/** Identity key for a hook entry: http → url, else normalized command. */
function hookKey(h: HookEntry): string {
  if (h.type === "http" && h.url) return `http:${h.url}`;
  if (h.command) return `cmd:${normalizeCommand(h.command)}`;
  return `raw:${JSON.stringify(h)}`;
}

/**
 * Additively merge `incoming` hooks into `existing` settings.hooks, per matcher
 * bucket, idempotent by normalized-command (and url for http). NEVER removes or
 * reorders a foreign entry. Returns the merged map + counts. Pure (no I/O).
 */
export function mergeHooks(existing: HooksMap, incoming: HooksMap): { merged: HooksMap; added: number; skipped: number } {
  // Deep-clone existing so we never mutate the caller's object.
  const merged: HooksMap = JSON.parse(JSON.stringify(existing ?? {}));
  let added = 0;
  let skipped = 0;

  for (const [event, incomingGroups] of Object.entries(incoming ?? {})) {
    if (!Array.isArray(merged[event])) merged[event] = [];
    const eventBucket = merged[event];

    for (const inGroup of incomingGroups) {
      const matcher = inGroup.matcher ?? "";
      const inHooks = Array.isArray(inGroup.hooks) ? inGroup.hooks : [];
      // Find a same-matcher group already present.
      let target = eventBucket.find((g) => (g.matcher ?? "") === matcher);
      if (!target) {
        // New matcher bucket — append a fresh group, then fill it (counts each hook as added).
        target = { matcher, hooks: [] };
        eventBucket.push(target);
      }
      if (!Array.isArray(target.hooks)) target.hooks = [];
      const present = new Set(target.hooks.map(hookKey));
      for (const h of inHooks) {
        const key = hookKey(h);
        if (present.has(key)) {
          skipped++;
        } else {
          target.hooks.push(h);
          present.add(key);
          added++;
        }
      }
    }
  }
  return { merged, added, skipped };
}

/** `~/.claude`, `$HOME/.claude` or `${HOME}/.claude` as a whole path token in a shell command. */
const HOME_ROOT_TOKEN = /(^|[\s"'`=;&|(])(?:~|\$HOME|\$\{HOME\})\/\.claude(?=\/|$|[\s"'`;&|)])/g;

/** `root` as a shell word: bare when it is plain, single-quoted when it holds anything a shell would split or expand. */
function shellRoot(root: string): string {
  return /^[A-Za-z0-9_./+:@%-]+$/.test(root) ? root : `'${root.replace(/'/g, `'\\''`)}'`;
}

/**
 * Point hook commands at the real config root. hooks.json names the root `$HOME/.claude`, which is
 * right only when the config root IS `$HOME/.claude`. On a relocated root (docker-sandbox:
 * `$WORKOS_HOME/.claude`, or a repo mounted at the same path as on the host) `$HOME/.claude` is
 * Claude Code's own config dir with no WorkOS in it, so every hook fails with "file not found"
 * unless something links the two. `env.WORKOS_DIR` and the statusline already use the absolute root;
 * this makes hooks match. Callers pass only WorkOS's own registrations, never the user's. Pure.
 */
export function rebaseHookCommands(hooks: HooksMap, configRoot: string): { hooks: HooksMap; rebased: number } {
  const out: HooksMap = JSON.parse(JSON.stringify(hooks ?? {}));
  const root = shellRoot(configRoot.replace(/\/+$/, ""));
  let rebased = 0;
  for (const groups of Object.values(out)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) for (const h of Array.isArray(g.hooks) ? g.hooks : []) {
      if (typeof h.command !== "string") continue;
      const next = h.command.replace(HOME_ROOT_TOKEN, (_m, pre: string) => `${pre}${root}`);
      if (next !== h.command) { h.command = next; rebased++; }
    }
  }
  return { hooks: out, rebased };
}

/**
 * Rewrite, in place in a copy, the existing registrations that are WorkOS's own (their normalized
 * command equals one hooks.json ships) onto the real root, so an install made before hooks were
 * rebased stops pointing at `$HOME/.claude`. Any other entry is left exactly as it is. Pure.
 */
export function rebaseOwnHooks(existing: HooksMap, shipped: HooksMap, configRoot: string): { hooks: HooksMap; rebased: number } {
  const own = new Set<string>();
  for (const groups of Object.values(shipped ?? {})) for (const g of Array.isArray(groups) ? groups : []) {
    for (const h of Array.isArray(g.hooks) ? g.hooks : []) if (typeof h.command === "string") own.add(normalizeCommand(h.command));
  }
  const out: HooksMap = JSON.parse(JSON.stringify(existing ?? {}));
  let rebased = 0;
  for (const groups of Object.values(out)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) for (const h of Array.isArray(g.hooks) ? g.hooks : []) {
      if (typeof h.command !== "string" || !own.has(normalizeCommand(h.command))) continue;
      const r = rebaseHookCommands({ x: [{ hooks: [h] }] }, configRoot);
      if (r.rebased) { h.command = r.hooks.x[0].hooks![0].command; rebased++; }
    }
  }
  return { hooks: out, rebased };
}

/** A retired hook: its file name, or the file plus the events whose registration alone is retired (the hook still runs elsewhere). */
export type RetiredHook = string | { file: string; events?: string[] };

/**
 * Remove the registrations of hooks WorkOS no longer ships (`install/hooks/retired.json`).
 * Only an entry whose command runs `<root>/hooks/<file>` for a retired file is removed, where
 * <root> is a config-root form normalizeCommand knows or the literal `configRoot`, and, for an
 * entry with `events`, only under those events; any other entry, foreign or WorkOS, is kept as
 * is. A matcher group left with no hooks is dropped, and an event left with no groups is
 * dropped. Pure (no I/O).
 */
export function retireHooks(existing: HooksMap, retiredHooks: RetiredHook[], configRoot?: string): { merged: HooksMap; removed: string[] } {
  const merged: HooksMap = JSON.parse(JSON.stringify(existing ?? {}));
  const removed: string[] = [];
  if (retiredHooks.length === 0) return { merged, removed };
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const roots = ["§ROOT§", ...(configRoot ? [configRoot.replace(/\/+$/, "")] : [])].map(esc).join("|");
  const entries = retiredHooks.map((r) => (typeof r === "string" ? { file: r } : r));
  const reFor = (list: typeof entries) => list.length === 0 ? null
    : new RegExp(`(?:^|[\\s"'])(?:${roots})/hooks/(?:${list.map((r) => esc(r.file)).join("|")})(?=$|[\\s"';&|])`);
  for (const [event, groups] of Object.entries(merged)) {
    if (!Array.isArray(groups)) continue;
    const re = reFor(entries.filter((r) => !r.events || r.events.includes(event)));
    if (!re) continue;
    const kept: MatcherGroup[] = [];
    for (const g of groups) {
      if (!Array.isArray(g.hooks)) { kept.push(g); continue; }
      const before = g.hooks.length;
      g.hooks = g.hooks.filter((h) => {
        const hit = typeof h.command === "string" && re.test(normalizeCommand(h.command));
        if (hit) removed.push(`${event}[${g.matcher ?? ""}]: ${h.command}`);
        return !hit;
      });
      if (g.hooks.length > 0 || before === 0) kept.push(g);
    }
    if (kept.length > 0) merged[event] = kept; else delete merged[event];
  }
  return { merged, removed };
}

/**
 * Uncomment the identity `@`-imports in a CLAUDE.md, each guarded by existsSync
 * of its symlink-resolved target under configRoot. Lines shipped as
 * `<!-- @WORKOS/USER/... -->` are activated to `@WORKOS/USER/...` only when the target
 * resolves. Returns which imports were activated vs left commented.
 */
export function activateImports(claudeMdPath: string, configRoot: string): { activated: string[]; skipped: string[] } {
  const activated: string[] = [];
  const skipped: string[] = [];
  if (!existsSync(claudeMdPath)) return { activated, skipped };
  const lines = readFileSync(claudeMdPath, "utf-8").split("\n");
  // Two dormant-import conventions: the public CLAUDE.md ships `# @WORKOS/USER/...`
  // (hash-prefixed so the @ isn't at line-start and Claude Code skips it); the
  // older form is `<!-- @WORKOS/USER/... -->`. Activation strips the prefix so the
  // import sits at line-start and resolves.
  const commented = /^\s*#\s+(@[\w./-]+)\s*$|^\s*<!--\s*(@[\w./-]+)\s*-->\s*$/;
  const out = lines.map((line) => {
    const m = line.match(commented);
    if (!m) return line;
    const importPath = m[1] || m[2]; // e.g. @WORKOS/USER/TELOS/PRINCIPAL_TELOS.md
    if (importPath === SYSTEM_PROMPT_IMPORT) return line; // explicit opt-in only — setSystemPromptImport()
    const rel = importPath.replace(/^@/, "");
    if (existsSync(join(configRoot, rel))) {
      activated.push(importPath);
      return importPath;
    }
    skipped.push(importPath);
    return line;
  });
  if (activated.length > 0) writeFileSync(claudeMdPath, out.join("\n"));
  return { activated, skipped };
}

/**
 * The constitution as a CLAUDE.md import — the sandbox route. docker-sandbox starts
 * plain `claude`, so the `workos` launcher's --append-system-prompt-file never
 * runs there; an active top-level import gives every session the system prompt
 * as context instead, and the launcher skips its own copy when it sees one.
 * Never activated by activateImports(); only by an explicit opt-in.
 */
export const SYSTEM_PROMPT_IMPORT = "@WORKOS/CONSTITUTION.md";

/**
 * Turn the system-prompt import on (uncomment the shipped `# @...` placeholder,
 * or insert it after the ARCHITECTURE_SUMMARY import when an older CLAUDE.md
 * has none) or off (comment it back to the placeholder). Idempotent; writes
 * only when `apply` and something changed.
 */
export function setSystemPromptImport(
  claudeMdPath: string,
  on: boolean,
  apply: boolean,
): { changed: boolean; action: "activated" | "inserted" | "deactivated" | "none"; active: boolean } {
  const lines = readFileSync(claudeMdPath, "utf-8").split("\n");
  const active = (l: string) => l.trim() === SYSTEM_PROMPT_IMPORT;
  // The 2.0.x name of the same import: an active one is carried across, a dormant one reused.
  const legacy = "@WORKOS/WORKOS_SYSTEM_PROMPT.md";
  const dormant = (l: string) => /^\s*(#\s+|<!--\s*)@WORKOS\/(CONSTITUTION|WORKOS_SYSTEM_PROMPT)\.md\s*(-->)?\s*$/.test(l);
  let action: "activated" | "inserted" | "deactivated" | "none" = "none";
  let out = lines.map((l) => (l.trim() === legacy ? SYSTEM_PROMPT_IMPORT : l));
  if (out.some((l, i) => l !== lines[i])) action = "activated";
  if (on && !out.some(active)) {
    const i = out.findIndex(dormant);
    if (i >= 0) {
      out = out.map((l, j) => (j === i ? SYSTEM_PROMPT_IMPORT : l));
      action = "activated";
    } else {
      const anchor = out.findIndex((l) => l.trim() === "@WORKOS/DOCUMENTATION/ARCHITECTURE_SUMMARY.md");
      const at = anchor >= 0 ? anchor + 1 : out.length;
      out = [...out.slice(0, at), SYSTEM_PROMPT_IMPORT, ...out.slice(at)];
      action = "inserted";
    }
  } else if (!on && out.some(active)) {
    out = out.map((l) => (active(l) ? `# ${SYSTEM_PROMPT_IMPORT}` : l));
    action = "deactivated";
  }
  const changed = action !== "none";
  if (changed && apply) writeFileSync(claudeMdPath, out.join("\n"));
  return { changed, action, active: out.some(active) };
}

export { resolve };
