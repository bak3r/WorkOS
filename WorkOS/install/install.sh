#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════
#   WorkOS — Bootstrap Installer (local clone only)
#   bash <clone>/WorkOS/install/install.sh        (or WORKOS_SRC=<clone> bash install.sh)
#
#   Unlike a whole-harness install, this does NOT clobber your setup.
#   It drops the WorkOS skill into your existing harness, then hands off
#   to the agentic `/WorkOS setup`, which (with your permission) does the
#   conflict detection, the principal conversation, the TELOS work-goals
#   interview (role now + where you want to be), pulls in any sources you provide, and
#   wires hooks — adapting to YOUR OS and harness as it goes.
#
#   What this script does (the bootstrap only):
#     1. Verifies prerequisites (bash, tar; offers to install bun)
#     2. Detects your harness + any existing WorkOS install (no clobber)
#     3. Reads WorkOS from a LOCAL CLONE of the WorkOS git repository
#     4. Places the WorkOS skill additively into your skills dir
#     5. Hands off to `/WorkOS setup` (the agentic onboarding)
#
#   Source: always a local git clone, never a download. WorkOS does not fetch
#   anything from GitHub (or anywhere else) to install or update; the sandbox it
#   targets has no route out. Get a newer version by updating the clone on the
#   host (`git -C <clone> pull`, or check out a release tag), then run this
#   script again. The clone is:
#     • WORKOS_SRC, when set — the clone's root (the directory holding .git
#       and the WorkOS/ skill dir); or else
#     • the clone this script sits in (<clone>/WorkOS/install/install.sh).
#   A directory that is not a git clone, or carries no WorkOS VERSION marker,
#   is refused. The installed copy under <config root>/skills/WorkOS/ is not a
#   clone, so run the script from the clone (or set WORKOS_SRC).
# ═══════════════════════════════════════════════════════════════════
set -euo pipefail

# Where the WorkOS skill dir lives inside the clone:
WORKOS_RELEASE_SUBPATH="${WORKOS_RELEASE_SUBPATH:-WorkOS}"
# ─── Source resolution — a local clone, nothing else ─────────────
if [ -z "${WORKOS_SRC:-}" ]; then
  # <clone>/WorkOS/install/install.sh → <clone>
  SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  WORKOS_SRC="$(cd "$SELF_DIR/../.." && pwd)"
fi
WORKOS_SRC="${WORKOS_SRC%/}"
if [ ! -e "$WORKOS_SRC/.git" ]; then
  printf 'FATAL: %s is not a local clone of the WorkOS repository (no .git).\n' "$WORKOS_SRC" >&2
  printf 'FATAL: clone the WorkOS repo on the host, then run <clone>/%s/install/install.sh (or set WORKOS_SRC=<clone>).\n' "$WORKOS_RELEASE_SUBPATH" >&2
  exit 1
fi
SRC_VERSION_FILE="$WORKOS_SRC/$WORKOS_RELEASE_SUBPATH/install/WORKOS/VERSION"
if [ ! -f "$SRC_VERSION_FILE" ]; then
  printf 'FATAL: no WorkOS VERSION marker at %s — is %s a WorkOS clone?\n' "$SRC_VERSION_FILE" "$WORKOS_SRC" >&2
  exit 1
fi
# The tag is a label only: the version the clone actually carries.
WORKOS_TAG="v$(tr -d '[:space:]' < "$SRC_VERSION_FILE")"
# The clone's commit, for the record (git may be absent; the label then omits it).
WORKOS_COMMIT="$(git -C "$WORKOS_SRC" rev-parse HEAD 2>/dev/null || true)"
# Harden the version label before it is used ANYWHERE: it flows into messages
# and file names below. A hostile VERSION marker (e.g.
# $'1\n...') must never reach those sinks, so allow only a tag charset
# and reject empty. Runs before the first interpolation on purpose.
case "$WORKOS_TAG" in
  ""|*[!A-Za-z0-9._-]*)
    printf 'FATAL: WORKOS_TAG is empty or contains disallowed characters; refusing to continue: %s\n' \
      "$(printf '%s' "$WORKOS_TAG" | tr -d '\n\r' | cut -c1-80)" >&2
    exit 1 ;;
esac
WORKOS_VERSION="${WORKOS_TAG#v}"
# Target skills dir (auto-detected below; override to force).
WORKOS_SKILLS_DIR="${WORKOS_SKILLS_DIR:-}"
DRY_RUN="${DRY_RUN:-0}"

