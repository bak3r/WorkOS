#!/usr/bin/env bun
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in WORKOS_DIR/WORKOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["WORKOS_DIR", "WORKOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * ArchitectureSummaryGenerator — Generate ARCHITECTURE_SUMMARY.md from source docs
 *
 * Commands:
 *   generate    Generate/regenerate the architecture summary
 *   check       Check if summary is stale (exit 1 if stale, 0 if fresh)
 *
 * Examples:
 *   bun ArchitectureSummaryGenerator.ts generate
 *   bun ArchitectureSummaryGenerator.ts check
 */

import { getClaudeDir, getWorkosDir } from "./Paths";
import { parseArgs } from "util";
import * as fs from "fs";
import * as path from "path";
import { homedir } from "node:os";

// Normalize env path vars that Claude Code injects without shell expansion (WorkOS#1404)
for (const k of ["WORKOS_DIR", "WORKOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


// ============================================================================
// Configuration
// ============================================================================

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const WORKOS_DIR = getWorkosDir();
const ARCH_SOURCE = path.join(WORKOS_DIR, "DOCUMENTATION", "WorkosSystemArchitecture.md");
const SUMMARY_OUTPUT = path.join(WORKOS_DIR, "DOCUMENTATION", "ARCHITECTURE_SUMMARY.md");
const ALGORITHM_DIR = path.join(WORKOS_DIR, "ALGORITHM");
const MEMORY_SYSTEM_DOC = path.join(WORKOS_DIR, "DOCUMENTATION", "Memory", "MemorySystem.md");
const CLAUDE_MD = path.join(getClaudeDir(), "CLAUDE.md");

// ============================================================================
// Version detection (source-of-truth lookups — no hardcoded versions)
// ============================================================================

/** Compare semver strings: returns positive if a > b, negative if a < b */
function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Detect the current Algorithm version by finding the highest vX.Y.Z.md in ALGORITHM/ */
function detectAlgorithmVersion(): string {
  // v6.2.0+: LATEST is the single source of truth. Defensive fallback to
  // highest-semver spec file only if LATEST is missing.
  const latestPath = path.join(ALGORITHM_DIR, "LATEST");
  if (fs.existsSync(latestPath)) {
    const v = fs.readFileSync(latestPath, "utf-8").trim();
    if (/^\d+\.\d+\.\d+$/.test(v)) return v;
  }
  if (!fs.existsSync(ALGORITHM_DIR)) return "unknown";
  const versions = fs
    .readdirSync(ALGORITHM_DIR)
    .map(f => f.match(/^v(\d+\.\d+\.\d+)\.md$/)?.[1])
    .filter((v): v is string => Boolean(v))
    .sort(compareSemver);
  return versions[versions.length - 1] ?? "unknown";
}

/** Detect the system prompt's component version from its frontmatter `version:` line —
 *  the marker BumpSystemPromptVersion.ts owns (a versioning component line). Scoped to the
 *  leading `---` block so a `version:` in the body can't match. */
function detectSystemPromptVersion(): string {
  const spPath = path.join(WORKOS_DIR, "CONSTITUTION.md");
  if (!fs.existsSync(spPath)) return "unknown";
  const lines = fs.readFileSync(spPath, "utf-8").split("\n");
  if (lines[0]?.trim() !== "---") return "unknown";
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") break;
    const m = lines[i]?.match(/^version:\s*(\d+\.\d+\.\d+)\s*$/);
    if (m) return m[1]!;
  }
  return "unknown";
}

/** Detect current Memory version from `**Version:** X.Y` in MemorySystem.md */
function detectMemoryVersion(): string {
  if (!fs.existsSync(MEMORY_SYSTEM_DOC)) return "unknown";
  const content = fs.readFileSync(MEMORY_SYSTEM_DOC, "utf-8");
  const match = content.match(/\*\*Version:\*\*\s*([\d.]+)/);
  return match?.[1] ?? "unknown";
}

/**
 * Detect the WorkOS OS version from the canonical `WORKOS/VERSION` file — the
 * single source of truth (chain A). Falls back to the `# WorkOS X.Y.Z` heading
 * in CLAUDE.md only if VERSION is missing/malformed, so a fresh tree still
 * renders. This collapses the former two-chain drift (2026-07-04): previously
 * this read the hand-typed CLAUDE.md header, which UpdateWorkosVersion never wrote.
 */
function detectWorkosVersion(): string {
  const VERSION_FILE = path.join(WORKOS_DIR, "VERSION");
  if (fs.existsSync(VERSION_FILE)) {
    const v = fs.readFileSync(VERSION_FILE, "utf-8").trim();
    if (/^\d+\.\d+\.\d+$/.test(v)) return v;
  }
  if (!fs.existsSync(CLAUDE_MD)) return "unknown";
  const content = fs.readFileSync(CLAUDE_MD, "utf-8");
  const match = content.match(/^#\s*WorkOS\s+([\d.]+)/m);
  return match?.[1] ?? "unknown";
}

// ============================================================================
// Parsing
// ============================================================================
// v7.0.0 BPE cut: extractSections/extractSubsystems/extractPrinciples deleted.
// Subsystem Reference duplicated CLAUDE.md (both always resident); Founding
// Principles + section list live in the master doc (pull); Instruction
// Hierarchy duplicated the system prompt § Context Hierarchy.

/** Extract the Pipeline Topology section from the architecture doc */
function extractTopology(content: string): string | null {
  const startMarker = "## Pipeline Topology";
  const startIdx = content.indexOf(startMarker);
  if (startIdx === -1) return null;

  // Find the next ## heading after the topology section
  const afterStart = content.indexOf("\n## ", startIdx + startMarker.length);
  const section = afterStart === -1
    ? content.slice(startIdx)
    : content.slice(startIdx, afterStart);

  return section.trim();
}

// The summary is a ROUTER, not an archive: one line per pipeline plus a doc pointer,
// with wiring detail staying in the master doc.
// Pipeline NAMES come from the master doc's topology table (so new pipelines
// surface automatically); descriptions come from this curated map. An unmapped
// pipeline falls back to a truncated master-doc cell and warns on stderr so
// the map gets updated rather than silently drifting.
const PIPELINE_ROUTER: Record<string, { what: string; doc: string }> = {
  "Security": { what: "Constitutional security protocol, native denylist, safety-classifier hooks", doc: "Security/README.md" },
  "Algorithm": { what: "Outcome-driven ISA execution — articulate done, hill-climb, close claims on tool evidence", doc: "Algorithm/AlgorithmSystem.md" },
  "Cortex (Memory)": { what: "Cortex, the memory system — autonomic capture, tiered curation, and retrieval across hot-layer, KNOWLEDGE, LEARNING", doc: "Memory/MemorySystem.md" },
  "Hooks": { what: "Deterministic enforcement and context injection at Claude Code events", doc: "Hooks/HookSystem.md" },
  "Observability": { what: "Tool activity and failures appended to JSONL under MEMORY/OBSERVABILITY/", doc: "Observability/ObservabilitySystem.md" },
  "Work System": { what: "Capture surfaces feeding a local work ledger as system of record; Jira + GitLab read-only context", doc: "Work/WorkSystem.md" },
  "Skills": { what: "Domain capabilities: SKILL.md + workflows + deterministic tools", doc: "Skills/SkillSystem.md" },
  "Config": { what: "settings.json, CLAUDE.md, system prompt — directly edited", doc: "Config/ConfigSystem.md" },
  "Notifications": { what: "Terminal-only — no voice or push channel; long-running work reports in the session", doc: "Notifications/NotificationSystem.md" },
  "Doc Integrity": { what: "SessionEnd-hook cross-reference checks; regenerates this summary from the master doc", doc: "Hooks/HookSystem.md" },
  "Atlas": { what: "Graph-based asset management — the current state of everything owned; `atlas` CLI (owns/blast/exposed)", doc: "Atlas/AtlasSystem.md" },
  "Ledger": { what: "Change-tracking authority — versioning, update registry, integrity gate, deploy events (the APPLIED half of the change pipeline)", doc: "Ledger/LedgerSystem.md" },
};

const ROW_FALLBACK_MAX = 140;

/** Condense the verbatim topology section into a one-line-per-pipeline router */
function condenseTopology(section: string): string {
  const out: string[] = [
    "## Pipeline Router",
    "",
    "One line per pipeline. Full wiring, file inventories, and incident notes: master doc § Pipeline Topology.",
    "",
    "| Pipeline | What it is | Doc |",
    "|----------|------------|-----|",
  ];
  for (const line of section.split("\n")) {
    const m = line.match(/^\| \*\*(.+?)\*\* \| (.+) \|\s*$/);
    if (!m) continue;
    const name = m[1];
    const entry = PIPELINE_ROUTER[name];
    if (entry) {
      out.push(`| **${name}** | ${entry.what} | \`WORKOS/DOCUMENTATION/${entry.doc}\` |`);
    } else {
      console.error(`WARN: pipeline "${name}" missing from PIPELINE_ROUTER map — add a one-liner (fallback used)`);
      let cell = m[2].replace(/\\\|/g, "|").trim();
      if (cell.length > ROW_FALLBACK_MAX) cell = cell.slice(0, ROW_FALLBACK_MAX).replace(/\s+\S*$/, "") + " …";
      out.push(`| **${name}** | ${cell.replace(/\|/g, "\\|")} | master doc |`);
    }
  }
  return out.join("\n");
}

/** Get modification time of a file, or 0 if missing */
function getMtime(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

// ============================================================================
// Generation
// ============================================================================

function generate(): string {
  if (!fs.existsSync(ARCH_SOURCE)) {
    console.error(`ERROR: Architecture source not found: ${ARCH_SOURCE}`);
    process.exit(1);
  }

  const archContent = fs.readFileSync(ARCH_SOURCE, "utf-8");
  const topology = extractTopology(archContent);
  const workosVersion = detectWorkosVersion();
  const algorithmVersion = detectAlgorithmVersion();
  const systemPromptVersion = detectSystemPromptVersion();
  const memoryVersion = detectMemoryVersion();

  // Build the summary — frontmatter first (workos-freshness-v1 convention).
  // Auto-generated derivative; effective freshness inherits from derived_from.
  const nowIso = new Date().toISOString();
  const lines: string[] = [
    "---",
    `last_updated: ${nowIso}`,
    "last_updated_by: ArchitectureSummaryGenerator",
    "convention: workos-freshness-v1",
    "derived_from: WORKOS/DOCUMENTATION/WorkosSystemArchitecture.md",
    "generator: WORKOS/TOOLS/ArchitectureSummaryGenerator.ts",
    "---",
    "",
    "# WorkOS Architecture Summary",
    "",
    "> Auto-generated — do not edit (source + generator in frontmatter).",
    "",
    "## Overview",
    "",
    "WorkOS — a **work operating system** — is the AI harness that moves your work from its current state to its ideal state: an intent engineering platform that captures what you are trying to achieve in your role and conveys that intent to your AI on every task, then verifies the output against it.",
    "Everything below is the machinery of that one loop: Current State → Ideal State via verifiable iteration (ISC). Canonical thesis: `WORKOS/DOCUMENTATION/WorkOs/WorkOsThesis.md`.",
    "",
    `**Current versions:** WorkOS ${workosVersion} | Algorithm v${algorithmVersion} | Constitution v${systemPromptVersion} | Cortex (Memory) v${memoryVersion}`,
    "",
    "Doc routing lives in CLAUDE.md; founding principles + full section map in the master doc.",
    "",
    ...(topology ? [condenseTopology(topology), ""] : []),
    "## Cross-References",
    "",
    "- Full architecture: `WORKOS/DOCUMENTATION/WorkosSystemArchitecture.md`",
    `- Algorithm: \`WORKOS/CONSTITUTION.md\` § The Algorithm and § A run is complete when (version record \`WORKOS/ALGORITHM/v${algorithmVersion}.md\`)`,
    "- ISA format: `WORKOS/DOCUMENTATION/ISA/ISAFormat.md`",
    "- Config system: `WORKOS/DOCUMENTATION/Config/ConfigSystem.md`",
    "",
  ];

  return lines.join("\n");
}

// ============================================================================
// Commands
// ============================================================================

function cmdGenerate(): void {
  const summary = generate();
  fs.writeFileSync(SUMMARY_OUTPUT, summary);
  console.log(`Generated ${SUMMARY_OUTPUT}`);
  console.log(`  ${summary.split("\n").length} lines`);
}

function cmdCheck(): void {
  if (!fs.existsSync(SUMMARY_OUTPUT)) {
    console.log("STALE: Summary does not exist");
    process.exit(1);
  }

  const sourceMtime = getMtime(ARCH_SOURCE);
  const summaryMtime = getMtime(SUMMARY_OUTPUT);
  const claudeMdMtime = getMtime(path.join(getClaudeDir(), "CLAUDE.md"));

  if (sourceMtime > summaryMtime || claudeMdMtime > summaryMtime) {
    console.log("STALE: Source files are newer than summary");
    process.exit(1);
  }

  // Version drift check: the master doc shouldn't mention an older Algorithm version than ALGORITHM/
  // Only Algorithm-QUALIFIED mentions count ("Algorithm v8.4.0", "ALGORITHM/v8.4.0.md") — the doc
  // legitimately cites hook/Memory/Bunker versions and historical notes, and a bare-semver match
  // flagged all of them as drift, making --check permanently fail (public issue #1501).
  const archContent = fs.readFileSync(ARCH_SOURCE, "utf-8");
  const current = detectAlgorithmVersion();
  const cited = [...archContent.matchAll(/(?:Algorithm\s+v|ALGORITHM\/v)(\d+\.\d+\.\d+)/gi)].map(m => m[1]);
  const stale = cited.filter(v => compareSemver(v, current) < 0);
  if (stale.length > 0) {
    console.log(`STALE: WorkosSystemArchitecture.md references older Algorithm version(s) ${[...new Set(stale)].join(", ")} — current is v${current}`);
    process.exit(1);
  }

  console.log("FRESH: Summary is up to date");
  process.exit(0);
}

// ============================================================================
// CLI Entry
// ============================================================================

const { positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  strict: false,
});

const command = positionals[0];

switch (command) {
  case "generate":
    cmdGenerate();
    break;
  case "check":
    cmdCheck();
    break;
  default:
    console.log(`Usage: bun ArchitectureSummaryGenerator.ts <command>

Commands:
  generate    Generate/regenerate ARCHITECTURE_SUMMARY.md
  check       Check if summary is stale (exit 1 if stale)`);
    process.exit(command ? 1 : 0);
}
