# Verify

Check whether a landed climb actually made things better where it counts. For a skill, that means the principal complains about it less. An Upgrades record is marked verified only on that evidence.

## Ideal State

- For a skill climb, Errata's before and after complaint rate around the climb's close date is reported, with the windows and output counts behind it. The verdict is `improved`, `no-change`, `worse` or `insufficient-data`.
- For a rule climb, the rule's break count in the v4 report after the change is compared with the one before.
- For eval, ISA and metric climbs, the climb's own measurement is re-run on today's tree and compared with the closed result. A regression is a new hill.
- In WorkOS a skill's complaint rate is complaints filed with `--skill` per Skill-tool call (`Errata.ts impact`); a rule climb has no break count (no v4 report), so it is verified by re-running its own measurement. Either way, `insufficient-data` re-runs the climb's measurement on today's tree and leaves the climb and its Upgrades record unverified.
- `improved` marks the climb verified and its Upgrades record verified. `worse` opens a new climb on the same target with the regression as its first miss. `insufficient-data` says how many more outputs it needs.
- Applied Upgrades from other producers that the survey flagged as never verified get the same treatment when they name a skill.

## Anti-criteria

- Windows shorter than the climb's natural cadence read `insufficient-data`. Say so; never round it up to a verdict.

## Safety gates

- A climb is verified only by an `improved` verdict from the records, the evidence that the target got better where it counts. A passing suite on its own is the climb's result, not its verification. That verdict goes onto the Upgrades record as a note; the record itself reaches `verified` only through a proof whose control arm failed and fixed arm passed on the miss it answers (Review ISA ISC-119, `Review.ts prove`).

## Tool contract

```bash
bun ~/.claude/skills/HillClimb/Tools/HillClimb.ts list
bun ~/.claude/skills/HillClimb/Tools/HillClimb.ts verify <id> [--days 14] [--dry-run]
bun WORKOS/ERRATA/Errata.ts impact --skill <Skill> --since <YYYY-MM-DD> [--days 14] --json
bun WORKOS/ERRATA/Errata.ts impact --landed [--days 14] --json
bun WORKOS/TOOLS/Upgrades.ts note <upgrade-id> --note "<before → after>"   # impact reading, never the status
bun WORKOS/REVIEW/Review.ts prove <upgrade-id>                     # the only path to verified
```

### Intent-to-Flag Mapping

| User says | Flag |
|---|---|
| (default) | `--days 14` windows either side of the close |
| "just look", "don't mark anything" | `--dry-run` |
| "after a month" | `--days 30` |
