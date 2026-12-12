#!/usr/bin/env bun
/**
 * @version 2.1.0
 * IsaCodeSyncGate.hook.ts — the finish half of code sync (ISASystem.md § Code sync).
 *
 * Ideal state: when a turn changes code governed by an ISA, by any means (Edit or Write, a shell command such as
 * `sed -i` or a codegen script, an agent, a commit), that ISA changes in the same turn. 1.0.0 read Edit and Write
 * paths only, so code changed through the shell passed while its ISA went stale; 2.0.0 asks git what changed
 * (ported in spirit from upstream 2.3.x, kept to WorkOS's repo/branch-linked ISAs).
 *
 * This turn's work:
 *   - every path a successful Edit, Write, MultiEdit or NotebookEdit wrote;
 *   - in each repo in scope, every file git reports as modified or untracked whose mtime is at or after the turn's
 *     first call; a deleted or renamed path whose folder changed since; and every file in a commit AUTHORED at or
 *     after it (a `git commit -q` leaves the tree clean; a rebase or amend re-dates old commits and does not count).
 * A repo is in scope when a write landed in it, a Bash call ran in it (the transcript's recorded cwd), or a Bash
 * command or an Agent brief named an absolute path inside it. Git-ignored files never count (git status does not
 * list them), and submodules are never entered.
 * Simpler than upstream on purpose: WorkOS runs one session per sandbox, so a file another session changed in the
 * same repo during this turn would count too; the cost is one ISA touch, never lost work.
 *
 * The ISA counts as written when a write tool wrote it this turn or its mtime is at or after the turn's first call
 * (an ISA updated through IsaFold.ts or a script counts too).
 *
 * BLOCK iff not a stop-hook recovery pass and some governed file is this turn's work while its ISA is not.
 * Git runs read-only (GIT_OPTIONAL_LOCKS=0), with every helper program a repo's config can name switched off
 * (WORKOS/TOOLS/lib/GitHarden.ts), without inherited GIT_DIR-style overrides, under one 15 s budget per Stop; a repo
 * git cannot read is skipped with a stderr note (fails open), and the write-tool paths are still checked.
 * No closing wording clears it. 2.1.0 (2026-12-12) closed the gaps an independent review found: a submodule's filter
 * program ran, re-dated commits were charged, renames, deletes, agent edits and non-ASCII paths were missed.
 */
import { existsSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { dirname, isAbsolute, join, resolve } from "path";
import { governingIsa } from "../WORKOS/TOOLS/IsaGoverning";
import { gitEnv, gitFilterDriversOff, hardenGitArgv } from "../WORKOS/TOOLS/lib/GitHarden";
import { transcriptToolCalls, type ToolCall } from "./ISAFoldGate.hook";
import type { HookInput } from "./lib/hook-io";

const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const AGENT_TOOLS = new Set(["Agent", "Task"]);
/** Total wall time all git calls of one Stop may spend; a repo past it is skipped (fail open) with a note on stderr. */
const GIT_BUDGET_MS = 15_000;
const ISA_FILE = /(^|\/)ISA\.md$/;
/** Path-like tokens in a shell command. */
// Unicode letters and digits, so a folder like `Šola` does not end the token.
const PATH_TOKEN = /(?:~\/|\/)[\p{L}\p{N}_@.+-]+(?:\/[\p{L}\p{N}_@.+-]+)*/gu;

function pathOf(c: ToolCall): string | null {
  const p = c.input?.file_path ?? c.input?.notebook_path;
  return typeof p === "string" && p ? p : null;
}

function real(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

function mtimeMs(p: string): number | null {
  try { return statSync(p).mtimeMs; } catch { return null; }
}

export function repoRootOf(path: string): string | null {
  let d = real(path);
  try { if (!statSync(d).isDirectory()) d = dirname(d); } catch { d = dirname(d); }
  for (;;) {
    if (existsSync(join(d, ".git"))) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** One Stop's git session: the filter-driver list read once per repo, and one time budget for every call. */
class GitSession {
  private off = new Map<string, string[] | null>();
  private deadline = Date.now() + GIT_BUDGET_MS;

  /** git in `repo` with every helper program off; null when it cannot run safely, fails, or the budget is spent. */
  run(repo: string, args: string[]): string | null {
    let off = this.off.get(repo);
    if (off === undefined) {
      try { off = gitFilterDriversOff(repo); } catch { off = null; }
      this.off.set(repo, off);
    }
    if (off === null) return this.skip(repo, "its config could not be read safely");
    const left = this.deadline - Date.now();
    if (left <= 0) return this.skip(repo, "the time budget was spent");
    const argv = ["git", "-C", repo, ...hardenGitArgv(["git", ...args], ["core.quotePath=false", ...off]).slice(1)];
    const p = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: gitEnv(), timeout: Math.min(5000, left) });
    if (p.exitCode !== 0) return this.skip(repo, `git ${args[0]} failed (exit ${p.exitCode ?? "timeout"})`);
    return p.stdout.toString();
  }

  private skip(repo: string, why: string): null {
    console.error(`[IsaCodeSyncGate] not read: ${repo} (${why}); its changes are not checked this turn`);
    return null;
  }
}

/** Repos this turn's calls touched. */
export function reposInScope(calls: ToolCall[]): Set<string> {
  const repos = new Set<string>();
  const add = (p: string) => { const r = repoRootOf(p); if (r) repos.add(r); };
  for (const c of calls) {
    if (!c.answered) continue;
    const p = pathOf(c);
    if (p && WRITE_TOOLS.has(c.name) && c.ok && isAbsolute(p)) add(p);
    // An agent's edits never show in this transcript, so the repos its brief names are read too.
    const text = c.name === "Bash" ? c.input?.command : AGENT_TOOLS.has(c.name) ? c.input?.prompt : null;
    if (typeof text !== "string") continue;
    if (c.name === "Bash" && typeof c.cwd === "string" && c.cwd) add(c.cwd);
    for (const tok of text.match(PATH_TOKEN) ?? []) {
      const abs = tok.startsWith("~/") ? join(homedir(), tok.slice(2)) : tok;
      if (existsSync(abs) || existsSync(dirname(abs))) add(abs);
    }
  }
  return repos;
}

/**
 * Files in `repo` that changed at or after `sinceMs`: dirty or untracked with a newer mtime, or in a commit
 * authored since. A deleted path, and an untracked one (where a rename lands, keeping its old mtime), also count
 * when their folder changed since, because unlink and rename stamp the folder, not the file.
 * Submodules are never entered: a submodule's own config can name filter programs this gate cannot see.
 */
export function changedSince(repo: string, sinceMs: number, git: GitSession = new GitSession()): string[] {
  const out = new Set<string>();
  const status = git.run(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=all"]);
  if (status !== null) {
    for (const rec of status.split("\0")) {
      if (rec.length < 4) continue;
      const xy = rec.slice(0, 2);
      const rel = rec.slice(3);
      if (rel.endsWith("/")) continue; // a nested repo shows as its folder; it is its own repo, not a file here
      const abs = join(repo, rel);
      const folderNew = (mtimeMs(dirname(abs)) ?? -1) >= sinceMs;
      if (xy.includes("D")) { if (folderNew) out.add(abs); continue; }
      const m = mtimeMs(abs);
      if ((m !== null && m >= sinceMs) || (xy === "??" && folderNew)) out.add(abs);
    }
  }
  // --since filters on the committer date; a rebase or amend re-dates old commits to now, so the author date decides.
  const log = git.run(repo, ["log", `--since=@${Math.floor(sinceMs / 1000)}`, "--name-only", "--format=%x00%at"]);
  if (log !== null) {
    for (const commit of log.split("\0")) {
      const [at, ...files] = commit.split("\n");
      if (!at || Number(at) * 1000 < sinceMs - 999) continue; // author dates are whole seconds
      for (const rel of files) if (rel.trim()) out.add(join(repo, rel.trim()));
    }
  }
  return [...out];
}

/** What the disk says this turn changed: governed files, and whether each ISA was touched. */
export interface DiskWork { files: string[]; touched: (isa: string) => boolean }

export function diskWork(calls: ToolCall[]): DiskWork {
  const starts = calls.map((c) => c.ts).filter((t): t is number => typeof t === "number");
  if (starts.length === 0) return { files: [], touched: () => false };
  const since = Math.min(...starts);
  const git = new GitSession();
  const files = [...reposInScope(calls)].flatMap((r) => changedSince(r, since, git));
  return { files, touched: (isa) => { const m = mtimeMs(isa); return m !== null && m >= since; } };
}

/** Governed code files this turn changed, grouped by governing ISA, minus the ISAs this turn also wrote. */
export function unsyncedIsas(
  calls: ToolCall[],
  resolveIsa: (p: string) => string | null = governingIsa,
  disk: DiskWork = { files: [], touched: () => false },
): Map<string, string[]> {
  const writes = calls.filter((c) => WRITE_TOOLS.has(c.name) && c.answered && c.ok);
  const isaWritten = new Set(writes.map(pathOf).filter((p): p is string => !!p && ISA_FILE.test(p)).map(real));
  const changed = [...writes.map(pathOf).filter((p): p is string => !!p), ...disk.files];
  const owed = new Map<string, string[]>();
  for (const p of changed) {
    if (ISA_FILE.test(p)) continue;
    const isa = resolveIsa(p);
    if (!isa || isaWritten.has(isa) || disk.touched(isa)) continue;
    const list = owed.get(isa) ?? [];
    if (!list.includes(p)) list.push(p);
    owed.set(isa, list);
  }
  return owed;
}

export async function run(input: HookInput): Promise<object | null> {
  if ((input as { stop_hook_active?: boolean }).stop_hook_active) return null;
  const turn = transcriptToolCalls(input.transcript_path, "turn");
  if (!turn.ok) return null;
  const owed = unsyncedIsas(turn.calls, governingIsa, diskWork(turn.calls));
  if (owed.size === 0) return null;
  const lines = [...owed].map(([isa, files]) => {
    const shown = files.slice(0, 4).join(", ") + (files.length > 4 ? `, …and ${files.length - 4} more` : "");
    return `  ${isa}\n    code changed this turn: ${shown}`;
  });
  return {
    decision: "block",
    reason:
      `ISA CODE SYNC [IsaCodeSyncGate]. This turn changed code governed by an ISA, but that ISA was not written in the same turn:\n${lines.join("\n")}\n` +
      `Every change to a project with an ISA starts and finishes with the ISA (ISASystem.md § Code sync, principal decision 2026-10-24). ` +
      `Fix it now, then restate: update the ISA (Edit, Write or IsaFold.ts), adding or ticking the criteria this change serves with their evidence, so the ISA and the code agree. ` +
      `Changes made through the shell, agents or commits count, because git says what changed. Reply wording never substitutes for the edit.`,
  };
}

if (import.meta.main) {
  const { readHookInput } = await import("./lib/hook-io");
  const input = await readHookInput();
  const out = input ? await run(input) : null;
  if (out) console.log(JSON.stringify(out));
  process.exit(0);
}
