#!/usr/bin/env bun
/**
 * @version 1.0.10
 * Doctor — WorkOS capability prober and manifest writer.
 *
 * Probes the external tools that WorkOS doctrine depends on (browser
 * verification, shell binaries) plus core wiring, and writes an advisory capability manifest. Born from community
 * feedback (WorkOS discussion #1461): capabilities that are assumed but
 * never verified degrade silently; anything dormant at rest is invisible
 * to change-scoped checks.
 *
 * Design contract (RedTeam-derived, 2026-07-12):
 *   - The manifest is a TTL'd advisory CACHE, never truth. Readers treat it
 *     as untrusted input; doctrine-critical gates re-verify live.
 *   - Five states: live | broken | declined | stale | off. Declined is first-class
 *     and permanently silent — opted-out is not a defect. Off is an OPTIONAL
 *     capability with no local configuration (e.g. no JIRA_URL): not a defect
 *     either, and re-probed every run so it turns on once configured.
 *   - No scores, no percentages. Diagnostic register only.
 *   - Never install-fatal: default run always exits 0, every probe is
 *     timeout-bounded, network probes are opt-in (--network) and only fire
 *     for capabilities the user has configured.
 *   - Tamper-evident: manifest carries a salted integrity hash (salt is a
 *     separate 0600 file). Detects casual/model edits, not a determined
 *     local attacker.
 *
 * Usage:
 *   bun Doctor.ts                  # probe (offline checks), table output
 *   bun Doctor.ts --network        # include network probes for configured caps
 *   bun Doctor.ts --json           # machine-readable
 *   bun Doctor.ts --no-network     # explicit offline (default is offline)
 *   bun Doctor.ts decline <cap>    # mark capability declined (silent forever)
 *   bun Doctor.ts enable <cap>     # undo a decline
 *   bun Doctor.ts ack              # acknowledge current broken set (statusline delta)
 *   bun Doctor.ts --statusline     # one glyph if NEW regression since ack, else empty
 *   bun Doctor.ts --verify         # integrity-check the manifest (exit 2 on tamper)
 *   bun Doctor.ts --reclaim        # merge + retire shadow-$HOME trees (public issue #1485)
 *   bun Doctor.ts --hooks          # per-hook interpreter resolution (public issue #1600)
 *   bun Doctor.ts --reconcile      # hooks on disk vs registered (hooks/retired.json ignored)
 *
 * 1.0.10 (ported from upstream 8.761.0, minus the capabilities WorkOS lacks): binaries
 * are run with --version under a timeout; the shadow-$HOME search is bounded to known roots;
 * a check that could not finish fails closed (broken, "UNKNOWN") and is never a pass.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync, readdirSync, statSync } from 'fs';
import { join, basename, delimiter } from 'path';
import { createHash, randomBytes } from 'crypto';
import { homedir } from "node:os";
import { jiraGet } from './lib/work-context';
import { NPM_DEPS, isInstalled } from './lib/optional-dep';
import { getClaudeDir, getWorkosDir } from './Paths';

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
// Same resolver as the hooks, so Doctor inspects the tree they write to. The old local rule let
// WORKOS_DIR (set in every session by the settings template) outrank CLAUDE_CONFIG_DIR, so an
// isolated install's Doctor looked at ~/.claude/WORKOS while its hooks wrote elsewhere.
const CONFIG_ROOT = getClaudeDir();
const WORKOS_DIR = getWorkosDir();
const STATE_DIR = join(WORKOS_DIR, 'MEMORY', 'STATE');
const MANIFEST = join(STATE_DIR, 'capabilities.json');
const SALT_FILE = join(STATE_DIR, '.capabilities-salt');
const HEARTBEAT = join(STATE_DIR, 'doctor-heartbeat.json');
const PROBE_TIMEOUT_MS = 15_000;

type CapState = 'live' | 'broken' | 'declined' | 'stale' | 'off';

interface CapResult {
  state: CapState;
  checkedAt: string;      // ISO timestamp of last real probe
  ttlHours: number;       // readers treat entries older than this as stale
  detail: string;         // one-line human diagnosis
  fixCmd: string | null;  // copy-paste remediation, null when live/declined
  probeClass: 'offline' | 'network';
}

interface Manifest {
  version: 1;
  updatedAt: string;
  note: string;
  capabilities: Record<string, CapResult>;
  ackedBroken: string[];  // broken set acknowledged via `ack` (statusline delta base)
  integrity?: string;
}

// A probe may name its own remediation when the cause it found needs a different fix from the
// CapSpec's static one. Absent: the CapSpec fixCmd applies.
// ported from upstream Doctor 1.0.10 (public PR #2053, @hjbrandt)
interface ProbeResult {
  ok: boolean;
  detail: string;
  fixCmd?: string;
}

interface CapSpec {
  id: string;
  title: string;
  powers: string;
  ttlHours: number;
  // Returns null when the capability has no local configuration at all —
  // network probing it would be pre-consent egress (never allowed).
  configured: () => boolean;
  // Optional capabilities report 'off' (not 'broken') when unconfigured.
  optional?: boolean;
  // Detail line for the 'off' state (default: 'not configured (optional)').
  offDetail?: () => string;
  probeOffline: () => Promise<ProbeResult>;
  probeNetwork?: () => Promise<ProbeResult>;
  fixCmd: string;
}

// ── helpers ──────────────────────────────────────────────────────────────────

async function run(cmd: string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<{ code: number; out: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' });
    // Race the read: a killed child's grandchildren can inherit the stdout pipe
    // and hold it open past the kill, so awaiting stream EOF alone can hang.
    return await Promise.race([
      (async () => {
        const out = await new Response(proc.stdout).text();
        const code = await proc.exited;
        return { code, out: out.trim() };
      })(),
      new Promise<{ code: number; out: string }>(resolve =>
        setTimeout(() => { try { proc.kill(9); } catch {} resolve({ code: 124, out: '' }); }, timeoutMs)),
    ]);
  } catch {
    return { code: 127, out: '' };
  }
}

function which(bin: string): boolean {
  return whichPath(bin) !== null;
}

/**
 * Like which(), but returns the resolved path instead of a boolean — callers
 * such as chromeBinary() feed the result into detail strings that split on
 * '/', so the fallback must yield a real path (public PR #1567, @vibecrypto).
 */
function whichPath(bin: string): string | null {
  const paths = (process.env.PATH || '').split(delimiter);
  for (const p of paths) {
    if (p && existsSync(join(p, bin))) return join(p, bin);
  }
  return null;
}

/**
 * Probe whether a binary on PATH actually works: runs `bin --version` (or custom
 * versionArgs) under a 3 s timeout. ok only if it runs and exits 0. Separates a
 * wedged binary (timeout) from an installed-but-not-runnable one (non-zero exit),
 * and flags a date-versioned tool that has rotted (yt-dlp against YouTube).
 * Absence returns at once without spawning.
 * ported from upstream Doctor 1.0.10 (public issue #2066, @BS-WS04)
 */
