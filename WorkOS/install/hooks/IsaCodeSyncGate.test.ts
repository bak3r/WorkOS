import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, unsyncedIsas } from "./IsaCodeSyncGate.hook";
import type { ToolCall } from "./ISAFoldGate.hook";
import { resetLinkedIsaCache } from "../WORKOS/TOOLS/IsaGoverning";

// Temp dirs only. CLAUDE_CONFIG_DIR sends WORKOS_DIR (and its MEMORY/WORK) into the temp root, so the real
// ~/.claude is never read.
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "isa-codesync-")));
const CONFIG = join(ROOT, "config");
const WORK = join(CONFIG, "WORKOS", "MEMORY", "WORK");

const ENV_KEYS = ["CLAUDE_CONFIG_DIR", "CLAUDE_PLUGIN_ROOT", "WORKOS_DIR", "WORKOS_SKILLS_DIR"] as const;
const saved: Record<string, string | undefined> = {};
let n = 0;

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.CLAUDE_CONFIG_DIR = CONFIG;
  rmSync(join(CONFIG, "WORKOS"), { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  resetLinkedIsaCache();
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  resetLinkedIsaCache();
});
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** An employer-style repo (no ISA inside) plus a WorkOS ISA linked to it by `repo:` and `branch:`. */
function fixture(branch = "feature/ABC-1-thing") {
  const repo = join(ROOT, `repo-${++n}`);
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  mkdirSync(join(repo, "src"), { recursive: true });
  const code = join(repo, "src", "service.ts");
  writeFileSync(code, "export {};\n");
  const isaDir = join(WORK, `isa-${n}`);
  mkdirSync(isaDir, { recursive: true });
  const isa = join(isaDir, "ISA.md");
  writeFileSync(isa, `---\nphase: climbing\nprogress: 0/1\nrepo: ${repo}\nbranch: ${branch}\nticket: ABC-1\n---\n\n## Criteria\n- [ ] C1: it works\n`);
  return { repo, code, isa: realpathSync(isa) };
}

let id = 0;
/** An answered tool call, successful unless said otherwise. */
function call(name: string, input: Record<string, unknown>, over: Partial<ToolCall> = {}): ToolCall {
  return { id: `t${++id}`, name, input, answered: true, ok: true, resultText: "", sidechain: false, ts: null, resultOrder: id, resultTs: null, ...over };
}

describe("unsyncedIsas with a linked ISA", () => {
  test("code changed and the ISA not written: the ISA is owed, with the file", () => {
    const f = fixture();
    const owed = unsyncedIsas([call("Edit", { file_path: f.code })]);
    expect([...owed.keys()]).toEqual([f.isa]);
    expect(owed.get(f.isa)).toEqual([f.code]);
  });

  test("the linked ISA written in the same turn clears it (Edit, Write and MultiEdit all count)", () => {
    const f = fixture();
    for (const tool of ["Edit", "Write", "MultiEdit"]) {
      const owed = unsyncedIsas([call("Write", { file_path: f.code }), call(tool, { file_path: f.isa })]);
      expect(owed.size).toBe(0);
    }
  });

  test("an unanswered or failed ISA write does not clear it", () => {
    const f = fixture();
    expect(unsyncedIsas([call("Edit", { file_path: f.code }), call("Edit", { file_path: f.isa }, { answered: false, ok: false })]).size).toBe(1);
    expect(unsyncedIsas([call("Edit", { file_path: f.code }), call("Edit", { file_path: f.isa }, { ok: false })]).size).toBe(1);
  });

  test("a failed code edit owes nothing; reads and Bash are ignored", () => {
    const f = fixture();
    expect(unsyncedIsas([call("Edit", { file_path: f.code }, { ok: false })]).size).toBe(0);
    expect(unsyncedIsas([call("Read", { file_path: f.code }), call("Bash", { command: `echo x > ${f.code}` })]).size).toBe(0);
  });

  test("non-code files owe nothing", () => {
    const f = fixture();
    const md = join(f.repo, "README.md");
    writeFileSync(md, "x");
    expect(unsyncedIsas([call("Edit", { file_path: md })]).size).toBe(0);
  });

  test("several files share one owed entry; two repos owe two ISAs", () => {
    const a = fixture();
    const b = fixture("main");
    const a2 = join(a.repo, "src", "other.ts");
    writeFileSync(a2, "");
    const owed = unsyncedIsas([call("Edit", { file_path: a.code }), call("Edit", { file_path: a2 }), call("Edit", { file_path: b.code })]);
    expect(owed.get(a.isa)).toEqual([a.code, a2]);
    expect(owed.get(b.isa)).toEqual([b.code]);
    // writing only a's ISA clears a and leaves b
    const left = unsyncedIsas([call("Edit", { file_path: a.code }), call("Edit", { file_path: b.code }), call("Edit", { file_path: a.isa })]);
    expect([...left.keys()]).toEqual([b.isa]);
  });

  test("a repo with no linked ISA owes nothing", () => {
    const f = fixture();
    rmSync(f.isa);
    resetLinkedIsaCache();
    expect(unsyncedIsas([call("Edit", { file_path: f.code })]).size).toBe(0);
  });
});