# ─── Colors / helpers ────────────────────────────────────────────
if [ -t 1 ]; then
  BLUE='\033[38;2;59;130;246m'; LIGHT_BLUE='\033[38;2;147;197;253m'
  DARK_BLUE='\033[38;2;29;78;216m'; GREEN='\033[38;2;34;197;94m'; YELLOW='\033[38;2;234;179;8m'
  RED='\033[38;2;239;68;68m'; DIM='\033[38;2;71;85;105m'; RESET='\033[0m'; BOLD='\033[1m'
else
  BLUE='' LIGHT_BLUE='' DARK_BLUE='' GREEN='' YELLOW='' RED='' DIM='' RESET='' BOLD=''
fi
info()    { printf "  ${BLUE}ℹ${RESET} %b\n" "$1"; }
success() { printf "  ${GREEN}✓${RESET} %b\n" "$1"; }
warn()    { printf "  ${YELLOW}⚠${RESET} %b\n" "$1"; }
error()   { printf "  ${RED}✗${RESET} %b\n" "$1" >&2; }
step()    { printf "\n${BOLD}${LIGHT_BLUE}▸ %s${RESET}\n" "$1"; }
run()     { if [ "$DRY_RUN" = "1" ]; then echo "  [DRY-RUN] $*"; else "$@"; fi; }

printf "\n  ${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}\n"
printf "  ${BOLD}${DARK_BLUE}Work${BLUE}O${LIGHT_BLUE}S${RESET}   ${BOLD}the work operating system${RESET}      ${DIM}current state ${BLUE}→${DIM} ideal state${RESET}   ${DIM}·${RESET}   ${LIGHT_BLUE}v%s bootstrap${RESET}\n" "$WORKOS_VERSION"
printf "  ${LIGHT_BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}\n\n"
[ "$DRY_RUN" = "1" ] && warn "DRY-RUN mode — no changes will be made."

# ─── Install ledger (same contract as Tools/lib/ledger.ts) ─────────
# Every change this bootstrap makes to the config root is backed up under
# <root>/.workos-backup/<run>/ and logged to <root>/WORKOS/install-manifest.jsonl, so
# `bun Tools/Rollback.ts` can undo the whole install — including this script's part.
# The run id is WORKOS_INSTALL_RUN, else .workos-backup/current-run, else a new one.
# A current-run older than WORKOS_RUN_MAX_AGE_HOURS (default 24) is a run an earlier
# install never closed: joining it would file this install's changes under that run,
# so one Rollback would undo both installs (2026-11-24: a 1.0.0 run from October was
# still open at the 2.0.0 upgrade). Such a run is left intact and a new one starts.
# Same rule as Tools/lib/ledger.ts currentRun.
run_is_stale() {
  # Only timestamp ids (YYYY-MM-DDTHH-MM-SS...) can age; a custom id never goes stale.
  case "$1" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]-[0-9][0-9]-[0-9][0-9]*) ;; *) return 1 ;; esac
  local hours="${WORKOS_RUN_MAX_AGE_HOURS:-24}" cutoff
  cutoff="$(date -u -d "${hours} hours ago" +%Y-%m-%dT%H-%M-%S 2>/dev/null \
    || date -u -v-"${hours}"H +%Y-%m-%dT%H-%M-%S 2>/dev/null || true)"
  [ -n "$cutoff" ] || return 1
  # Fixed-width UTC timestamps compare correctly as strings.
  [[ "${1:0:19}" < "$cutoff" ]]
}
json_str() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
ledger_init() {
  LEDGER_ROOT="$(dirname "$WORKOS_SKILLS_DIR")"
  local cur="$LEDGER_ROOT/.workos-backup/current-run"
  if [ -n "${WORKOS_INSTALL_RUN:-}" ]; then LEDGER_RUN="$WORKOS_INSTALL_RUN"
  elif [ -f "$cur" ] && ! run_is_stale "$(tr -d '[:space:]' < "$cur")"; then LEDGER_RUN="$(tr -d '[:space:]' < "$cur")"
  else
    if [ -f "$cur" ]; then
      warn "Install run $(tr -d '[:space:]' < "$cur") was never closed — leaving its backup as is and starting a new run."
    fi
    LEDGER_RUN="$(date -u +%Y-%m-%dT%H-%M-%S-000Z)"
    mkdir -p "$LEDGER_ROOT/.workos-backup" && printf '%s\n' "$LEDGER_RUN" > "$cur"
  fi
  case "$LEDGER_RUN" in ""|*[!A-Za-z0-9._-]*) error "bad install run id: $LEDGER_RUN"; exit 1 ;; esac
  LEDGER_BACKUP="$LEDGER_ROOT/.workos-backup/$LEDGER_RUN"
  LEDGER_MANIFEST="$LEDGER_ROOT/WORKOS/install-manifest.jsonl"
  if [ ! -d "$LEDGER_ROOT/WORKOS" ]; then
    mkdir -p "$LEDGER_ROOT/WORKOS"
    ledger_line add WORKOS "" dir "runtime dir (created to hold the install manifest)"
  fi
}
# ledger_line <action> <root-relative path> [backup rel] [kind] [detail]
ledger_line() {
  local b="" k="" d=""
  [ -n "${3:-}" ] && b=",\"backup\":\"$(json_str "$3")\""
  [ -n "${4:-}" ] && k=",\"kind\":\"$4\""
  [ -n "${5:-}" ] && d=",\"detail\":\"$(json_str "$5")\""
  printf '{"ts":"%s","run":"%s","tool":"install.sh","action":"%s","path":"%s"%s%s%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$LEDGER_RUN" "$1" "$(json_str "$2")" "$b" "$k" "$d" >> "$LEDGER_MANIFEST"
}
# Was <rel> added by THIS run already (a re-run of the bootstrap inside one install)?
ledger_added_this_run() {
  [ -f "$LEDGER_MANIFEST" ] && grep -F "\"run\":\"$LEDGER_RUN\"" "$LEDGER_MANIFEST" | grep -qF "\"action\":\"add\",\"path\":\"$1\""
}

