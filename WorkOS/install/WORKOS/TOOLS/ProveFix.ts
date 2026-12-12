#!/usr/bin/env bun
/**
 * ProveFix.ts — a code fix is proven when its test fails on the commit before the fix and passes on the fix.
 *
 *   bun WORKOS/TOOLS/ProveFix.ts <test-file> --name "<test name>" [--fixed <rev>] [--pre <rev>] [--repo <dir>] [--json]
 *
 * Each arm runs in its own `git archive` of a commit, laid out in a temp folder, with HOME and the config root pointed
 * at empty folders inside it, so neither arm can read or write the principal's real install. The test file is taken
 * from the FIXED commit and placed in both trees, so the same case runs on both sides, and an uncommitted edit never
 * counts as the proof (commit the fix and its test first). `--fixed` defaults to HEAD, `--pre` to the fixed commit's
 * parent. `--name` selects one test (bun's -t, escaped and end-anchored, so it matches that case and no other).
 *
 * PROVEN iff the pre-fix arm loads the case and the named test fails there, and the fixed arm passes it.
 * A case that cannot load on the pre-fix commit (it imports something the fix added) is NOT a proof: it says
 * nothing about the behaviour. Split the import, or test through an interface both commits have.
 *
 * Limits, stated: the case file is scanned for quoted absolute home paths and refused if it names one; modules it
 * imports are not scanned. node_modules folders from the working tree are linked in, not archived.
 *
 * Ported from upstream REVIEW/Proof.ts (liveRegressionArm, sandboxEnv, outsidePaths) on 2026-12-12. The rest
 * of Proof.ts (turn replay, escape replay, the Upgrades status gate, the Review store) is not ported; WorkOS has no
 * Review, Replay or Assay engine. Exit codes: 0 proven, 1 not proven, 2 bad input or the run could not happen.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitEnv } from "./lib/GitHarden";

const TEST_TIMEOUT_MS = 300_000;
const TREE_TIMEOUT_MS = 600_000;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;
/** A quoted absolute home path in the case file: the sandbox cannot isolate a test that reaches outside its tree. */
const OUTSIDE_PATH = /["'`](\/Users\/|\/home\/|\/root\/|~\/)[^"'`]*/g;
/** USER data folders an archive may carry; each is replaced by an empty folder so no arm sees real principal data. */
const USER_DIRS = ["WORKOS/USER", "install/WORKOS/USER", "WorkOS/install/WORKOS/USER"];

export interface TestRun { output: string; exit: number | null; error?: string }
export interface Counts { ran: number; pass: number; fail: number; error?: string }
export interface Proof {
  proven: boolean;
  reason: string;
  test: string;
  name: string;
  pre: { commit: string; counts: Counts };
  fixed: { commit: string; counts: Counts };
}

export function outsidePaths(source: string): string[] {
  return [...new Set([...source.matchAll(OUTSIDE_PATH)].map((m) => m[0].slice(1, 80)))];
}

/** The caller's environment minus every config-root, WorkOS and git-redirect variable, with HOME in the sandbox. */
export function sandboxEnv(base: NodeJS.ProcessEnv, home: string): Record<string, string> {
  const env = gitEnv(base);
  for (const k of Object.keys(env)) if (/^(WORKOS_|CLAUDE_)/.test(k)) delete env[k];
  return { ...env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), NODE_ENV: "test" };
}

export function parseBunTest(out: string, exit: number | null): Counts {
  const n = (re: RegExp) => Number(re.exec(out)?.[1] ?? 0);
  const pass = n(/^\s*(\d+) pass\b/m), fail = n(/^\s*(\d+) fail\b/m), ran = n(/Ran (\d+) tests?/);
  const load = /(Cannot find (?:module|package)[^\n]*|Unhandled error between tests|error: Could not resolve[^\n]*|SyntaxError[^\n]*|Export named [^\n]*not found[^\n]*)/.exec(out);
  if (load) return { ran, pass, fail, error: load[1]!.slice(0, 200) };
  if (exit === null) return { ran, pass, fail, error: "timed out" };
  return { ran, pass, fail };
}