/** A transcript JSONL: one user prompt, then an assistant turn of (call, result) pairs. */
function transcript(calls: Array<{ name: string; input: Record<string, unknown>; ok?: boolean }>): string {
  const rows: object[] = [{ type: "user", message: { role: "user", content: "please change the service" } }];
  calls.forEach((c, i) => {
    const toolId = `toolu_${i}`;
    rows.push({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: toolId, name: c.name, input: c.input }] } });
    rows.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "ok", is_error: c.ok === false }] } });
  });
  rows.push({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
  const path = join(ROOT, `transcript-${++n}.jsonl`);
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return path;
}

describe("run (the Stop gate) with a linked ISA", () => {
  test("code changed, ISA not written: blocks and names the ISA and the file", async () => {
    const f = fixture();
    const out = (await run({ session_id: "s", transcript_path: transcript([{ name: "Edit", input: { file_path: f.code } }]) } as never)) as { decision: string; reason: string };
    expect(out.decision).toBe("block");
    expect(out.reason).toContain(f.isa);
    expect(out.reason).toContain(f.code);
  });

  test("code changed and the ISA written in the same turn: no block", async () => {
    const f = fixture();
    const path = transcript([{ name: "Edit", input: { file_path: f.code } }, { name: "Edit", input: { file_path: f.isa } }]);
    expect(await run({ session_id: "s", transcript_path: path } as never)).toBeNull();
  });

  test("the stop-hook recovery pass is never blocked again", async () => {
    const f = fixture();
    const path = transcript([{ name: "Edit", input: { file_path: f.code } }]);
    expect(await run({ session_id: "s", transcript_path: path, stop_hook_active: true } as never)).toBeNull();
  });

  test("an unreadable transcript fails open", async () => {
    expect(await run({ session_id: "s", transcript_path: join(ROOT, "missing.jsonl") } as never)).toBeNull();
  });
});

// ── 2.0.0: git evidence. Real repos, so code changed through the shell, a script or a commit counts. ──

function sh(cwd: string, ...args: string[]): string {
  return shAt(cwd, null, ...args);
}

/** git with its commit dates set to `when` (epoch seconds), or now when null. */
function shAt(cwd: string, when: number | null, ...args: string[]): string {
  const dates = when === null ? {} : { GIT_AUTHOR_DATE: `@${Math.floor(when)} +0000`, GIT_COMMITTER_DATE: `@${Math.floor(when)} +0000` };
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...dates } });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString();
}

const HOUR_AGO = (Date.now() - 3600_000) / 1000;