async function probeLive(opts: {
  bin: string;
  versionArgs?: string[];
  staleAfterDays?: number;
}): Promise<ProbeResult> {
  const { bin, versionArgs = ['--version'], staleAfterDays } = opts;
  if (!which(bin)) return { ok: false, detail: `${bin} not on PATH` };

  const { code, out } = await run([bin, ...versionArgs], 3000);
  if (code === 124) {
    return { ok: false, detail: `${bin} on PATH but \`${bin} ${versionArgs.join(' ')}\` timed out — the binary is wedged` };
  }
  if (code !== 0) {
    return { ok: false, detail: `${bin} on PATH but \`${bin} ${versionArgs.join(' ')}\` exited ${code} — installed and not runnable` };
  }

  const version = (out.split('\n')[0] || '').trim() || 'version unreported';
  if (staleAfterDays) {
    const m = version.match(/(\d{4})\.(\d{2})\.(\d{2})/);
    if (m) {
      const ageDays = Math.floor((Date.now() - Date.UTC(+m[1], +m[2] - 1, +m[3])) / 86400000);
      if (ageDays > staleAfterDays) {
        return { ok: false, detail: `${bin} runs but is ${ageDays} days old (${version}) — date-versioned tools rot against the services they scrape` };
      }
      return { ok: true, detail: `${bin} runs (${version}, ${ageDays}d old)` };
    }
  }
  return { ok: true, detail: `${bin} runs (${version})` };
}

// ── shadow-$HOME trees (public issue #1485, @vanvonlj; class: #1404/#1451) ───
// Pre-#1451 installs interpolated the literal string "$HOME" into paths, so
// every project directory a session ran in grew a `$HOME/.claude/WORKOS/MEMORY`
// shadow tree. #1451 stopped NEW ones; the accumulated ones persist after
// upgrade, holding real ratings/learning/observability data that is valid,
// complete, and invisible to MemoryRetriever. Nothing else ever notices.

const RECLAIM_BACKUP_DIR = join(STATE_DIR, 'reclaimed-shadow-backups');

// macOS gates these per-app behind a consent prompt, so a diagnostic walking $HOME crossed
// every one of them. Only meaningful on darwin: on Linux (the WorkOS sandbox) ~/Documents
// is an ordinary directory and may well hold a project.
const TCC_PROTECTED = process.platform === 'darwin'
  ? ['Desktop', 'Documents', 'Downloads', 'Movies', 'Pictures', 'Music']
  : [];

// Conventional code roots. Shadow trees are born where sessions run, which is
// inside project directories.
const CONVENTIONAL_ROOTS = ['Projects', 'LocalProjects', 'code', 'Developer', 'src'];

/**
 * `~`-rooted paths named by the principal's own project registry (the backticked
 * path spans in USER/PROJECTS.md). Only real directories under $HOME are searchable.
 */
