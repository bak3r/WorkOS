import { describe, expect, test } from "bun:test";
import { isNotMeasured } from "./not-measured";

describe("isNotMeasured", () => {
  test("a skipped check with no findings measured nothing", () => {
    expect(isNotMeasured({ blockingCount: 0, infoCount: 0, note: "skipped — settings.json missing" })).toBe(true);
  });
  test("a check that looked and found nothing is a real pass", () => {
    expect(isNotMeasured({ blockingCount: 0, infoCount: 0, note: "54 SKILL.md validated" })).toBe(false);
    expect(isNotMeasured({ blockingCount: 0, infoCount: 0 })).toBe(false);
  });
  test("findings always win over a skipped note", () => {
    expect(isNotMeasured({ blockingCount: 1, infoCount: 0, note: "skipped partly" })).toBe(false);
    expect(isNotMeasured({ blockingCount: 0, infoCount: 2, note: "skipped partly" })).toBe(false);
  });
  test("only a leading word counts", () => {
    expect(isNotMeasured({ blockingCount: 0, infoCount: 0, note: "3 lanes, none skipped" })).toBe(false);
    expect(isNotMeasured({ blockingCount: 0, infoCount: 0, note: "skippedness" })).toBe(false);
  });
});