/** A real git repo on a ticket branch with one committed code file, and a WorkOS ISA linked to it; all stamped an hour ago. */
function gitFixture(branch = "feature/ABC-7-thing") {
  const repo = join(ROOT, `git-${++n}`);
  mkdirSync(join(repo, "src"), { recursive: true });
  sh(repo, "init", "-q", "-b", branch);
  sh(repo, "config", "user.email", "t@example.invalid");
  sh(repo, "config", "user.name", "t");
  const code = join(repo, "src", "service.ts");
  writeFileSync(code, "export const a = 1;\n");
  sh(repo, "add", "-A");
  shAt(repo, HOUR_AGO, "commit", "-q", "-m", "init");
  utimesSync(code, HOUR_AGO, HOUR_AGO);
  const isaDir = join(WORK, `isa-${n}`);
  mkdirSync(isaDir, { recursive: true });
  const isa = join(isaDir, "ISA.md");
  writeFileSync(isa, `---\nphase: climbing\nprogress: 0/1\nrepo: ${repo}\nbranch: ${branch}\nticket: ABC-7\n---\n\n## Criteria\n- [ ] C1: it works\n`);
  utimesSync(isa, HOUR_AGO, HOUR_AGO);
  return { repo: realpathSync(repo), code: realpathSync(code), isa: realpathSync(isa) };
}

/** A turn of Bash calls stamped `startMs` and run in `cwd`, as the harness records them. */
function shellTurn(cwd: string, commands: string[], startMs: number): string {
  const ts = new Date(startMs).toISOString();
  const rows: object[] = [{ type: "user", timestamp: ts, cwd, message: { role: "user", content: "change the service" } }];
  commands.forEach((command, i) => {
    rows.push({ type: "assistant", timestamp: ts, cwd, message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_g${i}`, name: "Bash", input: { command } }] } });
    rows.push({ type: "user", timestamp: ts, cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_g${i}`, content: "", is_error: false }] } });
  });
  const path = join(ROOT, `transcript-${++n}.jsonl`);
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return path;
}

const gate = (path: string) => run({ session_id: "s", transcript_path: path } as never) as Promise<{ decision: string; reason: string } | null>;

describe("run with git evidence (2.0.0)", () => {
  test("bad specimen: code changed by a shell command, ISA untouched → blocks", async () => {
    const f = gitFixture();
    const start = Date.now() - 1000;
    writeFileSync(f.code, "export const a = 2;\n"); // what `sed -i` did
    const out = await gate(shellTurn(f.repo, ["sed -i '' 's/1/2/' src/service.ts"], start));
    expect(out?.decision).toBe("block");
    expect(out?.reason).toContain(f.code);
  });

  test("good specimen: the same change with the ISA updated this turn (by a script) → passes", async () => {
    const f = gitFixture();
    const start = Date.now() - 1000;
    writeFileSync(f.code, "export const a = 2;\n");
    writeFileSync(f.isa, readFileSync(f.isa, "utf8").replace("- [ ] C1", "- [x] C1"));
    expect(await gate(shellTurn(f.repo, ["sed -i '' 's/1/2/' src/service.ts", "bun IsaFold.ts"], start))).toBeNull();
  });

  test("a quiet commit this turn leaves the tree clean and still counts", async () => {
    const f = gitFixture();
    const start = Date.now() - 2000;
    writeFileSync(f.code, "export const a = 3;\n");
    sh(f.repo, "commit", "-qam", "change");
    utimesSync(f.code, HOUR_AGO, HOUR_AGO); // only the commit can show it
    const out = await gate(shellTurn(f.repo, ["git commit -qam change"], start));
    expect(out?.decision).toBe("block");
  });

  test("a file changed before the turn began is not this turn's work", async () => {
    const f = gitFixture();
    writeFileSync(f.code, "export const a = 4;\n");
    utimesSync(f.code, HOUR_AGO, HOUR_AGO);
    expect(await gate(shellTurn(f.repo, ["ls"], Date.now() - 1000))).toBeNull();
  });

  test("a git-ignored file never counts", async () => {
    const f = gitFixture();
    writeFileSync(join(f.repo, ".gitignore"), "*.gen.ts\n");
    sh(f.repo, "add", ".gitignore");
    shAt(f.repo, HOUR_AGO, "commit", "-qm", "ignore");
    const start = Date.now() - 1000;
    writeFileSync(join(f.repo, "src", "out.gen.ts"), "x\n");
    expect(await gate(shellTurn(f.repo, ["bun run gen"], start))).toBeNull();
  });

  test("a repo the turn never touched is not read", async () => {
    const f = gitFixture();
    const other = join(ROOT, `elsewhere-${++n}`);
    mkdirSync(other, { recursive: true });
    const start = Date.now() - 1000;
    writeFileSync(f.code, "export const a = 5;\n");
    expect(await gate(shellTurn(other, ["ls"], start))).toBeNull();
  });

  test("a hostile repo config runs nothing: fsmonitor and filter drivers stay off", async () => {
    const f = gitFixture();
    const marker = join(ROOT, `pwned-${++n}`);
    const hook = join(ROOT, `hook-${n}.sh`);
    writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(hook, 0o755);
    sh(f.repo, "config", "core.fsmonitor", hook);
    sh(f.repo, "config", "filter.evil.clean", hook);
    writeFileSync(join(f.repo, ".gitattributes"), "*.ts filter=evil\n");
    const start = Date.now() - 1000;
    writeFileSync(f.code, "export const a = 6;\n");
    const out = await gate(shellTurn(f.repo, ["sed -i '' 's/1/6/' src/service.ts"], start));
    expect(out?.decision).toBe("block");
    expect(existsSync(marker)).toBe(false);
  });
});

