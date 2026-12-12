/**
 * The memory reviewer reads the principal's whole message (upstream issue #2389): a long message is reviewed in
 * pieces, never cut at 2,000 characters, and a reply made of several text blocks is kept whole, its ending included.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReviewerUserPrompt, extractRecentExchanges } from "./MemoryReviewer";

const ROOT = mkdtempSync(join(tmpdir(), "mr-exchanges-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

type Row = { role: "user" | "assistant"; text: string };
function transcript(rows: Row[]): string {
  const path = join(ROOT, `t-${++n}.jsonl`);
  writeFileSync(path, rows.map((r, i) => JSON.stringify({
    type: r.role, timestamp: new Date(Date.UTC(2026, 11, 12, 9, 0, i)).toISOString(),
    message: { role: r.role, content: [{ type: "text", text: r.text }] },
  })).join("\n") + "\n");
  return path;
}

describe("extractRecentExchanges: the whole message", () => {
  test("a message longer than the cap is reviewed whole, in pieces, with the reply on the last piece", () => {
    const long = "a".repeat(2500) + " THE LAST WORDS MATTER";
    const ex = extractRecentExchanges(transcript([{ role: "user", text: long }, { role: "assistant", text: "noted" }]), 8);
    expect(ex.map((e) => e.user).join("")).toBe(long);
    expect(ex.at(-1)!.assistant).toBe("noted");
    expect(ex.slice(0, -1).every((e) => e.assistant === "")).toBe(true);
    expect(ex.every((e) => e.user.length <= 2000)).toBe(true);
  });

  test("a reply in several text blocks is kept whole, and a long one keeps its ending", () => {
    const ex = extractRecentExchanges(transcript([
      { role: "user", text: "fix it" },
      { role: "assistant", text: "Looking." },
      { role: "assistant", text: "x".repeat(3000) + " CONCLUSION: fixed" },
    ]), 8);
    expect(ex).toHaveLength(1);
    expect(ex[0]!.assistant.startsWith("Looking.")).toBe(true);
    expect(ex[0]!.assistant.endsWith("CONCLUSION: fixed")).toBe(true);
    expect(ex[0]!.assistant.length).toBeLessThanOrEqual(2000);
  });

  test("the piece count is bounded by maxExchanges, newest first", () => {
    const rows: Row[] = [];
    for (let i = 0; i < 5; i++) rows.push({ role: "user", text: `msg ${i}` }, { role: "assistant", text: `ok ${i}` });
    const ex = extractRecentExchanges(transcript(rows), 3);
    expect(ex.map((e) => e.user)).toEqual(["msg 2", "msg 3", "msg 4"]);
  });

  test("the prompt never shows an empty reply line for a continued message", () => {
    const prompt = buildReviewerUserPrompt([{ user: "part one", assistant: "", ts: "t" }, { user: "part two", assistant: "done", ts: "t" }]);
    expect(prompt).toContain("(message continues in the next exchange)");
    expect(prompt).toContain("done");
  });
});
