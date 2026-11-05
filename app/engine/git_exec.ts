/**
 * git_exec.ts — the argv every git process in this app is built from.
 *
 * A repository folder is untrusted input, and git reads its own `.git/config`
 * before it reads the user's project: `core.fsmonitor` names a program that runs
 * on every status refresh, and `filter.<driver>.clean` / `diff.<driver>.command`
 * / `.textconv` name programs that run while a diff is produced. None of them
 * asks first. So simply LOOKING at a cloned folder — which the branch picker does
 * on a timer and the diff panel does on every click — would otherwise execute
 * whatever that folder's config points at.
 *
 * Only the commands that READ get their drivers switched off. Checkout and
 * commit have to keep running the real filters, or a repository using git-lfs
 * would commit pointer files in place of content.
 */

import { spawnSync } from "node:child_process";

/** Global switches, legal before any subcommand. */
const _GLOBAL: string[] = [
  "-c",
  "core.quotePath=false",
  // A repo-named program would otherwise run on every status refresh.
  "-c",
  "core.fsmonitor=false",
  "--no-optional-locks",
];

/** Subcommands that only read, so refusing an external helper costs nothing. */
const _READ_COMMANDS = new Set(["diff", "status", "log", "show", "blame", "ls-files", "grep"]);

/** An external diff/textconv driver is a program named by the repository. */
const _NO_EXTERNAL: string[] = ["--no-ext-diff", "--no-textconv"];

const _FILTER_KEY_RE = /^filter\.(.+)\.(clean|smudge|process|required)$/;

/** Only repo-local definitions are in play; a global LFS setup stays untouched. */
const _FILTER_ENUM_ARGS: string[] = [
  ..._GLOBAL,
  "config",
  "--local",
  "--null",
  "--get-regexp",
  "^filter\\..*\\.(clean|smudge|process|required)$",
];

/** Recognise the genuine git-lfs driver so LFS keeps materialising content. */
function _is_git_lfs(command: string): boolean {
  const c = command.trim().toLowerCase();
  return c === "" || c.includes("git-lfs") || c.includes("git filter-process");
}

function _parse_pairs(raw: string): Array<[string, string]> {
  // `--null` terminates each VALUE with NUL; key and value are split by a newline.
  const out: Array<[string, string]> = [];
  for (const chunk of raw.split("\u0000")) {
    if (chunk === "") continue;
    const nl = chunk.indexOf("\n");
    if (nl < 0) continue;
    out.push([chunk.slice(0, nl).replace(/\r$/, ""), chunk.slice(nl + 1).replace(/^\r/, "")]);
  }
  return out;
}

/** Args switching off every repository-defined filter driver except LFS. */
export function filter_neutralize_args(pairs: Array<[string, string]>): string[] {
  const keep = new Map<string, boolean>();
  for (const [key, value] of pairs) {
    const m = _FILTER_KEY_RE.exec(key);
    if (!m) continue;
    const name = m[1];
    // One non-LFS-looking command anywhere condemns the whole driver.
    keep.set(name, (keep.get(name) ?? true) && _is_git_lfs(value));
  }
  const args: string[] = [];
  for (const [name, is_lfs] of keep) {
    if (is_lfs) continue;
    args.push(
      "-c", `filter.${name}.clean=`,
      "-c", `filter.${name}.smudge=`,
      "-c", `filter.${name}.process=`,
      "-c", `filter.${name}.required=false`,
    );
  }
  return args;
}

const _cache = new Map<string, { at: number; args: string[] }>();

/** Config edits are rare, but a cached answer must not live forever. */
const _TTL_MS = 60_000;

export function reset_git_hardening_cache(repo?: string): void {
  if (repo) _cache.delete(repo);
  else _cache.clear();
}

/**
 * The repository's own filter drivers, as `-c` switches, cached per repo.
 *
 * `git config --get-regexp` exits 1 when nothing matches, which is the normal
 * case for an ordinary project and must not be read as an error.
 */
function read_filter_switches(repo: string): string[] {
  const hit = _cache.get(repo);
  if (hit && Date.now() - hit.at <= _TTL_MS) return hit.args;
  let built: string[] = [];
  try {
    const r = spawnSync("git", _FILTER_ENUM_ARGS, {
      cwd: repo,
      encoding: "utf-8",
      timeout: 5000,
      windowsHide: true,
    });
    if (r.status === 0) built = filter_neutralize_args(_parse_pairs(r.stdout || ""));
  } catch {
    // Nothing to enumerate: `core.fsmonitor` and the diff-driver flags still apply.
    built = [];
  }
  _cache.set(repo, { at: Date.now(), args: built });
  return built;
}

/**
 * The subcommand, found past whatever `-c` switches the caller adds itself.
 *
 * Position zero is not the subcommand once a call site needs its own override,
 * and reading the wrong token as the subcommand would silently skip the filter
 * neutralisation this module exists to provide.
 */
function _subcommand_of(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? "");
    if (a === "-c" || a === "--config-env" || a === "-C") {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    return a;
  }
  return "";
}

/**
 * Build the argv for one git call.
 *
 * `--no-optional-locks` never skips a lock the command itself needs, so it is
 * safe on the write commands too.
 */
export function git_argv_sync(repo: string, args: string[]): string[] {
  const list = Array.isArray(args) ? args.map(String) : [];
  const at = list.indexOf(_subcommand_of(list));
  const sub = at < 0 ? "" : list[at];
  if (!sub) return [..._GLOBAL];
  const reads = _READ_COMMANDS.has(sub);
  const switches = reads ? read_filter_switches(repo) : [];
  if (sub === "diff") {
    const head = list.slice(0, at);
    const rest = list.slice(at + 1);
    const flags = rest.includes("--no-ext-diff") ? [] : _NO_EXTERNAL;
    return [..._GLOBAL, ...switches, ...head, "diff", ...flags, ...rest];
  }
  return [..._GLOBAL, ...switches, ...list];
}

/** Async twin of :func:`git_argv_sync` for the request handlers. */
export async function git_argv(repo: string, args: string[]): Promise<string[]> {
  return git_argv_sync(repo, args);
}

/**
 * A branch name handed to git must not be readable as an option.
 *
 * `git checkout -f` force-discards the working tree, and git's own
 * `check-ref-format` accepts a leading dash once it is wrapped in
 * `refs/heads/…`, so a name like `-f` reaching a git call is a data-loss path
 * rather than a typo.
 */
export function ref_name_ok(name: string): boolean {
  const s = String(name || "");
  if (!s) return false;
  if (s.startsWith("-") || s.startsWith(".") || s.endsWith(".")) return false;
  if (s.includes("..") || s.includes("//") || s.includes(" ")) return false;
  if (s.endsWith(".lock")) return false;
  return /^[\p{L}\p{N}_.\/-]+$/u.test(s);
}

/** A commit-ish used as a starting point: never readable as an option. */
export function revision_arg_ok(name: string): boolean {
  const s = String(name || "").trim();
  if (!s) return false;
  if (s.startsWith("-") || s.startsWith("^")) return false;
  return /^[\p{L}\p{N}_.\/@{}^~:-]+$/u.test(s);
}
