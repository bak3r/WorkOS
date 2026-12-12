# Guards — what the code checks behind § Safety gates

SKILL.md § Safety gates states the rule: nothing non-trivial is built without criteria in an ISA, and in a project that has an ISA no change of any size skips it. This file is what code enforces today, and where it does not.

**Code sync refuses (2026-10-24, ISASystem.md § Code sync).** In a project that has an ISA, every change starts and finishes with it, and three checks share one resolver (`WORKOS/TOOLS/IsaGoverning.ts`):

- **Start:** upstream's hooks plugin refuses an Edit of a file governed by an ISA until that ISA was read in the session. **WorkOS does not ship that plugin**, so nothing refuses the first edit here; the rule in SKILL.md is the only guard until the finish check.
- **Finish:** `IsaCodeSyncGate` (first in StopGates, not advisory) blocks a turn that changed governed code (a git-ignored file is never governed code), through a write tool, the shell, a script, an agent or a commit (git says what changed), while its ISA did not change in the same turn. No reply wording clears it.
- **Ship:** upstream's `ReleaseRecord.ts` and CfEnv deploy refuse a release whose ISA did not change with its code. **WorkOS ships neither**: work repos ship through their own merge requests and pipelines, which do not read the ISA.

The two older Development guards below were advisory and were retired with PreToolGuard on 2026-10-24 (native-security); they are kept here as history.

- **`DevelopmentEditGate`** flags the first edit into a project repo until the main thread has called `Skill("Development")` (or the principal typed `/development`) or declared one file trivial through its logged escape hatch (removed with the gate's last traces on 2026-11-15). It does not read the ISA, it exempts subagents, and it fails open on an unreadable transcript.
- **`DevelopmentBuildGuard`** is the ISA check. It applies only to builder agents, codex workers and Workflows aimed at a project tree, and flags them when the project has no ISA.md with criteria or a ladder.
- **Acceptance is checked at run end, not at deploy.** The session records it as `acceptance:` under the ISA's `## Status`. `IsaCheck.ts acceptance <isa> --since <date>` reads that line and exits 1 unless the newest dated verdict is pass or waived and not older than the date; Build and Modify run it before their report. Nothing on a project's own pipeline calls it, so a change merged outside a Development run ships without it.