# ─── Step 1: Prereqs ─────────────────────────────────────────────
step "1/5  Checking prerequisites"
OS="$(uname -s)"
case "$OS" in
  Darwin) info "Platform: macOS" ;;
  Linux)  info "Platform: Linux" ;;
  *)      warn "Unrecognized OS: $OS — proceeding; the setup will adapt." ;;
esac

need() { command -v "$1" >/dev/null 2>&1 && success "$1 ($(command -v "$1"))" || { error "Required: $1"; return 1; }; }
FAIL=0
need bash || FAIL=1
need tar  || FAIL=1
[ $FAIL -ne 0 ] && { error "Install the missing prerequisites and re-run."; exit 1; }

# WorkOS needs bun >= 1.2.21: hooks use Bun.YAML (added in 1.2.21), and bun.lock
# uses the v6 lockfile format, which bun < 1.2 cannot parse. So we require bun AND
# a modern-enough bun — auto-installing (which pulls the latest) via the same
# official installer whether bun is absent OR too old.
BUN_MIN_MAJOR=1
BUN_MIN_MINOR=2
BUN_MIN_PATCH=21
BUN_MIN="${BUN_MIN_MAJOR}.${BUN_MIN_MINOR}.${BUN_MIN_PATCH}"
bun_too_old() {
  # returns 0 (true) when the installed bun is older than $BUN_MIN
  local v major minor patch
  v="$(bun --version 2>/dev/null | head -n1 | tr -d '[:space:]' || true)"
  [ -z "$v" ] && return 0
  major="${v%%.*}"; minor="${v#*.}"; patch="${minor#*.}"; minor="${minor%%.*}"; patch="${patch%%[!0-9]*}"
  case "$major" in ''|*[!0-9]*) return 0 ;; esac
  case "$minor" in ''|*[!0-9]*) minor=0 ;; esac
  case "$patch" in ''|*[!0-9]*) patch=0 ;; esac
  [ "$major" -ne "$BUN_MIN_MAJOR" ] && { [ "$major" -lt "$BUN_MIN_MAJOR" ]; return; }
  [ "$minor" -ne "$BUN_MIN_MINOR" ] && { [ "$minor" -lt "$BUN_MIN_MINOR" ]; return; }
  [ "$patch" -lt "$BUN_MIN_PATCH" ]
}
install_bun() {
  # Dry-run must simulate end-to-end: the run wrapper suppresses the install,
  # so the postcondition check would abort the simulation (Forge audit, 2026-07-30).
  if [ "$DRY_RUN" = "1" ]; then info "[DRY-RUN] Would install bun (curl -fsSL https://bun.sh/install | bash)"; return 0; fi
  if [ "${WORKOS_AUTO_INSTALL_BUN:-1}" = "1" ] && [ -z "${CI:-}" ] && [ -t 0 ]; then
    info "Installing bun..."
    run bash -c "curl -fsSL https://bun.sh/install | bash"
    [ -f "$HOME/.bun/bin/bun" ] && export PATH="$HOME/.bun/bin:$PATH" && hash -r && success "bun installed" \
      || { error "bun install failed"; exit 1; }
  else
    error "Install bun ≥ ${BUN_MIN} first:  ${BOLD}curl -fsSL https://bun.sh/install | bash${RESET}"; exit 1
  fi
}

