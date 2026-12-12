/**
 * ProveFix gate fidelity (Verification rule 9): a real fix reads PROVEN, and each way a "proof" can be hollow reads
 * NOT PROVEN or is refused: the test already passed before, the case cannot load on the old commit, the case was
 * never committed, or the case reaches outside its tree.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outsidePaths, proveFix, sandboxEnv, verdict } from "./ProveFix";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "prove-fix-test-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

function sh(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

/** A repo whose add() is wrong in the first commit and fixed in the second, with the test committed alongside the fix. */
function repoWithFix(testBody: string, fixedSrc = "export const add = (a: number, b: number) => a + b;\n") {
  const repo = join(ROOT, `r-${++n}`);
  mkdirSync(join(repo, "src"), { recursive: true });
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.email", "t@example.invalid");
  sh(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "src", "add.ts"), "export const add = (a: number, b: number) => a - b;\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-qm", "buggy");
  const pre = sh(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "src", "add.ts"), fixedSrc);
  writeFileSync(join(repo, "src", "add.test.ts"), testBody);
  sh(repo, "add", "-A");
  sh(repo, "commit", "-qm", "fix");
  return { repo, pre, fixed: sh(repo, "rev-parse", "HEAD"), test: join(repo, "src", "add.test.ts") };
}

const ADD_TEST = `import { expect, test } from "bun:test";\nimport { add } from "./add";\ntest("add sums two numbers", () => { expect(add(2, 3)).toBe(5); });\ntest("add has a zero", () => { expect(add(2, 0)).toBe(2); });\n`;

describe("ProveFix", () => {
  test("good specimen: a test that fails before the fix and passes after is PROVEN", () => {
    const r = repoWithFix(ADD_TEST);
    const out = proveFix({ repo: r.repo, test: r.test, name: "add sums two numbers" });
    expect("error" in out ? out.error : out.proven).toBe(true);
    if (!("error" in out)) {
      expect(out.pre.commit).toBe(r.pre);
      expect(out.pre.counts).toMatchObject({ ran: 1, fail: 1 });
      expect(out.fixed.counts).toMatchObject({ ran: 1, pass: 1, fail: 0 });
    }
  }, 60_000);

  test("bad specimen: a test that already passed before the fix is NOT PROVEN", () => {
    const r = repoWithFix(ADD_TEST);
    const out = proveFix({ repo: r.repo, test: r.test, name: "add has a zero" });
    expect("error" in out ? out.error : out.proven).toBe(false);
    if (!("error" in out)) expect(out.reason).toContain("passes on the pre-fix commit");
  }, 60_000);

  test("a case that cannot load on the pre-fix commit proves nothing", () => {
    const body = `import { expect, test } from "bun:test";\nimport { sum } from "./add";\ntest("sum works", () => { expect(sum(2, 3)).toBe(5); });\n`;
    const r = repoWithFix(body, "export const add = (a: number, b: number) => a + b;\nexport const sum = add;\n");
    const out = proveFix({ repo: r.repo, test: r.test, name: "sum works" });
    expect("error" in out ? out.error : out.proven).toBe(false);
    if (!("error" in out)) expect(out.reason).toContain("does not load on the pre-fix commit");
  }, 60_000);

  test("an uncommitted case is refused: the proof runs only committed code", () => {
    const r = repoWithFix(ADD_TEST);
    writeFileSync(join(r.repo, "src", "new.test.ts"), ADD_TEST);
    const out = proveFix({ repo: r.repo, test: join(r.repo, "src", "new.test.ts"), name: "add sums two numbers" });
    expect("error" in out && out.error).toContain("commit the case with the fix");
  }, 60_000);

  test("a test path reached through a symlinked folder (macOS /var) still resolves inside the repo", () => {
    const r = repoWithFix(ADD_TEST);
    const link = join(ROOT, `link-${++n}`);
    symlinkSync(r.repo, link);
    const out = proveFix({ repo: link, test: join(link, "src", "add.test.ts"), name: "add sums two numbers" });
    expect("error" in out ? out.error : out.proven).toBe(true);
  }, 60_000);

  test("a case naming an absolute home path is refused", () => {
    expect(outsidePaths(`readFileSync("/Users/someone/.claude/x")`)).toHaveLength(1);
    expect(outsidePaths(`join(tmp, "x")`)).toHaveLength(0);
  });

  test("the sandbox env drops config-root, WorkOS and git-redirect variables and moves HOME", () => {
    const env = sandboxEnv({ HOME: "/real", CLAUDE_CONFIG_DIR: "/real/.claude", WORKOS_DIR: "/real/w", GIT_DIR: "/x/.git", PATH: "/bin" }, "/sb/home");
    expect(env).toMatchObject({ HOME: "/sb/home", CLAUDE_CONFIG_DIR: "/sb/home/.claude", PATH: "/bin" });
    expect(env.WORKOS_DIR).toBeUndefined();
    expect(env.GIT_DIR).toBeUndefined();
  });

  test("verdict: a test that still fails after the fix is not proven", () => {
    expect(verdict({ ran: 1, pass: 0, fail: 1 }, { ran: 1, pass: 0, fail: 1 }).proven).toBe(false);
    expect(verdict({ ran: 0, pass: 0, fail: 0 }, { ran: 1, pass: 1, fail: 0 }).proven).toBe(false);
  });
});