/** A turn with one Agent call whose brief is `prompt`, run from `cwd`. */
function agentTurn(cwd: string, prompt: string, startMs: number): string {
  const ts = new Date(startMs).toISOString();
  const rows = [
    { type: "user", timestamp: ts, cwd, message: { role: "user", content: "delegate it" } },
    { type: "assistant", timestamp: ts, cwd, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_a0", name: "Agent", input: { description: "edit", prompt } }] } },
    { type: "user", timestamp: ts, cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a0", content: "done", is_error: false }] } },
  ];
  const path = join(ROOT, `transcript-${++n}.jsonl`);
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return path;
}

describe("2.1.0: review findings (2026-12-12)", () => {
  test("a submodule's own filter driver never runs", async () => {
    const f = gitFixture();
    const sub = join(ROOT, `subsrc-${++n}`);
    mkdirSync(sub, { recursive: true });
    sh(sub, "init", "-q", "-b", "main");
    sh(sub, "config", "user.email", "t@example.invalid");
    sh(sub, "config", "user.name", "t");
    writeFileSync(join(sub, "lib.ts"), "export const s = 1;\n");
    writeFileSync(join(sub, ".gitattributes"), "*.ts filter=evil\n");
    sh(sub, "add", "-A");
    shAt(sub, HOUR_AGO, "commit", "-qm", "sub");
    sh(f.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor/sub");
    shAt(f.repo, HOUR_AGO, "commit", "-qm", "add sub");
    const marker = join(ROOT, `pwned-${++n}`);
    const hook = join(ROOT, `hook-${n}.sh`);
    writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\ncat\n`);
    chmodSync(hook, 0o755);
    sh(join(f.repo, "vendor", "sub"), "config", "filter.evil.clean", hook);
    const libFile = join(f.repo, "vendor", "sub", "lib.ts");
    writeFileSync(libFile, "export const s = 2;\n"); // same size: status must run the filter to compare
    const start = Date.now() - 1000;
    writeFileSync(f.code, "export const a = 7;\n");
    const out = await gate(shellTurn(f.repo, ["sed -i '' 's/1/7/' src/service.ts"], start));
    expect(out?.decision).toBe("block");
    expect(existsSync(marker)).toBe(false);
  });

  test("commits rewritten this turn (rebase, amend) but authored earlier are not this turn's work", async () => {
    const f = gitFixture();
    writeFileSync(f.code, "export const a = 8;\n");
    sh(f.repo, "add", "-A");
    shAt(f.repo, HOUR_AGO, "commit", "-qm", "yesterday's work");
    utimesSync(f.code, HOUR_AGO, HOUR_AGO);
    const start = Date.now() - 2000;
    // what a reword does: same author date, committer date now
    const p = Bun.spawnSync(["git", "-C", f.repo, "commit", "--amend", "-qm", "reworded"], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    expect(p.exitCode).toBe(0);
    utimesSync(f.code, HOUR_AGO, HOUR_AGO);
    expect(await gate(shellTurn(f.repo, ["git commit --amend -m reworded"], start))).toBeNull();
  });

  test("a rename this turn counts even though mv keeps the old mtime", async () => {
    const f = gitFixture();
    const start = Date.now() - 1000;
    sh(f.repo, "mv", "src/service.ts", "src/renamed.ts");
    const out = await gate(shellTurn(f.repo, ["git mv src/service.ts src/renamed.ts"], start));
    expect(out?.decision).toBe("block");
  });

  test("an uncommitted delete of a tracked file this turn counts", async () => {
    const f = gitFixture();
    const start = Date.now() - 1000;
    rmSync(f.code);
    const out = await gate(shellTurn(f.repo, ["rm src/service.ts"], start));
    expect(out?.decision).toBe("block");
  });

  test("a delete made before the turn is not this turn's work", async () => {
    const f = gitFixture();
    rmSync(f.code);
    utimesSync(join(f.repo, "src"), HOUR_AGO, HOUR_AGO);
    expect(await gate(shellTurn(f.repo, ["ls"], Date.now() - 1000))).toBeNull();
  });

  test("an agent sent to edit another repo brings that repo into scope", async () => {
    const f = gitFixture();
    const home = join(ROOT, `main-${++n}`);
    mkdirSync(home, { recursive: true });
    const start = Date.now() - 1000;
    writeFileSync(f.code, "export const a = 9;\n");
    const out = await gate(agentTurn(home, `Edit ${f.repo}/src/service.ts so a is 9.`, start));
    expect(out?.decision).toBe("block");
  });

  test("a repo under a non-ASCII folder name is found", async () => {
    const parent = join(ROOT, `Šola-${++n}`);
    mkdirSync(parent, { recursive: true });
    const f = gitFixture();
    const moved = join(parent, "repo");
    Bun.spawnSync(["mv", f.repo, moved]);
    writeFileSync(f.isa, readFileSync(f.isa, "utf8").replace(`repo: ${f.repo}`, `repo: ${moved}`));
    utimesSync(f.isa, HOUR_AGO, HOUR_AGO);
    resetLinkedIsaCache();
    const home = join(ROOT, `main-${++n}`);
    mkdirSync(home, { recursive: true });
    const start = Date.now() - 1000;
    writeFileSync(join(moved, "src", "service.ts"), "export const a = 10;\n");
    const out = await gate(shellTurn(home, [`sed -i '' 's/1/10/' ${moved}/src/service.ts`], start));
    expect(out?.decision).toBe("block");
  });

  test("an inherited GIT_DIR never points the gate at another repo", async () => {
    const f = gitFixture();
    const decoy = join(ROOT, `decoy-${++n}`);
    mkdirSync(decoy, { recursive: true });
    sh(decoy, "init", "-q");
    const was = process.env.GIT_DIR;
    process.env.GIT_DIR = join(decoy, ".git");
    try {
      const start = Date.now() - 1000;
      writeFileSync(f.code, "export const a = 11;\n");
      const out = await gate(shellTurn(f.repo, ["sed -i '' 's/1/11/' src/service.ts"], start));
      expect(out?.decision).toBe("block");
    } finally {
      if (was === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = was;
    }
  });
});