if ! command -v bun >/dev/null 2>&1; then
  warn "bun not found — WorkOS tools need it."
  install_bun
elif bun_too_old; then
  warn "bun $(bun --version 2>/dev/null) is too old — WorkOS needs bun ≥ ${BUN_MIN} (Bun.YAML in hooks, v6 bun.lock format)."
  install_bun
fi
if [ "$DRY_RUN" != "1" ] && bun_too_old; then
  error "bun is still older than ${BUN_MIN} ($(bun --version 2>/dev/null)). Upgrade with ${BOLD}bun upgrade${RESET} and re-run."; exit 1
fi
success "bun ($(command -v bun), v$(bun --version 2>/dev/null))"

# ─── Step 2: Detect harness (no clobber) ─────────────────────────
step "2/5  Detecting your harness"
if [ -z "$WORKOS_SKILLS_DIR" ]; then
  # An explicit CLAUDE_CONFIG_DIR always wins; then WORKOS_HOME, set by docker-sandbox's
  # kits/workos, whose ~/.claude is only symlinks into $WORKOS_HOME/.claude — same
  # rule as Tools/DetectEnv.ts configRoot.
  if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then WORKOS_SKILLS_DIR="${CLAUDE_CONFIG_DIR%/}/skills"
  elif [ -n "${WORKOS_HOME:-}" ]; then WORKOS_SKILLS_DIR="${WORKOS_HOME%/}/.claude/skills"
  elif [ -d "$HOME/.claude" ]; then WORKOS_SKILLS_DIR="$HOME/.claude/skills"
  elif [ -d "$HOME/.config/claude" ]; then WORKOS_SKILLS_DIR="$HOME/.config/claude/skills"
  else WORKOS_SKILLS_DIR="$HOME/.claude/skills"; fi
fi
info "Skills dir: ${BOLD}${WORKOS_SKILLS_DIR/#$HOME/~}${RESET}"
# An existing install marker makes this an UPDATE, not a first install (Step 5).
INSTALLED_VERSION=""
INSTALLED_MARKER="$(dirname "$WORKOS_SKILLS_DIR")/WORKOS/VERSION"
[ -f "$INSTALLED_MARKER" ] && INSTALLED_VERSION="$(tr -d '[:space:]' < "$INSTALLED_MARKER")"
if [ -n "$INSTALLED_VERSION" ]; then
  info "Installed WorkOS: ${BOLD}v${INSTALLED_VERSION}${RESET} → this run brings ${BOLD}${WORKOS_TAG}${RESET}"
elif [ -z "${CLAUDE_CONFIG_DIR:-}" ] && [ -z "${WORKOS_HOME:-}" ]; then
  # No marker and no explicit root: the default ~/.claude may be the wrong place.
  warn "No WorkOS install found here and CLAUDE_CONFIG_DIR is unset. If WorkOS lives elsewhere, stop and re-run with CLAUDE_CONFIG_DIR=<config root>."
fi
TARGET="$WORKOS_SKILLS_DIR/WorkOS"
if [ -e "$TARGET" ]; then
  info "Existing WorkOS skill found — it will be backed up AFTER the clone is checked."
else
  success "No existing WorkOS skill — clean drop-in."
fi

# ─── Step 3: Read WorkOS from the local clone ────────────────────
step "3/5  Reading WorkOS ${WORKOS_TAG} from the local clone"
# The EXIT trap also restores the backed-up skill if we die MID-PLACEMENT —
# command failure alone was handled, but SIGINT/SIGTERM during the copy left
# no active skill despite the transactional promise (Forge audit, 2026-07-30).
PLACEMENT_BACKUP=""
PLACEMENT_DONE=0
restore_on_abort() {
  if [ -n "$PLACEMENT_BACKUP" ] && [ "$PLACEMENT_DONE" = "0" ] && [ -d "$PLACEMENT_BACKUP" ]; then
    rm -rf "$TARGET" 2>/dev/null || true
    mv "$PLACEMENT_BACKUP" "$TARGET" 2>/dev/null || true
    echo "Aborted mid-placement — previous WorkOS skill restored from backup." >&2
  fi
}
# Signals must EXIT (which fires the EXIT trap above) — a handler that merely
# restores would let bash resume the script afterward and reinstall over the
# restored backup (bash defers traps until the foreground child returns).
trap restore_on_abort EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
info "Local clone: ${WORKOS_SRC/#$HOME/~}"
SRC_SKILL="$WORKOS_SRC/$WORKOS_RELEASE_SUBPATH"
[ -d "$SRC_SKILL" ] || { error "WorkOS skill not found at $SRC_SKILL"; exit 1; }
if [ -n "$WORKOS_COMMIT" ]; then
  success "Using ${WORKOS_TAG} from the local clone (commit ${WORKOS_COMMIT})"
  if [ -n "$(git -C "$WORKOS_SRC" status --porcelain 2>/dev/null || true)" ]; then
    warn "The clone has uncommitted changes — they will be installed as they are."
  fi
