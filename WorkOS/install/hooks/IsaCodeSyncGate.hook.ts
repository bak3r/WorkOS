#!/usr/bin/env bun
/**
 * @version 2.0.0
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
 *     first call, and every file in a commit dated at or after it (a `git commit -q` leaves the tree clean).
 * A repo is in scope when a write landed in it, a Bash call ran in it (the transcript's recorded cwd), or a Bash
 * command named an absolute path inside it. Git-ignored files never count (git status does not list them).
 * Simpler than upstream on purpose: WorkOS runs one session per sandbox, so a file another session changed in the
 * same repo during this turn would count too; the cost is one ISA touch, never lost work.
 *
 * The ISA counts as written when a write tool wrote it this turn or its mtime is at or after the turn's first call
 * (an ISA updated through IsaFold.ts or a script counts too).
 *
 * BLOCK iff not a stop-hook recovery pass and some governed file is this turn's work while its ISA is not.
 * Git runs read-only (GIT_OPTIONAL_LOCKS=0), with every helper program a repo's config can name switched off
 * (WORKOS/TOOLS/lib/GitHarden.ts) and a time limit; a repo git cannot read is skipped (fails open), and the
 * write-tool paths are still checked. No closing wording clears it.
 */
import { existsSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { dirname, isAbsolute, join, resolve } from "path";
import { governingIsa } from "../WORKOS/TOOLS/IsaGoverning";
import { gitFilterDriversOff, hardenGitArgv } from "../WORKOS/TOOLS/lib/GitHarden";
import { transcriptToolCalls, type ToolCall } from "./ISAFoldGate.hook";
import type { HookInput } from "./lib/hook-io";

const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
const ISA_FILE = /(^|\/)ISA\.md$/;
/** Path-like tokens in a shell command. */
const PATH_TOKEN = /(?:~\/|\/)[\w@.+-]+(?:\/[\w@.+-]+)*/g;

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

/** git in `repo` with every helper program off; null when it cannot run safely or fails. */
function git(repo: string, args: string[]): string | null {
  let off: string[];
  try { off = gitFilterDriversOff(repo); } catch { return null; }
  const argv = ["git", "-C", repo, ...hardenGitArgv(["git", ...args], ["core.quotePath=false", ...off]).slice(1)];
  const p = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: GIT_ENV, timeout: 5000 });
  return p.exitCode === 0 ? p.stdout.toString() : null;
}

/** Repos this turn's calls touched. */
export function reposInScope(calls: ToolCall[]): Set<string> {
  const repos = new Set<string>();
  const add = (p: string) => { const r = repoRootOf(p); if (r) repos.add(r); };
  for (const c of calls) {
    if (!c.answered) continue;
    const p = pathOf(c);
    if (p && WRITE_TOOLS.has(c.name) && c.ok && isAbsolute(p)) add(p);
    if (c.name !== "Bash") continue;
    if (typeof c.cwd === "string" && c.cwd) add(c.cwd);
    const cmd = typeof c.input?.command === "string" ? c.input.command : "";
    for (const tok of cmd.match(PATH_TOKEN) ?? []) {
      const abs = tok.startsWith("~/") ? join(homedir(), tok.slice(2)) : tok;
      if (existsSync(abs) || existsSync(dirname(abs))) add(abs);
    }
  }
  return repos;
}

/** Files in `repo` that changed at or after `sinceMs`: dirty or untracked with a newer mtime, or in a newer commit. */
export function changedSince(repo: string, sinceMs: number): string[] {
  const out = new Set<string>();
  const status = git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  if (status !== null) {
    for (const rec of status.split("\0")) {
      if (rec.length < 4) continue;
      const xy = rec.slice(0, 2);
      if (xy.includes("D")) continue; // a deletion leaves no file to stamp; its commit is caught below
      const abs = join(repo, rec.slice(3));
      const m = mtimeMs(abs);
      if (m !== null && m >= sinceMs) out.add(abs);
    }
  }
  const log = git(repo, ["log", `--since=@${Math.floor(sinceMs / 1000)}`, "--name-only", "--format="]);
  if (log !== null) for (const rel of log.split("\n")) if (rel.trim()) out.add(join(repo, rel.trim()));
  return [...out];
}

/** What the disk says this turn changed: governed files, and whether each ISA was touched. */
export interface DiskWork { files: string[]; touched: (isa: string) => boolean }

export function diskWork(calls: ToolCall[]): DiskWork {
  const starts = calls.map((c) => c.ts).filter((t): t is number => typeof t === "number");
  if (starts.length === 0) return { files: [], touched: () => false };
  const since = Math.min(...starts);
  const files = [...reposInScope(calls)].flatMap((r) => changedSince(r, since));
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