/** The verdict from the two arms' counts. */
export function verdict(pre: Counts, fixed: Counts): { proven: boolean; reason: string } {
  if (pre.error) return { proven: false, reason: `the case does not load on the pre-fix commit (${pre.error}), so it proves nothing about the old behaviour` };
  if (pre.ran === 0) return { proven: false, reason: "no test matched --name on the pre-fix commit" };
  if (pre.fail === 0) return { proven: false, reason: "the test passes on the pre-fix commit: it does not catch the miss" };
  if (fixed.error) return { proven: false, reason: `the case does not load on the fixed commit (${fixed.error})` };
  if (fixed.ran === 0) return { proven: false, reason: "no test matched --name on the fixed commit" };
  if (fixed.fail > 0) return { proven: false, reason: "the test still fails on the fixed commit" };
  return { proven: true, reason: `fails before the fix (${pre.fail} of ${pre.ran}) and passes with it (${fixed.pass} of ${fixed.ran})` };
}

function git(repo: string, args: string[], timeout = 30_000) {
  return spawnSync("git", ["-C", repo, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", timeout, env: gitEnv(), maxBuffer: 16 * 1024 * 1024 });
}

/** The real path; for a path that does not exist (a test file deleted after its commit), its real folder plus its name. */
function realOrResolved(p: string): string {
  try { return realpathSync(p); } catch { /* absent */ }
  try { return join(realpathSync(dirname(p)), basename(p)); } catch { return resolve(p); }
}

export function resolveCommit(repo: string, rev: string): string | null {
  const r = git(repo, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]);
  return r.status === 0 ? r.stdout.trim() : null;
}

/** One arm: the named case, taken from `caseText`, run in a sandboxed archive of `commit`. */
export function regressionArm(o: { repo: string; test: string; name: string; commit: string; caseText: string }): TestRun {
  if (!COMMIT_RE.test(o.commit)) return { output: "", exit: null, error: `${o.commit} is not a commit id` };
  const tmp = mkdtempSync(join(tmpdir(), "prove-fix-"));
  try {
    const tar = join(tmp, "tree.tar"), tree = join(tmp, "tree"), home = join(tmp, "home");
    const why = (r: ReturnType<typeof spawnSync>) => (r.status === null ? `timed out after ${TREE_TIMEOUT_MS / 1000}s` : String(r.stderr ?? "").trim().slice(0, 160));
    const a = git(o.repo, ["archive", "-o", tar, o.commit], TREE_TIMEOUT_MS);
    if (a.status !== 0) return { output: "", exit: null, error: `git archive ${o.commit.slice(0, 10)}: ${why(a)}` };
    mkdirSync(tree);
    const x = spawnSync("tar", ["-xf", tar, "-C", tree], { encoding: "utf8", timeout: TREE_TIMEOUT_MS });
    if (x.status !== 0) return { output: "", exit: null, error: `tar: ${why(x)}` };
    rmSync(tar, { force: true });
    for (const rel of USER_DIRS) {
      const user = join(tree, rel);
      if (existsSync(user)) { rmSync(user, { recursive: true, force: true }); mkdirSync(user, { recursive: true }); }
    }
    mkdirSync(join(home, ".claude"), { recursive: true });
    const dest = join(tree, o.test);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, o.caseText);
    // Link the working tree's node_modules for every folder from the test up to the root; archives carry none.
    for (let d = dirname(o.test); ; d = dirname(d)) {
      const nm = join(o.repo, d, "node_modules"), to = join(tree, d, "node_modules");
      if (existsSync(nm) && !existsSync(to)) { mkdirSync(dirname(to), { recursive: true }); symlinkSync(nm, to); }
      if (d === "." || d === "/" || d === "") break;
    }
    const exact = `${o.name.replace(/[.*+?^${}()|[\]\\]/g, (m) => "\\" + m)}$`;
    const r = spawnSync("bun", ["test", `./${o.test}`, "-t", exact], { cwd: tree, env: sandboxEnv(process.env, home), encoding: "utf8", timeout: TEST_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
    return { output: `${r.stdout ?? ""}\n${r.stderr ?? ""}`, exit: r.status };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export function proveFix(o: { repo: string; test: string; name: string; fixed?: string; pre?: string }): Proof | { error: string } {
  const top = git(o.repo, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return { error: `${o.repo} is not inside a git repo` };
  const repo = top.stdout.trim();
  // git prints the real top-level path; resolve symlinks on the test path too (macOS /var → /private/var).
  const abs = realOrResolved(isAbsolute(o.test) ? o.test : resolve(o.test));
  const test = relative(realOrResolved(repo), abs).split(sep).join("/");
  if (test.startsWith("..")) return { error: `${o.test} is outside ${repo}` };
  const fixed = resolveCommit(repo, o.fixed ?? "HEAD");
  if (!fixed) return { error: `no commit ${o.fixed ?? "HEAD"}` };
  const pre = resolveCommit(repo, o.pre ?? `${fixed}~1`);
  if (!pre) return { error: `no commit ${o.pre ?? `${fixed.slice(0, 10)}~1`}` };
  if (pre === fixed) return { error: "the pre-fix and fixed commits are the same commit" };
  const shown = git(repo, ["show", `${fixed}:${test}`]);
  if (shown.status !== 0) return { error: `no test file ${test} at ${fixed.slice(0, 10)}; commit the case with the fix` };
  const outside = outsidePaths(shown.stdout);
  if (outside.length) return { error: `the case names paths outside its tree (${outside.slice(0, 3).join(", ")}), so a sandboxed arm cannot isolate it` };
  const runArm = (commit: string): Counts => {
    const r = regressionArm({ repo, test, name: o.name, commit, caseText: shown.stdout });
    return r.error ? { ran: 0, pass: 0, fail: 0, error: r.error } : parseBunTest(r.output, r.exit);
  };
  const preCounts = runArm(pre);
  const fixedCounts = runArm(fixed);
  return { ...verdict(preCounts, fixedCounts), test, name: o.name, pre: { commit: pre, counts: preCounts }, fixed: { commit: fixed, counts: fixedCounts } };
}

function main(argv: string[]): number {
  const flag = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const valued = new Set(["--name", "--fixed", "--pre", "--repo"]);
  const positional = argv.filter((a, i) => !a.startsWith("--") && !valued.has(argv[i - 1] ?? ""));
  const name = flag("--name");
  if (argv.includes("--help") || positional.length !== 1 || !name) {
    console.error('usage: ProveFix.ts <test-file> --name "<test name>" [--fixed <rev>] [--pre <rev>] [--repo <dir>] [--json]');
    return 2;
  }
  const out = proveFix({ repo: flag("--repo") ?? process.cwd(), test: positional[0]!, name, fixed: flag("--fixed"), pre: flag("--pre") });
  if (argv.includes("--json")) console.log(JSON.stringify(out));
  else if ("error" in out) console.error(`ProveFix: ${out.error}`);
  else {
    console.log(`${out.proven ? "PROVEN" : "NOT PROVEN"}: ${out.reason}`);
    console.log(`  pre   ${out.pre.commit.slice(0, 10)}  ran ${out.pre.counts.ran} pass ${out.pre.counts.pass} fail ${out.pre.counts.fail}${out.pre.counts.error ? `  (${out.pre.counts.error})` : ""}`);
    console.log(`  fixed ${out.fixed.commit.slice(0, 10)}  ran ${out.fixed.counts.ran} pass ${out.fixed.counts.pass} fail ${out.fixed.counts.fail}${out.fixed.counts.error ? `  (${out.fixed.counts.error})` : ""}`);
  }
  return "error" in out ? 2 : out.proven ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