else
  success "Using ${WORKOS_TAG} from the local clone"
fi

# Back up the existing skill ONLY now that a usable source is in hand. Doing this
# in Step 2 meant any Step 3 failure — a missing skill dir in the clone
# — left the user with no active WorkOS skill and a
# backup directory they had to find themselves.
[ "$DRY_RUN" = "1" ] || ledger_init
SKILL_REL="skills/WorkOS"
case "$TARGET" in "${LEDGER_ROOT:-/nonexistent}"/*) SKILL_REL="${TARGET#"$LEDGER_ROOT"/}" ;; esac
if [ -e "$TARGET" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    run mv "$TARGET" "<config root>/.workos-backup/<run>/$SKILL_REL"
  elif ledger_added_this_run "$SKILL_REL" && diff -rq -x '*.test.ts' "$SRC_SKILL" "$TARGET" >/dev/null 2>&1; then
    # Placed by this same install run from this same source — an exact copy of what
    # is about to be placed again, so deleting it loses nothing. Anything else is
    # backed up: the ledger alone once deleted a real previous skill when a stale
    # run made it look "added this run" (2026-11-24).
    rm -rf "$TARGET"
  else
    SKILL_BACKUP_REL="$SKILL_REL"
    # A second bootstrap in one run must not nest inside (or clobber) the first backup.
    [ -e "$LEDGER_BACKUP/$SKILL_BACKUP_REL" ] && SKILL_BACKUP_REL="$SKILL_REL.$(date -u +%Y%m%dT%H%M%S)"
    warn "Existing WorkOS skill — moving ONLY it to .workos-backup/$LEDGER_RUN/ (your other files are untouched)."
    mkdir -p "$(dirname "$LEDGER_BACKUP/$SKILL_BACKUP_REL")"
    ledger_line move-to-backup "$SKILL_REL" ".workos-backup/$LEDGER_RUN/$SKILL_BACKUP_REL" dir "previous WorkOS skill"
    mv "$TARGET" "$LEDGER_BACKUP/$SKILL_BACKUP_REL"
    PLACEMENT_BACKUP="$LEDGER_BACKUP/$SKILL_BACKUP_REL"
  fi
fi

# ─── Step 4: Place the skill (additive) ──────────────────────────
step "4/5  Installing the WorkOS skill (additive — nothing else touched)"
run mkdir -p "$WORKOS_SKILLS_DIR"
# Transactional placement: a failed copy (permissions, disk, interrupt) must
# restore the backup instead of leaving no active skill (Forge audit, 2026-07-30).
if [ "$DRY_RUN" = "1" ]; then
  run cp -R "$SRC_SKILL" "$TARGET"
else
  ledger_added_this_run "$SKILL_REL" || ledger_line add "$SKILL_REL" "" dir "WorkOS skill (bootstrap)"
  if ! cp -R "$SRC_SKILL" "$TARGET"; then
    if [ -n "$PLACEMENT_BACKUP" ] && [ -d "$PLACEMENT_BACKUP" ]; then
      rm -rf "$TARGET" 2>/dev/null || true
      mv "$PLACEMENT_BACKUP" "$TARGET"
      error "Skill copy failed — previous installation RESTORED from backup. Fix the underlying error (disk space? permissions?) and re-run."
    else
      error "Skill copy failed and no backup exists — re-run the installer after fixing the underlying error."
    fi
    exit 1
  fi
  # Test files are for the source tree; in the config root a `bun test` would pick
  # them up, and DeployCore never deploys tests either.
  find "$TARGET" -name '*.test.ts' -type f -delete 2>/dev/null || true
fi
PLACEMENT_DONE=1
success "WorkOS skill placed at ${TARGET/#$HOME/~}"

# Interceptor verification captures must never ride into a user's backup commit
# (public issue #1566, @xmasyx): keeping the config root under git with a private
# remote is common, and captures can contain authenticated pages. Name-anchored,
# NOT extension-anchored — both .png and .jpg captures have been observed, and a
# format change must not silently reopen the hole. Idempotent append.
GITIGNORE_TARGET="$(dirname "$WORKOS_SKILLS_DIR")/.gitignore"
# Each rule is guarded INDIVIDUALLY — a compound guard keyed on the first rule
# left older installs missing every rule added later (Forge audit, 2026-07-30).
# Direct redirection, never a path interpolated into a bash -c string — a
# single quote in HOME would terminate the quoting and reparse the path as
# shell syntax (Forge audit P1, 2026-07-30).
GITIGNORE_LEDGERED=0
append_gitignore_line() {
  if [ "$DRY_RUN" = "1" ]; then echo "  [DRY-RUN] append to gitignore: $1"; return; fi
  if [ "$GITIGNORE_LEDGERED" = "0" ] && [ "$GITIGNORE_TARGET" = "$LEDGER_ROOT/.gitignore" ]; then
    if [ -f "$GITIGNORE_TARGET" ]; then
      if [ ! -e "$LEDGER_BACKUP/.gitignore" ] && ! ledger_added_this_run ".gitignore"; then
        mkdir -p "$LEDGER_BACKUP" && cp -p "$GITIGNORE_TARGET" "$LEDGER_BACKUP/.gitignore"
        ledger_line modify ".gitignore" ".workos-backup/$LEDGER_RUN/.gitignore" file "Interceptor capture rules appended"
      fi
    else
      ledger_line add ".gitignore" "" file "Interceptor capture rules"
    fi
    GITIGNORE_LEDGERED=1
  fi
  printf '%s\n' "$1" >> "$GITIGNORE_TARGET"
}
CAPTURE_RULES_ADDED=0
for capture_rule in 'interceptor-screenshot-*' 'interceptor-capture-*' 'interceptor-macos-screenshot-*'; do
  if ! grep -qxF "$capture_rule" "$GITIGNORE_TARGET" 2>/dev/null; then
    if [ "$CAPTURE_RULES_ADDED" = "0" ] && ! grep -q '# Interceptor verification captures' "$GITIGNORE_TARGET" 2>/dev/null; then
      append_gitignore_line ''
      append_gitignore_line '# Interceptor verification captures — never commit (name-anchored; capture format varies)'
    fi
    append_gitignore_line "$capture_rule"
    CAPTURE_RULES_ADDED=1
  fi
done
[ "$CAPTURE_RULES_ADDED" = "1" ] && success "Backup-safety gitignore rules for Interceptor captures in place"

# ─── Step 5: Hand off to the agentic setup ───────────────────────
step "5/5  Onboarding"
if [ -n "$INSTALLED_VERSION" ]; then
  # An update: the new skill is placed, and the rest is the Update workflow (overlay,
  # hooks, settings, scaffold, verify). Launching Setup here would re-run onboarding.
  [ "$DRY_RUN" = "1" ] && { info "[DRY-RUN] Would hand off to /WorkOS update (v${INSTALLED_VERSION} → ${WORKOS_TAG})"; exit 0; }
  echo
  success "New WorkOS skill placed (v${INSTALLED_VERSION} → ${WORKOS_TAG}). Your install is not updated yet."
  printf "  ${BOLD}Continue with:${RESET}  ${LIGHT_BLUE}/WorkOS update${RESET}  ${DIM}(from its step 3 — the overlay; this run: %s)${RESET}\n\n" "$LEDGER_RUN"
  exit 0
fi
if [ "$DRY_RUN" = "1" ]; then info "[DRY-RUN] Would launch /WorkOS setup"; exit 0; fi
echo
success "WorkOS is installed. Now let's set it up for YOU."
info "The rest is a conversation — it detects conflicts, asks about your work goals"
info "(TELOS: your role now + where you want to be), pulls in any sources you provide, and wires"
info "hooks with your permission. Nothing changes without you saying yes."
echo
if command -v claude >/dev/null 2>&1 && [ -z "${CLAUDECODE:-}" ]; then
  info "Launching setup..."
  exec claude "/WorkOS setup"
else
  printf "  ${BOLD}Open your harness and run:${RESET}  ${LIGHT_BLUE}/WorkOS setup${RESET}\n\n"
fi