function registryRoots(): string[] {
  const registry = join(WORKOS_DIR, 'USER', 'PROJECTS.md');
  if (!existsSync(registry)) return [];
  let text = '';
  try { text = readFileSync(registry, 'utf8'); } catch { return []; }
  const out: string[] = [];
  for (const m of text.matchAll(/`(~\/[^`]+)`/g)) {
    const expanded = join(HOME, m[1].slice(2)).replace(/\/+$/, '');
    if (!expanded.startsWith(HOME + '/')) continue;
    try { if (statSync(expanded).isDirectory()) out.push(expanded); } catch {}
  }
  return out;
}

/**
 * The bounded search set: config root + conventional code dirs + registry paths,
 * minus anything under a TCC-protected folder. Never $HOME as a whole.
 *
 * ported from upstream Doctor 1.0.10 (public PR #1884, @abseg), registry source
 * adapted to WorkOS (USER/PROJECTS.md) and the TCC skip limited to darwin.
 */
function shadowSearchRoots(): { roots: string[]; skipped: string[] } {
  const candidates = [
    CONFIG_ROOT,
    ...CONVENTIONAL_ROOTS.map(d => join(HOME, d)),
    ...registryRoots(),
  ];
  const roots: string[] = [];
  const skipped: string[] = [];
  for (const c of candidates) {
    const path = c.replace(/\/+$/, '');
    const rel = path === HOME ? '' : path.startsWith(HOME + '/') ? path.slice(HOME.length + 1) : path;
    if (TCC_PROTECTED.includes(rel.split('/')[0])) { if (!skipped.includes(path)) skipped.push(path); continue; }
    if (!existsSync(path)) continue;
    // Drop exact duplicates and any root already covered by an ancestor root.
    if (roots.some(r => path === r || path.startsWith(r + '/'))) continue;
    // A new root may itself be the ancestor of ones already collected.
    for (let i = roots.length - 1; i >= 0; i--) if (roots[i].startsWith(path + '/')) roots.splice(i, 1);
    roots.push(path);
  }
  return { roots, skipped };
}

let reportedSkippedRoots = false;

/** Search result that says whether the scan finished; incomplete is unknown, never "none found". */
async function searchShadowHomeDirs(): Promise<{ found: string[]; incomplete: string[] }> {
  // `find` for guaranteed availability; prune heavy/irrelevant dirs and our
  // own reclaim backups (which contain moved '$HOME' dirs by construction —
  // without the prune every past reclaim would re-trigger detection forever).
  const { roots, skipped } = shadowSearchRoots();
  if (skipped.length && !reportedSkippedRoots) {
    reportedSkippedRoots = true;
    console.error(
      `doctor: skipped ${skipped.length} search root(s) under macOS-protected folders (${skipped.join(', ')}) — ` +
      `scanning them would prompt for privacy access. To check them yourself:\n` +
      `  find ${skipped.map(s => `"${s}"`).join(' ')} -maxdepth 6 -type d -name '$HOME' -print`,
    );
  }
  const found = new Set<string>();
  const incomplete: string[] = [];
  for (const root of roots) {
    const r = await run([
      'find', root, '-maxdepth', '6',
      '(', '-name', 'node_modules', '-o', '-name', '.git', '-o', '-name', 'Library', '-o', '-path', RECLAIM_BACKUP_DIR, ')', '-prune',
      '-o', '-type', 'd', '-name', '$HOME', '-print',
    ], 60_000);
    // Any unsuccessful exit (124 timed out, 127 could not spawn, 1 unreadable
    // subtree, 2 bad invocation, a signal) means the root was not fully searched,
    // so it is unknown, never "none found".
    if (r.code !== 0) incomplete.push(root);
    for (const line of r.out.split('\n')) if (line) found.add(line);
  }
  return { found: [...found], incomplete };
}

// Disposable state — never worth merging (issue #1485's cache list).
function isDisposable(rel: string): boolean {
  const base = rel.split('/').pop() || '';
  return /-cache\./.test(base) || base === 'instruction-hashes.json' || base === 'last-response.txt' || rel.includes('/CACHE/');
}

function* walkFiles(dir: string, prefix = ''): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* walkFiles(join(dir, entry.name), rel);
    else if (entry.isFile()) yield rel;
  }
}

function countShadowMemoryFiles(shadows: string[]): number {
  let n = 0;
  for (const s of shadows) {
    const mem = join(s, '.claude', 'WORKOS', 'MEMORY');
    if (!existsSync(mem)) continue;
    for (const rel of walkFiles(mem)) if (!isDisposable(rel)) n++;
  }
  return n;
}

function mergeJsonl(destPath: string, shadowPath: string): { added: number } {
  const destLines = existsSync(destPath)
    ? readFileSync(destPath, 'utf8').split('\n').filter(Boolean) : [];
  const seen = new Set(destLines);
  const fresh = readFileSync(shadowPath, 'utf8').split('\n').filter(Boolean)
    .filter(l => !seen.has(l));
  if (!fresh.length) return { added: 0 };
  const merged = [...destLines, ...fresh];
  // Sort by timestamp only when EVERY line parses with one — otherwise keep
  // append order (jsonl here is append-only; a half-sorted file lies).
  const ts = (l: string): number | null => {
    try { const o = JSON.parse(l); const t = o.timestamp ?? o.ts; const n = Date.parse(t); return Number.isFinite(n) ? n : null; }
    catch { return null; }
  };
  const stamps = merged.map(ts);
  if (stamps.every(s => s !== null)) {
    merged.sort((a, b) => (ts(a) as number) - (ts(b) as number));
  }
  mkdirSync(join(destPath, '..'), { recursive: true });
  writeFileSync(destPath, merged.join('\n') + '\n');
  return { added: fresh.length };
}

async function reclaimShadows(): Promise<void> {
  const { found: shadows, incomplete } = await searchShadowHomeDirs();
  if (incomplete.length) {
    console.log(`warning: the shadow-$HOME search did not finish under ${incomplete.join(', ')} — trees there may exist and are not reclaimed by this run.`);
  }
  if (!shadows.length) { console.log(incomplete.length ? 'no shadow-$HOME trees found in the parts that were searched.' : 'no shadow-$HOME trees found — nothing to reclaim.'); return; }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let mergedLines = 0, copiedFiles = 0, skippedDisposable = 0;
  const { renameSync, cpSync } = await import('fs');
  for (let i = 0; i < shadows.length; i++) {
    const shadow = shadows[i];
    const mem = join(shadow, '.claude', 'WORKOS', 'MEMORY');
    if (existsSync(mem)) {
      for (const rel of walkFiles(mem)) {
        if (isDisposable(rel)) { skippedDisposable++; continue; }
        const src = join(mem, rel);
        const dest = join(WORKOS_DIR, 'MEMORY', rel);
        if (rel.endsWith('.jsonl')) {
          mergedLines += mergeJsonl(dest, src).added;
        } else if (!existsSync(dest)) {
          mkdirSync(join(dest, '..'), { recursive: true });
          cpSync(src, dest);
          copiedFiles++;
        }
        // non-jsonl with an existing destination: destination wins, shadow copy
        // survives in the backup below.
      }
    }
    // Backup IS the removal: move the whole shadow tree out of the live
    // filesystem into a timestamped backup under STATE (pruned from future
    // scans). Nothing is deleted.
    const backupTarget = join(RECLAIM_BACKUP_DIR, stamp, String(i));
    mkdirSync(backupTarget, { recursive: true });
    try {
      renameSync(shadow, join(backupTarget, '$HOME'));
    } catch {
      cpSync(shadow, join(backupTarget, '$HOME'), { recursive: true });
      const { rmSync } = await import('fs');
      rmSync(shadow, { recursive: true, force: true });
    }
    console.log(`reclaimed: ${shadow} → ${backupTarget}`);
  }
  console.log(`done: ${shadows.length} shadow tree(s) retired · ${mergedLines} jsonl line(s) merged · ${copiedFiles} artefact(s) copied · ${skippedDisposable} disposable file(s) dropped. Backup: ${join(RECLAIM_BACKUP_DIR, stamp)}`);
}

function chromeBinary(): string | null {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    // Google's .deb/.rpm install the stable channel as google-chrome-stable and keep
    // the real binary under /opt; a Chrome-only Linux box with no google-chrome alias
    // got a false "no browser found". (upstream Doctor 1.0.10, public issue #1969, @bytebyrobert)
    '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome',
    // Linux Brave (public issue #1496, @waveman2020-sudo): a Brave-only Linux
    // box previously got a false "no browser found".
    '/usr/bin/brave-browser', '/usr/bin/brave-browser-stable',
    // Declarative installs (public PR #1567, @vibecrypto): nix-darwin /
    // Home Manager place GUI apps under /Applications/Nix Apps/.
    '/Applications/Nix Apps/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Nix Apps/Brave Browser.app/Contents/MacOS/Brave Browser',
    // macOS Chromium (upstream Doctor 1.0.10, public issue #1970, @bytebyrobert).
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  const found = candidates.find(existsSync);
  if (found) return found;
  // PATH fallback (public PR #1567, @vibecrypto): Nix profiles expose the
  // binary only on PATH (e.g. /run/current-system/sw/bin/google-chrome), and
  // it also covers any distro not matched by the hardcoded candidates.
  // google-chrome-stable / chromium-browser are the distro-packaged names
  // (upstream Doctor 1.0.10, public issue #1969, @bytebyrobert).
  for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave', 'brave-browser']) {
    const p = whichPath(bin);
    if (p) return p;
  }
  return null;
}

// ── capability registry ──────────────────────────────────────────────────────

const BUN_MIN = '1.2.21';

const CAPS: CapSpec[] = [
  {
    // Hooks and tools parse YAML with Bun's built-in Bun.YAML (added in bun
    // 1.2.21) — on an older bun they throw at import. install.sh enforces the
    // same minimum at bootstrap; this catches a bun downgraded afterwards.
    id: 'bun',
    title: `bun runtime (>= ${BUN_MIN})`,
    powers: 'every hook and tool (Bun.YAML needs bun >= 1.2.21)',
    ttlHours: 24 * 7,
    configured: () => true,
    probeOffline: async () => {
      const ok = Bun.semver.satisfies(Bun.version, `>=${BUN_MIN}`);
      return { ok, detail: ok ? `bun ${Bun.version}` : `bun ${Bun.version} is older than ${BUN_MIN} — Bun.YAML is missing, hooks will fail` };
    },
    fixCmd: 'bun upgrade   # docker-sandbox: bump bun_version in kits/workos and recreate',
  },
  {
    // Identity substitution has no programmatic caller — the install is
    // AI-driven and Setup.md instructs the agent to run substituteTree, so a
    // skipped step ships a system addressing its owner by a raw
    // PRINCIPAL_NAME-style token with nothing failing. This probe makes that
    // state permanently detectable post-install (public issues #1813, @tzioup;
    // #1817, @catchingknives — G23 covers the release side, this covers the
    // install side). Scope is the MODEL-FACING runtime surfaces only:
    // transcripts (projects/), release staging, and install templates all
    // carry tokens legitimately and must not be scanned.
    id: 'identity-placeholders',
    title: 'Identity placeholders rendered',
    powers: 'the DA knowing who you are — every prompt surface and hook that names you',
    ttlHours: 24 * 7,
    configured: () => true, // every install must have run substitution
    probeOffline: async () => {
      const enginePath = join(CONFIG_ROOT, 'skills', 'WorkOS', 'Tools', 'InstallEngine.ts');
      try {
        const { checkSurvivingPlaceholders } = await import(enginePath);
        const roots = [
          join(CONFIG_ROOT, 'hooks'), join(CONFIG_ROOT, 'commands'), join(CONFIG_ROOT, 'agents'),
          join(WORKOS_DIR, 'ALGORITHM'), join(WORKOS_DIR, 'CONSTITUTION.md'),
          join(CONFIG_ROOT, 'CLAUDE.md'), join(CONFIG_ROOT, 'settings.json'),
        ];
        let total = 0;
        const sites: Array<{ file: string; placeholder: string }> = [];
        for (const root of roots) {
          const r = checkSurvivingPlaceholders(root);
          total += r.total;
          sites.push(...r.files);
        }
        if (total === 0) return { ok: true, detail: 'no surviving identity placeholders on model-facing surfaces' };
        const sample = sites.slice(0, 3).map((f) => `${f.placeholder} in ${f.file}`).join('; ');
        return { ok: false, detail: `${total} unrendered identity placeholder(s) across ${sites.length} site(s) — substitution never ran or was mis-rooted. E.g. ${sample}` };
      } catch (e) {
        // A probe that could not run is not a pass. This branch returned ok:true
        // "check unavailable", so a Doctor probing the wrong tree (a mis-rooted
        // CLAUDE_CONFIG_DIR) reported the identity surface green without scanning it.
        // Name the resolved path so a mis-root is diagnosable from the detail alone.
        // ported from upstream Doctor 1.0.10 (public issue #2026, @ebrett)
        const why = existsSync(enginePath)
          ? `InstallEngine present at ${enginePath} but the scan threw: ${String(e).split('\n')[0]}`
          : `InstallEngine not found at ${enginePath}`;
        return {
          ok: false,
          detail: `UNKNOWN — placeholder scan could not run: ${why}. Doctor is probing config root ${CONFIG_ROOT}; if that is not your install, the root is mis-resolved.`,
          fixCmd: 'check that CLAUDE_CONFIG_DIR points at the real install root so skills/WorkOS/Tools/InstallEngine.ts is found, then: bun WORKOS/TOOLS/Doctor.ts',
        };
      }
    },
    fixCmd: 'bun <configRoot>/skills/WorkOS/Tools/Substitute.ts --principal-name <name> --da-name <name> --apply   # Setup.md step 9d',
  },
  {
    id: 'shadow-home',
    title: 'Orphaned memory (shadow-$HOME trees)',
    powers: 'the learning loop, satisfaction ratings, failure capture',
    ttlHours: 24 * 7,
    configured: () => true, // every upgraded install could carry them
    probeOffline: async () => {
      const { found: shadows, incomplete } = await searchShadowHomeDirs();
      // Fail closed: an unfinished search cannot claim "none on disk".
      if (incomplete.length) {
        return { ok: false, detail: `UNKNOWN — shadow-$HOME search incomplete (timed out or could not run) under ${incomplete.join(', ')}${shadows.length ? `; ${shadows.length} found so far` : ''}`, fixCmd: 're-run: bun <configRoot>/WORKOS/TOOLS/Doctor.ts — if it repeats, one of those roots is too large or unreadable; check it by hand: find <root> -maxdepth 6 -type d -name \'$HOME\'' };
      }
      if (!shadows.length) return { ok: true, detail: 'no shadow-$HOME trees on disk' };
      const files = countShadowMemoryFiles(shadows);
      return {
        ok: false,
        detail: `${shadows.length} shadow tree(s) holding ${files} orphaned memory file(s) — written by a pre-#1451 install and invisible to MemoryRetriever`,
      };
    },
    fixCmd: 'bun <configRoot>/WORKOS/TOOLS/Doctor.ts --reclaim',
  },
  {
    id: 'interceptor',
    title: 'Browser verification (Interceptor)',
    powers: 'real-browser verification of all web/UI claims',
    ttlHours: 24 * 7,
    // No browser binary at all = 'off', not broken: a headless box (Docker Sandboxes)
    // can never have one, and doctrine then falls back to labelled test/HTTP
    // evidence. A browser that is present but not set up is still 'broken'.
    optional: true,
    configured: () => chromeBinary() !== null,
    offDetail: () => 'no Chrome/Brave/Chromium on this machine (expected in Docker Sandboxes) — web claims use labelled test/HTTP evidence instead of a browser check',
    probeOffline: async () => {
      const skill = existsSync(join(CONFIG_ROOT, 'skills', 'Interceptor', 'SKILL.md'));
      if (!skill) return { ok: false, detail: 'Interceptor skill not installed' };
      const browser = chromeBinary();
      if (!browser) return { ok: false, detail: 'no Chrome/Brave/Chromium binary found' };
      // Skill files + a browser binary are necessary, not sufficient (public
      // issue #1499, @waveman2020-sudo): the skill's own PreflightIsolation gate
      // also needs the interceptor CLI/daemon and a pinned test-profile context.
      // Report "live" only when the runtime setup exists; otherwise say exactly
      // what one-time setup is missing instead of a false green.
      const cli = which('interceptor') || existsSync(join(HOME, 'Projects', 'interceptor'));
      // The seam copy under WORKOS/USER is what every real consumer sources (the
      // skill Workflows and Tools/EnsureTestProfile.sh); the skill-dir copy is a
      // fallback for installs that never moved it. Match `export FOO=` and quoted
      // values too — the canonical seam file writes `export FOO="<uuid>"`, which
      // the old anchored regex missed, reporting red on a working setup.
      // public issue #1775, @bnkath2o
      const prefsCandidates = [
        join(CONFIG_ROOT, 'WORKOS', 'USER', 'CUSTOMIZATIONS', 'SKILLS', 'Interceptor', 'preferences.env'),
        join(CONFIG_ROOT, 'skills', 'Interceptor', 'preferences.env'),
      ];
      const prefsPath = prefsCandidates.find((p) => existsSync(p));
      const hasContext = !!prefsPath &&
        /^\s*(?:export\s+)?INTERCEPTOR_TEST_CONTEXT_ID=["']?\S/m.test(readFileSync(prefsPath, 'utf8'));
      if (!cli || !hasContext) {
        const missing = [
          !cli ? 'interceptor CLI/daemon (repo not cloned, binary not on PATH)' : null,
          !hasContext ? 'pinned test-profile context (INTERCEPTOR_TEST_CONTEXT_ID in preferences.env)' : null,
        ].filter(Boolean).join('; ');
        return { ok: false, detail: `skill + browser present, but runtime setup incomplete: ${missing}` };
      }
      return { ok: true, detail: `skill, browser (${browser.split('/').pop()}), CLI, and test-profile context all present` };
    },
    fixCmd: 'run the Interceptor skill setup (clone repo, install extension, pin INTERCEPTOR_TEST_CONTEXT_ID), then re-run: bun WORKOS/TOOLS/Doctor.ts',
  },
  // ── external binaries shipped code shells out to ───────────────────────────
  // Each of these is spawned directly by shipped code. ripgrep is core, so its
  // absence is "broken"; the browser-bound ones (ImageMagick, ffmpeg) are "off"
  // on a machine with no browser. They stay honest about what absence costs.
  // public PR #1660 and #1661, @elhoim
  {
    id: 'ripgrep',
    title: 'Fast filesystem search (ripgrep)',
    powers: 'ContextSearch queries, work sweeps, and the model-drift scan',
    ttlHours: 24 * 7,
    configured: () => true, // shipped code shells out to `rg`; absence is broken, not unconfigured
    probeOffline: async () => probeLive({ bin: 'rg' }),
    fixCmd: 'brew install ripgrep  (Linux: sudo apt-get install ripgrep)',
  },
  {
    id: 'imagemagick',
    title: 'Image inspection (ImageMagick)',
    powers: "Interceptor's blank-frame guard, measured zoom, and Art composition",
    ttlHours: 24 * 7,
    // Its consumers are Interceptor's capture guard and zoom (need a browser) and
    // Art's AddBg; with no browser it is optional, so absence is 'off'.
    optional: true,
    configured: () => chromeBinary() !== null || which('magick'),
    offDetail: () => 'not installed (optional without a browser) — Art AddBg is unavailable',
    probeOffline: async () => probeLive({ bin: 'magick' }),
    fixCmd: 'brew install imagemagick  (Linux: sudo apt-get install imagemagick)',
  },
  // ── optional npm packages ─────────────────────────────────────────────────
  // A deny-all-egress sandbox never ran `bun install`. Each npm-dependent tool
  // then prints "unavailable" and exits 1 (lib/optional-dep.ts). Never broken:
  // none installed = 'off', some or all installed = 'live' listing what is missing.
  {
    id: 'npm-deps',
    title: 'optional npm packages',
    powers: 'Prompting templates, Assay case drafts, MemoryGraph, TokenXray, Apify',
    ttlHours: 24 * 7,
    optional: true,
    configured: () => NPM_DEPS.some(d => isInstalled(d.pkg, join(CONFIG_ROOT, d.dir))),
    offDetail: () => `none installed (${NPM_DEPS.map(d => d.pkg).join(', ')}) — features say "unavailable"; see GETTING-STARTED.md "Optional npm dependencies"`,
    probeOffline: async () => {
      const missing = NPM_DEPS.filter(d => !isInstalled(d.pkg, join(CONFIG_ROOT, d.dir)));
      const present = NPM_DEPS.length - missing.length;
      return { ok: true, detail: missing.length
        ? `${present}/${NPM_DEPS.length} present; missing: ${missing.map(d => `${d.pkg} (bun install in ${d.dir})`).join(', ')}`
        : `all ${NPM_DEPS.length} present` };
    },
    fixCmd: 'bun install in the listed dir where the npm registry is reachable',
  },
  // ── read-only work context (optional) ─────────────────────────────────────
  // The work ledger is local; GitLab and Jira only feed READ-ONLY context
  // (WorkContext.ts, Atlas gitlab collector). Unconfigured = 'off', not broken.
  {
    id: 'glab',
    title: 'GitLab context (glab CLI, read-only)',
    powers: 'MR context at session start, the Atlas gitlab collector, PublicPushGate GitLab visibility probes',
    ttlHours: 24 * 7,
    optional: true,
    configured: () => !!process.env.GITLAB_HOST || which('glab'),
    probeOffline: async () => {
      if (!which('glab')) return { ok: false, detail: 'GITLAB_HOST is set but glab is not on PATH — GitLab context is skipped' };
      const live = await probeLive({ bin: 'glab' });
      return live.ok
        ? { ok: true, detail: `${live.detail}${process.env.GITLAB_HOST ? ', GITLAB_HOST set' : ' (GITLAB_HOST unset — glab uses its own default host)'}` }
        : live;
    },
    fixCmd: 'install glab (https://gitlab.com/gitlab-org/cli) and run glab auth login, or unset GITLAB_HOST',
  },
  {
    id: 'jira',
    title: 'Jira context (REST, read-only)',
    powers: 'sprint tickets at session start (WorkContext.ts)',
    ttlHours: 24,
    optional: true,
    configured: () => !!process.env.JIRA_URL,
    probeOffline: async () =>
      process.env.JIRA_USERNAME && process.env.JIRA_API_TOKEN
        ? { ok: true, detail: 'JIRA_URL, JIRA_USERNAME and JIRA_API_TOKEN set' }
        : { ok: false, detail: 'JIRA_URL is set but JIRA_USERNAME / JIRA_API_TOKEN are missing' },
    probeNetwork: async () => {
      try {
        const me = (await jiraGet(fetch, process.env, '/rest/api/3/myself')) as { displayName?: string; accountId?: string };
        return { ok: true, detail: `GET /rest/api/3/myself ok${me?.accountId ? ' (authenticated)' : ''}` };
      } catch (e) {
        return { ok: false, detail: `GET /rest/api/3/myself failed: ${(e as Error)?.message ?? String(e)}` };
      }
    },
    fixCmd: 'set JIRA_URL, JIRA_USERNAME and JIRA_API_TOKEN, then re-run: bun WORKOS/TOOLS/Doctor.ts --network',
  },
  {
    id: 'ffmpeg',
    title: 'Audio/video processing (ffmpeg)',
    powers: 'the Interceptor zoom fallback and FrameScrub video frames',
    ttlHours: 24 * 7,
    // Only Interceptor Zoom/FrameScrub spawn it, so it matters only where a browser exists.
    optional: true,
    configured: () => chromeBinary() !== null || which('ffmpeg'),
    offDetail: () => 'not installed (only needed by Interceptor video/zoom tools, which need a browser)',
    // ffmpeg takes a single-dash -version; `ffmpeg --version` is an error.
    probeOffline: async () => probeLive({ bin: 'ffmpeg', versionArgs: ['-version'] }),
    fixCmd: 'brew install ffmpeg  (Linux: sudo apt-get install ffmpeg)',
  },
  {
    id: 'ytdlp',
    title: 'YouTube ingestion (yt-dlp)',
    powers: "the Upgrade skill's channel scan and transcript fetch",
    ttlHours: 24 * 7,
    optional: true,
    configured: () => which('yt-dlp'),
    offDetail: () => 'not installed (optional) — the Upgrade skill skips YouTube steps',
    // yt-dlp is date-versioned and rots against YouTube (upstream: public issue #2066, @BS-WS04).
    probeOffline: async () => probeLive({ bin: 'yt-dlp', staleAfterDays: 180 }),
    fixCmd: 'brew install yt-dlp  (Linux: sudo apt-get install yt-dlp)',
  },
  {
    id: 'fabric',
    title: 'Prompt patterns (fabric)',
    powers: "the Fabric skill's pattern library and YouTube transcript fetch",
    ttlHours: 24 * 7,
    optional: true,
    // Homebrew ships this project as `fabric-ai`; callers exec `fabric`, so fabric-ai alone is
    // still broken for them. It counts as configured so the mismatch is reported, not hidden
    // as 'off'. (upstream Doctor 1.0.10, public PR #2153, @NAmorim)
    configured: () => which('fabric') || which('fabric-ai'),
    offDetail: () => 'fabric CLI not installed (optional) — the Fabric skill runs its bundled patterns natively',
    probeOffline: async () =>
      !which('fabric') && which('fabric-ai')
        ? { ok: false, detail: 'fabric-ai on PATH but callers run `fabric` — link it: ln -s "$(command -v fabric-ai)" ~/.local/bin/fabric' }
        : probeLive({ bin: 'fabric' }),
    fixCmd: 'install fabric (or fabric-ai) and make it available as `fabric`; the project is optional',
  },
  {
    id: 'jq',
    title: 'JSON in shell hooks (jq)',
    powers: 'hook-side JSON parsing, including the command-compression rewrite',
    ttlHours: 24 * 7,
    configured: () => true,
    probeOffline: async () => probeLive({ bin: 'jq' }),
    fixCmd: 'brew install jq  (Linux: sudo apt-get install jq)',
  },
  {
    id: 'hook-interpreters',
    title: 'Hook interpreter resolution',
    powers: 'every hook registered in settings.json — enforcement, injection, gates',
    ttlHours: 24 * 7,
    configured: () => existsSync(join(CONFIG_ROOT, 'settings.json')),
    probeOffline: async () => {
      // A hook whose interpreter can't be resolved fails as `env: bun: No such
      // file or directory` on stderr and is otherwise INVISIBLE — the gate just
      // stops gating (public issue #1600, @cristbc). Writing a resolved PATH into
      // settings.json was rejected: that PATH would then apply to every session
      // Bash call. Reporting it is the fix.
      const problems = hookInterpreterProblems();
      if (!problems.length) return { ok: true, detail: 'every registered hook resolves its interpreter' };
      return { ok: false, detail: problems.join('; ') };
    },
    fixCmd: 'bun <configRoot>/WORKOS/TOOLS/Doctor.ts --hooks   # per-hook detail and remediation',
  },
];

