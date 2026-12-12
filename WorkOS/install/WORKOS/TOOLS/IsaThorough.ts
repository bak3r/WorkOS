#!/usr/bin/env bun
/**
 * IsaThorough.ts — how thoroughly an ISA articulates its ideal state, as a 0–10 score with every gap phrased as a question.
 *
 * ISAFormat § Thoroughness. The scorer is lib/IsaThoroughness.ts;
 * `IsaAlign.ts status` reads the same score, so a non-complete ISA below its bar owes a `deepen` Discuss round.
 *
 *   score <isa> [--json] [--write]
 *       The deterministic score over coverage, precision, accuracy, coherence and unknowns, its bar
 *       (7.0 project and system, 5.0 task) and the gaps. `--write` sets the frontmatter `thoroughness:`
 *       key and nothing else. (Upstream's `--judge` Assay pass is not ported: WorkOS has no Assay engine.)
 *   gate <isa> [--json]
 *       Development Build's first move. Exit 1 when a project or system ISA scores below its bar with no
 *       `discuss skipped` Decisions row dated today or later; exit 0 otherwise (task ISAs are advisory).
 *   sweep [--scope project|system|task] [--json]
 *       Scores every ISA in scope the bar applies to, thinnest first.
 *
 * Exit codes: 0 ok · 1 below the bar (gate) · 2 bad input.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { invariant } from "./Invariant";
import { discover, type Scope } from "./IsaLadder";
import { latestSkip } from "./IsaAlign";
import { isaBody } from "./lib/IsaClaims";
import { scoreText, type Thoroughness } from "./lib/IsaThoroughness";

/** The same ISA text with the frontmatter `thoroughness:` key set; the body bytes are unchanged. */
export function withStamp(text: string, t: Thoroughness, date: string): string {
  const stamp = `thoroughness: "${t.score}/10 (bar ${t.bar.toFixed(1)}, ${date})"`;
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  invariant(!!m, "IsaThorough: an ISA without frontmatter cannot be stamped");
  const fm = m![1]!;
  const next = /^thoroughness:.*$/m.test(fm) ? fm.replace(/^thoroughness:.*$/m, () => stamp) : `${fm}\n${stamp}`;
  const out = text.replace(m![0], () => m![0].replace(fm, () => next));
  invariant(isaBody(out) === isaBody(text), "IsaThorough: stamping changed the ISA body");
  return out;
}

export interface GateResult { pass: boolean; score: number; bar: number; reason: string }
export function gateText(text: string, path: string, today: string): GateResult {
  const t = scoreText(text, path);
  if (!t.applies) return { pass: true, score: t.score, bar: t.bar, reason: "complete, frozen, or an archived task ISA" };
  if (t.score >= t.bar) return { pass: true, score: t.score, bar: t.bar, reason: "at or above the bar" };
  if (t.scale === "task") return { pass: true, score: t.score, bar: t.bar, reason: "task ISA below the bar: advisory" };
  const skip = latestSkip(text);
  if (skip && skip >= today) return { pass: true, score: t.score, bar: t.bar, reason: `discuss skipped ${skip}` };
  return { pass: false, score: t.score, bar: t.bar, reason: `${t.score}/10 below the ${t.bar.toFixed(1)} bar: run Skill("ISA","discuss <isa>") in deepen mode, or log "discuss skipped" in Decisions` };
}

export interface SweepRow { path: string; score: number; bar: number; scale: string; top: string }

function today(): string { return new Date().toLocaleDateString("en-CA"); }
function readIsa(p: string): string {
  if (!existsSync(p)) { console.error(`IsaThorough: no such file ${p}`); process.exit(2); }
  return readFileSync(p, "utf8");
}

function printScore(path: string, t: Thoroughness): void {
  console.log(`${path}: ${t.score}/10 (bar ${t.bar.toFixed(1)}, ${t.scale}${t.applies ? "" : ", not held to the bar"})`);
  console.log("  " + Object.entries(t.dimensions).map(([d, v]) => `${d} ${Math.round(v * 100)}%`).join(" · "));
  for (const g of t.gaps) console.log(`  - ${g.dimension}: ${g.text}`);
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const json = rest.includes("--json");
  const target = rest.find((a) => !a.startsWith("--") && !["project", "system", "task"].includes(a));
  if (cmd === "score" && target) {
    const text = readIsa(target);
    const t = scoreText(text, target);
    if (rest.includes("--write")) writeFileSync(target, withStamp(text, t, today()));
    if (json) console.log(JSON.stringify({ path: target, ...t }));
    else printScore(target, t);
    return 0;
  }
  if (cmd === "gate" && target) {
    const g = gateText(readIsa(target), target, today());
    if (json) console.log(JSON.stringify({ path: target, ...g }));
    else console.log(`${g.pass ? "PASS" : "BELOW BAR"} ${target}: ${g.reason}`);
    return g.pass ? 0 : 1;
  }
  if (cmd === "sweep") {
    const at = rest.indexOf("--scope");
    const scope = (at >= 0 ? rest[at + 1] : "project") as Scope;
    if (!["project", "system", "task"].includes(scope)) { console.error("IsaThorough: --scope must be project, system or task"); return 2; }
    const unreadable: string[] = [];
    const rows: SweepRow[] = [];
    const seen = new Set<string>();
    for (const p of discover(scope, unreadable)) {
      // Resolve aliases so a project reached by two paths is scored once.
      let real = p;
      try { real = realpathSync(p); } catch { /* unreadable below */ }
      if (seen.has(real)) continue;
      seen.add(real);
      let text: string;
      try { text = readFileSync(p, "utf8"); } catch { unreadable.push(p); continue; }
      const t = scoreText(text, p);
      if (!t.applies) continue;
      rows.push({ path: p, score: t.score, bar: t.bar, scale: t.scale, top: t.gaps[0]?.text ?? "no gaps" });
    }
    rows.sort((a, b) => a.score - b.score);
    const thin = rows.filter((r) => r.score < r.bar).length;
    if (json) console.log(JSON.stringify({ ok: true, scope, scored: rows.length, thin, unreadable: unreadable.length, rows }));
    else {
      console.log(`${rows.length} ${scope} ISAs scored, ${thin} below the bar${unreadable.length ? `, ${unreadable.length} unreadable` : ""}`);
      for (const r of rows) console.log(`  ${r.score < r.bar ? "✗" : "✓"} ${r.score.toFixed(1)}  ${r.path.replace(homedir(), "~")}  ${r.score < r.bar ? r.top : ""}`);
    }
    return 0;
  }
  console.error("usage: IsaThorough.ts score <isa> [--json] [--write] | gate <isa> [--json] | sweep [--scope project|system|task] [--json]");
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
