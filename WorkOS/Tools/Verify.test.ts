import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { placement, verify } from "./Verify";

const tmp: string[] = [];
const savedManifests = process.env.WORKOS_RELEASE_MANIFESTS;
afterAll(() => {
  for (const d of tmp) rmSync(d, { recursive: true, force: true });
  if (savedManifests === undefined) delete process.env.WORKOS_RELEASE_MANIFESTS; else process.env.WORKOS_RELEASE_MANIFESTS = savedManifests;
});
const mk = (tag: string) => { const d = mkdtempSync(join(tmpdir(), `verify-${tag}-`)); tmp.push(d); return d; };
const put = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("placement", () => {
  test("maps manifest keys to install paths", () => {
    expect(placement("WorkOS/SKILL.md")).toEqual(["skill", "skills/WorkOS/SKILL.md"]);
    expect(placement("install/skills/Research/SKILL.md")).toEqual(["skills", "skills/Research/SKILL.md"]);
    expect(placement("install/WORKOS/TOOLS/Doctor.ts")).toEqual(["runtime", "WORKOS/TOOLS/Doctor.ts"]);
    expect(placement("install/hooks/Safety.hook.ts")).toEqual(["hooks", "hooks/Safety.hook.ts"]);
  });
  test("skips what is never placed as-is", () => {
    for (const k of ["install/skills/WorkOS/SKILL.md", "install/WORKOS/USER/README.md", "install/WORKOS/MEMORY/x.md", "install/WORKOS/VERSION",
      "install/settings.system.json", "install/CLAUDE.template.md", "install/hooks/Safety.test.ts", "WorkOS/Tools/Installer.test.ts"]) {
      expect(placement(k)).toBeNull();
    }
  });
});

describe("verify", () => {
  const VERSION = "9.9.9";
  const files: Record<string, string> = {
    "WorkOS/SKILL.md": "skill\n",
    "install/skills/Research/SKILL.md": "research v9\n",
    "install/WORKOS/TOOLS/Doctor.ts": "doctor\n",
    "install/hooks/Safety.hook.ts": "safety\n",
  };
  const setup = () => {
    const root = mk("root");
    const data = mk("data");
    put(data, `workos-${VERSION}.sha256`, `# version ${VERSION}\n` + Object.entries(files).map(([k, v]) => `${sha(v)}  ${k}`).join("\n") + "\n");
    put(data, "workos-9.9.8.sha256", `# version 9.9.8\n${sha("research v8\n")}  install/skills/Research/SKILL.md\n`);
    put(root, "WORKOS/VERSION", `${VERSION}\n`);
    put(root, "skills/WorkOS/SKILL.md", files["WorkOS/SKILL.md"]);
    put(root, "skills/WorkOS/install/skills/Research/SKILL.md", files["install/skills/Research/SKILL.md"]);
    put(root, "skills/WorkOS/install/WORKOS/TOOLS/Doctor.ts", files["install/WORKOS/TOOLS/Doctor.ts"]);
    put(root, "skills/WorkOS/install/hooks/Safety.hook.ts", files["install/hooks/Safety.hook.ts"]);
    put(root, "skills/Research/SKILL.md", files["install/skills/Research/SKILL.md"]);
    put(root, "WORKOS/TOOLS/Doctor.ts", files["install/WORKOS/TOOLS/Doctor.ts"]);
    put(root, "CLAUDE.md", "# WorkOS 9.9.9 — the work operating system\n");
    process.env.WORKOS_RELEASE_MANIFESTS = data;
    return root;
  };
  const run = (root: string) => verify(root, "/nonexistent-skill-root", "/nonexistent-home");

  test("a complete install is ok, and declined optional areas are not defects", () => {
    const r = run(setup());
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.areas.find((a) => a.area === "hooks")!.installed).toBe(false);
  });

  test("missing, stale and edited files are told apart", () => {
    const root = setup();
    put(root, "hooks/Safety.hook.ts", "safety\n");
    rmSync(join(root, "WORKOS/TOOLS/Doctor.ts"));
    put(root, "skills/Research/SKILL.md", "research v8\n");
    put(root, "skills/WorkOS/SKILL.md", "skill, edited\n");
    const r = run(root);
    expect(r.ok).toBe(false);
    expect(r.areas.find((a) => a.area === "runtime")!.missing).toEqual(["WORKOS/TOOLS/Doctor.ts"]);
    expect(r.areas.find((a) => a.area === "skills")!.stale).toEqual(["skills/Research/SKILL.md"]);
    expect(r.areas.find((a) => a.area === "skill")!.edited).toEqual(["skills/WorkOS/SKILL.md"]);
    expect(r.areas.find((a) => a.area === "hooks")!.ok).toBe(1);
  });

  test("a hook command that runs a missing file is a problem; a .json it reads is not", () => {
    const root = setup();
    put(root, "settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [
      { type: "command", command: `${root}/hooks/Gone.hook.ts` },
      { type: "command", command: `bun ${root}/WORKOS/TOOLS/Doctor.ts --user ${root}/WORKOS/USER/CONFIG/settings.user.json` },
    ] }] } }));
    const r = run(root);
    expect(r.hooks.registered).toBe(2);
    expect(r.hooks.brokenRefs.length).toBe(1);
    expect(r.hooks.brokenRefs[0]).toStartWith("hooks/Gone.hook.ts");
    expect(r.ok).toBe(false);
  });

  test("no marker or no manifest for the version cannot be verified", () => {
    const root = setup();
    put(root, "WORKOS/VERSION", "1.2.3\n");
    expect(run(root).manifest).toBeNull();
    rmSync(join(root, "WORKOS/VERSION"));
    expect(run(root).version).toBeNull();
  });
});

describe("verify on a relocated root", () => {
  test("a hook registered at $HOME/.claude cannot start when the root is elsewhere", () => {
    const root = mkdtempSync(join(tmpdir(), "verify-reloc-"));
    tmp.push(root);
    const data = mkdtempSync(join(tmpdir(), "verify-relocdata-"));
    tmp.push(data);
    put(data, "workos-9.9.9.sha256", `# version 9.9.9\n${sha("s\n")}  WorkOS/SKILL.md\n`);
    process.env.WORKOS_RELEASE_MANIFESTS = data;
    put(root, "WORKOS/VERSION", "9.9.9\n");
    put(root, "skills/WorkOS/SKILL.md", "s\n");
    put(root, "hooks/A.hook.ts", "a\n");
    put(root, "CLAUDE.md", "# WorkOS 9.9.9\n");
    put(root, "settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "$HOME/.claude/hooks/A.hook.ts" }] }] } }));
    const bad = verify(root, "/x", "/some-other-home");
    expect(bad.hooks.brokenRefs.length).toBe(1);
    expect(bad.ok).toBe(false);
    put(root, "settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `${root}/hooks/A.hook.ts` }] }] } }));
    expect(verify(root, "/x", "/some-other-home").ok).toBe(true);
  });
});
