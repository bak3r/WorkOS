# WorkOS

**Your AI assistant, with a memory of your job and a habit of proving its work.**

## Why use it

- Every new session starts from zero. Your AI forgets your role, your team, your stack and what you're trying to ship.
- It says "done" when it isn't. "Should work" isn't evidence.
- WorkOS fixes both. The assistant knows your work context every time, and it only calls something done once it has proof.

## What it does

- **Knows your work.** Your role, team, stack, projects and work goals load into every session.
- **Defines "done" first.** Any real task starts with a short list of checkable criteria.
- **Proves it.** Each claim closes on evidence (a test run, a diff, a log line), never on "trust me".
- **Remembers.** It keeps what it learns from each session and builds up a knowledge archive over time.
- **Tracks your work.** It keeps a local task list for reminders, follow-ups and commitments.
- **Reads Jira and GitLab, never writes.** It sees your open MRs and sprint tickets but never changes anything there.
- **Comes with skills.** Research, code-review helpers (MR descriptions, MR comments, QA notes, bug scenarios, review prep, comment pruning), root-cause analysis, red-teaming, test hardening and more.

## How it works

- It runs on top of **Claude Code**: hooks, skills and a system prompt, all plain files you can read.
- **The Algorithm** is the core loop: say what done means → do the work → verify each claim → report.
- **Hooks** add safety guards, verification gates, context loading and memory capture.
- **Your data stays local.** Your context lives in your own config folder, and Jira and GitLab are read-only.

## Get started

1. Clone this repo (`git clone`) somewhere Claude Code can read it. WorkOS installs only from a local clone and never downloads anything itself.
2. In a session, say: **"Read `<clone>/WorkOS/INSTALL.md` and install WorkOS for me."**
3. The installer shows every change before it makes it, then asks you a few questions about your work.

Built for Docker Sandboxes, and it works on any Linux or macOS Claude Code setup. Needs `bun`, `rg` and `jq`.

> ⚠️ The default settings turn on auto mode, because they're meant for an isolated sandbox. On a normal machine, check `WorkOS/install/settings.system.json` before you install.

## Checking an install

Say: **"Read `<clone>/WorkOS/Workflows/Verify.md` and verify my WorkOS install."** Or run `bun <config root>/skills/WorkOS/Tools/Verify.ts` yourself. It is read-only, and it checks every installed file against the release's sha256 manifest. Each file is reported as ok, missing, stale (left over from an older release) or edited. It also checks hook registrations and `CLAUDE.md`.

## Upgrading from an older WorkOS

First bring your clone up to date on the host (`git -C <clone> pull`). Then say: **"Read `<clone>/WorkOS/Workflows/Update.md` and update WorkOS from `<clone>`."**

- Files you never changed are replaced with the new versions.
- A file you edited is kept, with the new version next to it as `<file>.new`.
- Files the new release no longer ships (retired skills, hooks and tools) move to the backup.
- `USER/`, `WORKOS/MEMORY/` and `settings.json` are not overwritten, and `Tools/Rollback.ts` undoes every change.

## What's in 3.0

- **docker-sandbox.** WorkOS runs inside docker-sandbox through the `kits/workos` kit (`sbxc --workos <dir>`). The older docker-sbx setup is no longer supported, which is why this is a major version.
- **Synced with upstream 10.0.215.1.** The newer Constitution and Algorithm, its gates and ISA format, memory and proof, and the skills that are useful for work.
- **Model fallback.** Where the sandbox does not offer Fable, the top model rung uses Opus.
- **WorkOS only.** The installer no longer takes over an older install of the upstream project, and the upstream name appears nowhere in the payload (a test keeps it that way).
- **3.0.2: Anthropic only, no telemetry.** The last code paths for other model vendors are gone, and Claude Code's own telemetry and error reports are off by default (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`).
- **3.0.3: install works in locked-down temp setups.** `install.sh` creates its temp folder under `$TMPDIR`, so a sandbox that blocks the macOS per-user temp folder no longer stops the bootstrap.
- **3.0.4: install and update only from a local clone.** WorkOS never downloads itself. `install.sh` reads the git clone it sits in (or `WORKOS_SRC`) and refuses anything that is not a clone; an update compares your install with the clone's version. Update the clone on the host with `git pull`.
- **3.0.5: verify an install.** `Tools/Verify.ts` and `Workflows/Verify.md` check every installed file against the release's sha256 manifest, then check the hook registrations and `CLAUDE.md`. The overlay's error message also points at the local clone now.
- **3.0.6: hooks run in a docker-sandbox.** When the config root is not `$HOME/.claude`, `InstallHooks.ts` registers hooks at the real root path, and Verify flags any that still point at `$HOME/.claude`.
- **3.0.7: fixes from upstream 10.0.311.1.** Secret scans run again (TruffleHog v3 has no `--verify` flag). Restoring `settings.json` can no longer drop deny rules. Refused memory writes keep their new entries. A memory health check that can't write its log is critical, and the statusline shows an old result as stale. "3 – is that normal?" is no longer a rating. ISAGate warns about criteria and Test Strategy rows under headings the parsers skip, and `IsaCheck conform` checks the `## Harness` block.
- **3.0.8: seven more fixes from upstream 10.0.311.1.** Model JSON with stray braces around it parses. Paged Reads of one file log once, not once per page. Two memory index refreshes can no longer run at the same time. A memory review that fails to start says so. `SystemContext load` pages long files. The integrity, reference and hygiene checks skip backup and synced copies. Accented names make readable file names (Gašper becomes `gasper`, not `ga-per`). The sync base is now 10.0.311.1.

It leaves out what needs macOS, a second AI vendor, a scheduler or personal data: Pulse, voice and texting, the multi-vendor workers and researchers, Fleet, Replay, Census and the other personal-life systems. The full list is in `sync/reports/v8.761.0-to-v10.0.215.1-plan.md`.

## Credits

A work-only fork of Daniel Miessler's open-source personal AI framework. MIT licence; see `LICENSE`.