/**
 * Resolve the interpreter of every hook command registered in settings.json.
 *
 * Two registration shapes, two failure modes:
 *   - explicit  (`bun /path/x.hook.ts`) → the named interpreter must be on PATH
 *   - bare      (`/path/x.hook.ts`)     → exec needs BOTH the execute bit and a
 *                                         `#!` line, and the shebang's own
 *                                         interpreter must resolve
 * Returns one short string per broken hook; empty array means all resolve.
 */
/** Expand `~`, `$VAR` and `${VAR}` the way the shell running a hook would. */
function expandPath(p: string): string {
  return p
    .replace(/^~(?=\/|$)/, HOME)
    .replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, name: string) => {
      // Claude Code supplies these at hook time; Doctor's own env may not have
      // them, and both point at the install root here.
      if (name === 'CLAUDE_PROJECT_DIR' || name === 'CLAUDE_CONFIG_DIR') {
        return process.env[name] || CONFIG_ROOT;
      }
      return process.env[name] ?? m;
    });
}

function hookInterpreterProblems(): string[] {
  const settingsPath = join(CONFIG_ROOT, 'settings.json');
  let hooksBlob: any;
  // Fail closed (upstream Doctor 1.0.10): an unreadable or malformed settings.json, or one with
  // no hooks block, means NO hook can be proven to resolve. That is a blocking unknown, never
  // "every hook resolves".
  try { hooksBlob = JSON.parse(readFileSync(settingsPath, 'utf8')).hooks; }
  catch (e) { return [`settings.json unreadable or malformed (${(e as Error).message}); hook interpreters unknown`]; }
  if (!hooksBlob || typeof hooksBlob !== 'object') return ['settings.json has no hooks block; hook interpreters unknown'];

  const commands: string[] = [];
  const walk = (node: any): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === 'object') {
      if (typeof node.command === 'string') commands.push(node.command);
      return Object.values(node).forEach(walk);
    }
  };
  walk(hooksBlob);

  // A hooks block that registers no command proves nothing resolves: the same blocking
  // unknown as no hooks block at all.
  if (commands.length === 0) return ['settings.json registers no hook commands; hook interpreters unknown'];

  const problems: string[] = [];
  const seen = new Set<string>();
  for (const raw of commands) {
    // First token wins: `bun x.ts` → bun; `/path/x.hook.ts` → the script itself.
    const tokens = raw.trim().split(/\s+/);
    const first = tokens[0]?.replace(/^["']|["']$/g, '') ?? '';
    if (!first || seen.has(first)) continue;
    seen.add(first);
    const resolved = expandPath(first);
    // An unexpandable $VAR means Doctor's env differs from the hook's, so it cannot judge
    // that path. That is an unknown, reported as a problem, never silently skipped into a
    // clean result.
    if (resolved.includes('$')) { problems.push(`${first}: interpreter path has an unresolved variable; cannot verify it resolves (unknown)`); continue; }

    if (!/[/\\]/.test(first)) {
      // Bare interpreter name (bun, node, sh, jq…) — must be on PATH.
      if (!which(first)) problems.push(`${first}: not on PATH`);
      continue;
    }
    // A PATH-ful first token followed by more tokens is an interpreter invoking a script
    // (`/usr/bin/python3 x.py`), not a script run bare. Its shebang is irrelevant and
    // usually absent, so demanding one reported "no #! shebang" against a working hook.
    // Existence and the exec bit are the only real requirements. (upstream: public issue #1856)
    if (tokens.length > 1) {
      const name = basename(resolved);
      if (!existsSync(resolved)) { problems.push(`${name}: file not found`); continue; }
      let mode = 0;
      try { mode = statSync(resolved).mode; } catch {}
      if (!(mode & 0o111)) problems.push(`${name}: not executable (chmod +x)`);
      continue;
    }
    // A bare script path. exec() needs mode + shebang.
    if (!existsSync(resolved)) { problems.push(`${basename(resolved)}: file not found`); continue; }
    let mode = 0;
    try { mode = statSync(resolved).mode; } catch {}
    const name = basename(resolved);
    if (!(mode & 0o111)) { problems.push(`${name}: not executable (chmod +x)`); continue; }
    // A native executable (ELF, Mach-O) needs no shebang; exec() runs it directly.
    // (upstream: public PR #2119, @Rubix-BNL)
    let magic = Buffer.alloc(0);
    try { magic = readFileSync(resolved).subarray(0, 4); } catch {}
    if (isNativeBinary(magic)) continue;

    let head = '';
    try { head = readFileSync(resolved, 'utf8').slice(0, 200).split('\n')[0]; } catch {}
    if (!head.startsWith('#!')) { problems.push(`${name}: no #! shebang`); continue; }
    // `#!/usr/bin/env bun` → the interpreter env will look up is the 2nd word.
    const shebang = head.slice(2).trim().split(/\s+/);
    const interp = shebang[0].endsWith('/env') ? shebang[1] : shebang[0];
    if (!interp) continue;
    if (interp.includes('/')) {
      if (!existsSync(interp)) problems.push(`${name}: shebang interpreter ${interp} missing`);
    } else if (!which(interp)) {
      problems.push(`${name}: shebang needs '${interp}', not on PATH`);
    }
  }
  return problems;
}

/**
 * True when the first four bytes are an ELF, Mach-O (32/64, either byte order) or
 * fat/universal header. Native binaries need no shebang.
 */
function isNativeBinary(magic: Buffer): boolean {
  if (magic.length < 4) return false;
  const be = magic.readUInt32BE(0);
  return be === 0x7f454c46 || // ELF
    be === 0xfeedface || be === 0xfeedfacf || // Mach-O 32/64-bit BE
    be === 0xcefaedfe || be === 0xcffaedfe || // Mach-O 32/64-bit LE
    be === 0xcafebabe || be === 0xbebafeca;   // Fat/universal BE/LE
}

// ── manifest io ──────────────────────────────────────────────────────────────

function loadManifest(): Manifest {
  if (existsSync(MANIFEST)) {
    try { return JSON.parse(readFileSync(MANIFEST, 'utf8')); } catch {}
  }
  return {
    version: 1, updatedAt: new Date().toISOString(),
    note: 'Advisory cache, not truth. Written only by WORKOS/TOOLS/Doctor.ts. Readers must treat entries past ttlHours as stale and re-verify doctrine-critical capabilities live.',
    capabilities: {}, ackedBroken: [],
  };
}

function salt(): string {
  if (!existsSync(SALT_FILE)) {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(SALT_FILE, randomBytes(32).toString('hex'));
    try { chmodSync(SALT_FILE, 0o600); } catch {}
  }
  return readFileSync(SALT_FILE, 'utf8').trim();
}

function computeIntegrity(m: Manifest): string {
  const { integrity: _drop, ...body } = m;
  return createHash('sha256').update(salt() + JSON.stringify(body)).digest('hex');
}

function saveManifest(m: Manifest): void {
  m.updatedAt = new Date().toISOString();
  m.integrity = computeIntegrity(m);
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(MANIFEST, JSON.stringify(m, null, 2));
  // Display sidecar for the statusline: precomputed here so the shell script
  // renders with a bare `cat` — no bun spawn, no hash math, per refresh tick.
  const broken = Object.entries(m.capabilities)
    .filter(([, r]) => r.state === 'broken').map(([id]) => id);
  const fresh = broken.filter(id => !(m.ackedBroken || []).includes(id));
  writeFileSync(join(STATE_DIR, 'capabilities-statusline.txt'),
    fresh.length ? `⚠ ${fresh.length} capability regression — workos doctor` : '');
}

function isStale(r: CapResult): boolean {
  return Date.now() - Date.parse(r.checkedAt) > r.ttlHours * 3_600_000;
}

// ── commands ─────────────────────────────────────────────────────────────────

async function probeAll(network: boolean): Promise<Manifest> {
  const m = loadManifest();
  for (const cap of CAPS) {
    const prev = m.capabilities[cap.id];
    if (prev?.state === 'declined') continue; // declined is silent and sticky

    if (!cap.configured()) {
      m.capabilities[cap.id] = cap.optional ? {
        state: 'off', checkedAt: new Date().toISOString(), ttlHours: cap.ttlHours,
        detail: cap.offDetail?.() ?? 'not configured (optional)', fixCmd: null, probeClass: 'offline',
      } : {
        state: 'broken', checkedAt: new Date().toISOString(), ttlHours: cap.ttlHours,
        detail: 'not set up on this machine', fixCmd: cap.fixCmd, probeClass: 'offline',
      };
      continue;
    }
    let res = await cap.probeOffline();
    let probeClass: 'offline' | 'network' = 'offline';
    if (res.ok && network && cap.probeNetwork) {
      res = await cap.probeNetwork();
      probeClass = 'network';
    }
    // Downgrade-only guard: an offline pass cannot clear a network failure that is still
    // fresh. An offline failure still lands immediately.
    // ported from upstream Doctor 1.0.10 (public issue #2135, @hjbrandt)
    if (
      probeClass === 'offline' && res.ok &&
      prev?.state === 'broken' && prev.probeClass === 'network' && !isStale(prev)
    ) {
      m.capabilities[cap.id] = { ...prev, detail: `${prev.detail} [network verdict kept]` };
      continue;
    }
    m.capabilities[cap.id] = {
      state: res.ok ? 'live' : 'broken',
      checkedAt: new Date().toISOString(), ttlHours: cap.ttlHours,
      // A probe that diagnosed a specific cause names its own fix; the CapSpec's static
      // one is the fallback. ported from upstream (public PR #2053, @hjbrandt)
      detail: res.detail, fixCmd: res.ok ? null : (res.fixCmd ?? cap.fixCmd), probeClass,
    };
  }
  saveManifest(m);
  writeFileSync(HEARTBEAT, JSON.stringify({ ranAt: new Date().toISOString(), network }, null, 2));
  return m;
}

function renderTable(m: Manifest): string {
  const lines: string[] = ['', 'WorkOS Doctor — capability check', ''];
  for (const cap of CAPS) {
    const r = m.capabilities[cap.id];
    if (!r) continue;
    const quiet = r.state === 'declined' || r.state === 'off';
    const stale = !quiet && isStale(r);
    const icon = r.state === 'live' ? (stale ? '◌' : '✅')
      : quiet ? '⏸'
      : r.state === 'broken' ? '❌' : '◌';
    const label = r.state === 'declined' ? 'off (declined)' : r.state === 'off' ? 'off (not configured)' : stale ? `${r.state} (stale — re-run doctor)` : r.state;
    lines.push(`${icon} ${cap.title} — ${label}`);
    lines.push(`   powers: ${cap.powers}`);
    if (r.state !== 'declined') lines.push(`   ${r.detail}`);
    if (r.state === 'broken' && r.fixCmd) lines.push(`   fix: ${r.fixCmd}`);
    lines.push('');
  }
  lines.push('Re-run any time: bun <configRoot>/WORKOS/TOOLS/Doctor.ts  (add --network for live auth checks)');
  lines.push('Opt out of a capability forever: bun ... Doctor.ts decline <name>  — declined is silent, never nagged.');
  return lines.join('\n');
}

function statuslineGlyph(): string {
  if (!existsSync(MANIFEST)) return '';
  let m: Manifest;
  try { m = JSON.parse(readFileSync(MANIFEST, 'utf8')); } catch { return '⚠ doctor: manifest unreadable'; }
  // Fail closed: a manifest with no integrity field, or the wrong shape, is treated as
  // tampered. Deleting the field must not skip the check.
  if (!m || typeof m !== 'object' || !m.capabilities || typeof m.capabilities !== 'object') return '⚠ doctor: manifest tampered';
  if (typeof m.integrity !== 'string' || !m.integrity || m.integrity !== computeIntegrity(m)) return '⚠ doctor: manifest tampered';
  const broken = Object.entries(m.capabilities)
    .filter(([, r]) => r.state === 'broken').map(([id]) => id);
  const fresh = broken.filter(id => !(m.ackedBroken || []).includes(id));
  return fresh.length ? `⚠ ${fresh.length} capability regression — workos doctor` : '';
}

// ── main ─────────────────────────────────────────────────────────────────────

// ── reconciler: declared (hooks on disk) vs registered (settings.json) ──────
// v1 scope: hooks only, two inventories. "Observed" (fire evidence from
// observability logs) is deferred — noted in the output so absence is loud.
function reconcileHooks(): { unwired: string[]; missing: string[]; note: string } {
  const hooksDir = join(CONFIG_ROOT, 'hooks');
  const settingsPath = join(CONFIG_ROOT, 'settings.json');
  // A retired hook an update kept (the developer edited it) is no longer registered on
  // purpose, so it is not "unwired". An entry with `events` retires one registration of a
  // hook that still ships, so that hook is still checked.
  let retired: string[] = [];
  try { retired = (JSON.parse(readFileSync(join(hooksDir, 'retired.json'), 'utf8')).retired ?? []).filter((r: { events?: string[] }) => !r.events).map((r: { file: string }) => r.file); } catch {}
  const declared = existsSync(hooksDir)
    ? readdirSync(hooksDir).filter(f => (f.endsWith('.hook.ts') || f.endsWith('.hook.sh')) && !retired.includes(f))
    : [];
  let registeredBlob = '';
  try {
    const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
    registeredBlob = JSON.stringify(s.hooks || {});
  } catch {}
  // Direct registration by filename, then expand through dispatcher imports:
  // registered hooks that import sibling hook files wire them indirectly
  // (e.g. a PreToolUse dispatcher invoking per-domain guards). Without this
  // expansion the reconciler cries wolf on every dispatched hook.
  const registered = new Set(declared.filter(f => registeredBlob.includes(f)));
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of [...registered]) {
      let src = '';
      try { src = readFileSync(join(hooksDir, f), 'utf8'); } catch { continue; }
      for (const g of declared) {
        if (registered.has(g)) continue;
        const base = g.replace(/\.hook\.(ts|sh)$/, '');
        // Real import/require statements only — a comment mention is not wiring.
        if (new RegExp(`(?:from\\s+['"]\\./${base}\\.hook['"]|require\\(['"]\\./${base}\\.hook['"]\\)|import\\(['"]\\./${base}\\.hook['"]\\))`).test(src)) {
          registered.add(g); grew = true;
        }
      }
    }
  }
  const unwired = declared.filter(f => !registered.has(f));
  // wired-but-missing: registered commands referencing hook files not on disk
  const missing = [...registeredBlob.matchAll(/([A-Za-z0-9_-]+\.hook\.(?:ts|sh))/g)]
    .map(m => m[1]).filter((f, i, a) => a.indexOf(f) === i)
    .filter(f => !declared.includes(f));
  return { unwired, missing, note: 'v1 reconciles declared (hooks/ dir) vs registered (settings.json); observed-fire evidence deferred' };
}

