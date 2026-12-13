# Verify — check that every WorkOS file is installed correctly

Run this after an install or an update, or whenever something seems off. It is read-only: it changes nothing.

## Run it

```
bun <configRoot>/skills/WorkOS/Tools/Verify.ts --config-root <configRoot>
```

In a docker-sandbox the config root is `$WORKOS_HOME/.claude` (`DetectEnv` reports it as `configRoot`). Add `--files` to list every problem file, or `--json` for machine-readable output.

## What it checks

It reads the installed version from `<configRoot>/WORKOS/VERSION`, loads that version's release manifest (`Tools/data/workos-<version>.sha256`, a sha256 for every file the release ships), and compares each installed file with it:

| Area | Where | Required |
|---|---|---|
| skill | `skills/WorkOS/` (what `install.sh` placed) | yes |
| skills | `skills/<name>/` (the skills library) | yes |
| runtime | `WORKOS/` except `USER/` and `MEMORY/` | yes |
| hooks | `hooks/` | only if hooks were installed |
| agents, commands | `agents/`, `commands/` | only if those components were installed |

Each file comes out as one of:

- **ok**: the bytes this release ships, or the same file with your names filled in by `Substitute.ts`.
- **missing**: not there.
- **stale**: the copy an older release shipped, so an update did not reach it.
- **edited**: matches no release, so it was changed after install.

It also checks that every hook command in `settings.json` runs a file that exists, and that `CLAUDE.md` carries the WorkOS block. Test files are never deployed, so they are skipped.

## Reading the result

Exit 0 means installed correctly; edited files are warnings only. Exit 1 means something is missing, stale or broken. Exit 2 means it cannot verify: no install marker, or no manifest for that version.

| Result | Fix |
|---|---|
| missing or stale files in skills, runtime, hooks, agents or commands | Run the update again from the local clone (`Workflows/Update.md`); its overlay restores them. A brand-new install that is missing files: re-run `DeployCore.ts --apply` (Setup step 4.5). |
| missing files in skill | Re-run the bootstrap from the local clone: `bash <clone>/WorkOS/install/install.sh`. |
| a hook command points at a missing file, or at `$HOME/.claude` on a relocated root (docker-sandbox) | Re-run `InstallHooks.ts --apply`. It removes retired registrations, and on a root that is not `$HOME/.claude` it moves WorkOS hooks to the absolute root path, like `env.WORKOS_DIR` and the statusline. |
| CLAUDE.md has no WorkOS block | `bun Tools/ActivateImports.ts --apply`. |
| edited files | Usually your own changes, which updates keep on purpose. Check each one; if a `<file>.new` sits beside it, merge it as in Update step 3. |
| no manifest for the version | The skill and the install marker come from different releases: re-run the bootstrap from the clone. |

Report the summary line and each problem to the user. Do not call an install or update done while Verify exits 1.
