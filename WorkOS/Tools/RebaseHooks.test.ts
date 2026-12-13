import { describe, expect, test } from "bun:test";
import { rebaseHookCommands, rebaseOwnHooks } from "./InstallEngine";

const one = (command: string) => ({ Stop: [{ matcher: "", hooks: [{ type: "command", command }] }] });
const cmd = (h: ReturnType<typeof one>) => h.Stop[0].hooks[0].command;

describe("rebaseHookCommands", () => {
  test("rewrites every $HOME/.claude spelling to the real root", () => {
    for (const c of ["$HOME/.claude/hooks/A.hook.ts", "${HOME}/.claude/hooks/A.hook.ts", "~/.claude/hooks/A.hook.ts"]) {
      expect(cmd(rebaseHookCommands(one(c), "/ws/.claude").hooks as never)).toBe("/ws/.claude/hooks/A.hook.ts");
    }
    expect(cmd(rebaseHookCommands(one("bun $HOME/.claude/WORKOS/TOOLS/X.ts --out $HOME/.claude/settings.json"), "/ws/.claude/").hooks as never))
      .toBe("bun /ws/.claude/WORKOS/TOOLS/X.ts --out /ws/.claude/settings.json");
  });
  test("leaves look-alikes and other paths alone", () => {
    for (const c of ["$HOME/.claude.json", "$HOME/.claudeX/a.ts", "/opt/x.sh", "$HOME/other/.claude/a.ts"]) {
      const r = rebaseHookCommands(one(c), "/ws/.claude");
      expect(r.rebased).toBe(0);
      expect(cmd(r.hooks as never)).toBe(c);
    }
  });
  test("quotes a root a shell would split", () => {
    expect(cmd(rebaseHookCommands(one("$HOME/.claude/hooks/A.hook.ts"), "/my ws/.claude").hooks as never)).toBe("'/my ws/.claude'/hooks/A.hook.ts");
  });
});

describe("rebaseOwnHooks", () => {
  test("moves only the registrations WorkOS ships", () => {
    const existing = { Stop: [{ matcher: "", hooks: [
      { type: "command", command: "$HOME/.claude/hooks/A.hook.ts" },
      { type: "command", command: "$HOME/.claude/hooks/Mine.sh" },
    ] }] };
    const r = rebaseOwnHooks(existing as never, one("$HOME/.claude/hooks/A.hook.ts") as never, "/ws/.claude");
    expect(r.rebased).toBe(1);
    expect(r.hooks.Stop[0].hooks!.map((h) => h.command)).toEqual(["/ws/.claude/hooks/A.hook.ts", "$HOME/.claude/hooks/Mine.sh"]);
    expect(existing.Stop[0].hooks[0].command).toBe("$HOME/.claude/hooks/A.hook.ts");
  });
});