const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);

if (flag('--statusline')) {
  console.log(statuslineGlyph());
  process.exit(0);
}

if (flag('--reconcile')) {
  const r = reconcileHooks();
  console.log(JSON.stringify(r, null, 2));
  process.exit(0);
}

if (flag('--hooks')) {
  const problems = hookInterpreterProblems();
  if (!problems.length) {
    console.log('hook interpreters: every registered hook resolves ✅');
  } else {
    console.log(`hook interpreters: ${problems.length} hook(s) cannot start —\n`);
    for (const p of problems) console.log(`  ✗ ${p}`);
    console.log('\nA hook that cannot start fails silently: no gate, no enforcement, just');
    console.log('`env: <interp>: No such file or directory` on a stderr nobody reads. Fix by');
    console.log('installing the interpreter, or `chmod +x` / restoring the `#!` line on the hook.');
    console.log('Do NOT hardcode a resolved PATH into settings.json — that PATH would then');
    console.log('apply to every session Bash call (public issue #1600, @cristbc).');
  }
  process.exit(0);
}

if (flag('--reclaim')) {
  await reclaimShadows();
  process.exit(0);
}

if (flag('--verify')) {
  // No manifest, or one that cannot be read or parsed, cannot be verified: a failure, never a pass.
  if (!existsSync(MANIFEST)) { console.log('INTEGRITY UNKNOWN — no manifest to verify; run Doctor first'); process.exit(2); }
  let m: Manifest;
  try { m = JSON.parse(readFileSync(MANIFEST, 'utf8')); }
  catch (e) { console.log(`INTEGRITY UNKNOWN — manifest unreadable or malformed (${(e as Error).message}). Re-run Doctor to regenerate.`); process.exit(2); }
  const ok = !!m && typeof m === 'object' && !!m.integrity && m.integrity === computeIntegrity(m);
  console.log(ok ? 'integrity OK' : 'INTEGRITY FAILURE — manifest was edited outside Doctor. Re-run Doctor to regenerate.');
  process.exit(ok ? 0 : 2);
}

