/**
 * root-twin — make the shipped `~/.claude` rules cover a relocated config root.
 *
 * The shipped permission rules and autoMode prose name the config root as `~/.claude`.
 * On an install rooted elsewhere (sbx sets CLAUDE_CONFIG_DIR=<workspace>/.claude) those
 * rules match nothing when a tool names the real path, so the `.env` deny/ask guards and
 * the root-removal guards protect the wrong directory (upstream GHSA-9mrq-6fc8-fmc7).
 *
 * Upstream rewrites each rule onto the real root. WorkOS adds a TWIN beside each one
 * instead and keeps the original: in sbx the `claude-home-link` kit links `~/.claude` to
 * the workspace root, so the same files are reachable by both spellings and both must be
 * guarded. At the default root nothing changes, so a default install is byte-identical.
 *
 * Only the shipped template is twinned, never a user's own rules: a user rule naming
 * ~/.claude means that directory.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/** `~/.claude` (or its $HOME spellings) as a whole path token; `~/.claude.json` and `~/.claudeX` are other files. */
const DEFAULT_ROOT_TOKEN = /(^|[\s("'`=:,])(~|\$HOME|\$\{HOME\})\/\.claude(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;
/** File-path rule tools: an absolute path in their specifier is written `//abs` (Claude Code permission syntax). */
const PATH_RULE = /^(?:Read|Edit|Write|Glob|Grep|NotebookEdit|NotebookRead)\(/;

const trimRoot = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
function canonical(p: string): string {
  try { return trimRoot(realpathSync(p)); } catch { return trimRoot(resolve(p)); }
}

export function isDefaultConfigRoot(home: string, configRoot: string): boolean {
  return !configRoot || !home || canonical(configRoot) === `${canonical(home)}/.claude`;
}

/**
 * Why `configRoot` cannot carry the shipped rules, or null when it can. A relative root has no
 * fixed meaning, and a root that is home, an ancestor of home, or `/` would turn
 * `Edit(~/.claude/**)` into `Edit(~/**)` or wider.
 */
export function unsafeConfigRootReason(home: string, configRoot: string): string | null {
  if (!configRoot) return null;
  if (!configRoot.startsWith("/")) return `config root "${configRoot}" is not an absolute path`;
  const root = canonical(configRoot), h = canonical(home);
  if (root === "/" || root === h || h.startsWith(`${root}/`))
    return `config root "${configRoot}" is ${root === h ? "the home directory" : "an ancestor of the home directory"}; the shipped ~/.claude rules would widen to cover it all. Choose a dedicated directory.`;
  return null;
}

/** One string with every `~/.claude` token rewritten onto `configRoot`. */
export function rebaseRootRef(value: string, home: string, configRoot: string, pathRule = false): string {
  const root = trimRoot(configRoot), h = trimRoot(home);
  const rel = root.startsWith(`${h}/`) ? root.slice(h.length + 1) : null;
  return value.replace(DEFAULT_ROOT_TOKEN, (_m, lead: string, spelling: string) =>
    rel !== null ? `${lead}${spelling}/${rel}` : `${lead}${pathRule ? "/" : ""}${root}`);
}

function lists(settings: Record<string, unknown>): { list: unknown[]; permission: boolean }[] {
  const out: { list: unknown[]; permission: boolean }[] = [];
  const perms = settings.permissions as Record<string, unknown> | undefined;
  if (perms && typeof perms === "object") for (const k of ["allow", "deny", "ask"]) if (Array.isArray(perms[k])) out.push({ list: perms[k] as unknown[], permission: true });
  const auto = settings.autoMode as Record<string, unknown> | undefined;
  if (auto && typeof auto === "object") for (const l of Object.values(auto)) if (Array.isArray(l)) out.push({ list: l, permission: false });
  return out;
}

/**
 * Add, right after each permission rule or autoMode line naming `~/.claude`, its twin on the
 * real root (in place). Returns how many twins were added; 0 at the default root. Throws on a
 * root `unsafeConfigRootReason` refuses, so a widened rule is never emitted. Idempotent.
 */
export function twinSettingsRoot(settings: Record<string, unknown>, home: string, configRoot: string): number {
  const unsafe = unsafeConfigRootReason(home, configRoot);
  if (unsafe) throw new Error(`twinSettingsRoot: ${unsafe}`);
  if (isDefaultConfigRoot(home, configRoot)) return 0;
  const root = canonical(configRoot), h = canonical(home);
  let added = 0;
  for (const { list, permission } of lists(settings)) {
    const present = new Set(list.filter((v): v is string => typeof v === "string"));
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      if (typeof v !== "string" || !new RegExp(DEFAULT_ROOT_TOKEN.source).test(v)) continue;
      const twin = rebaseRootRef(v, h, root, permission && PATH_RULE.test(v));
      if (twin === v || present.has(twin)) continue;
      list.splice(i + 1, 0, twin);
      present.add(twin);
      added++;
      i++;
    }
  }
  return added;
}