if (args[0] === 'decline' || args[0] === 'enable') {
  const id = args[1];
  const cap = CAPS.find(c => c.id === id);
  if (!cap) { console.log(`unknown capability "${id}" — known: ${CAPS.map(c => c.id).join(', ')}`); process.exit(0); }
  const m = loadManifest();
  if (args[0] === 'decline') {
    m.capabilities[id] = {
      state: 'declined', checkedAt: new Date().toISOString(), ttlHours: 24 * 365,
      detail: 'declined by user — permanently silent', fixCmd: null, probeClass: 'offline',
    };
    m.ackedBroken = (m.ackedBroken || []).filter(x => x !== id);
    console.log(`${cap.title}: off (declined). It will never warn or nag. Re-enable: bun ... Doctor.ts enable ${id}`);
  } else {
    delete m.capabilities[id];
    console.log(`${cap.title}: re-enabled — run Doctor to probe it.`);
  }
  saveManifest(m);
  process.exit(0);
}

if (args[0] === 'ack') {
  const m = loadManifest();
  m.ackedBroken = Object.entries(m.capabilities)
    .filter(([, r]) => r.state === 'broken').map(([id]) => id);
  saveManifest(m);
  console.log(`acknowledged ${m.ackedBroken.length} broken capabilit${m.ackedBroken.length === 1 ? 'y' : 'ies'} — statusline stays quiet until something NEW regresses.`);
  process.exit(0);
}

const network = flag('--network') && !flag('--no-network');
const m = await probeAll(network);
if (flag('--json')) {
  console.log(JSON.stringify(m, null, 2));
} else {
  console.log(renderTable(m));
}
process.exit(0);
