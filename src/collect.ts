import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseDiff } from "./diff.js";
import { git, tryGit } from "./git.js";
import { BUNDLE_VERSION, type Bundle, CliError } from "./types.js";

export interface CollectOptions {
  cwd: string;
  base?: string;
  head?: string;
  worktree?: boolean;
  /** Git pathspecs without magic, relative to `cwd`. */
  exclude?: string[];
  /** Receives problems that do not stop the collection. */
  warn?: (message: string) => void;
}

function resolveCommit(ref: string, cwd: string): string {
  const sha = tryGit(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { cwd });
  if (sha) return sha.trim();
  const hint = ref === "origin/HEAD" ? " Pass a base, or run: git remote set-head origin --auto" : "";
  throw new CliError(`Unknown commit: ${ref}.${hint}`);
}

/** Write the working tree, including untracked but not ignored files, as a git tree without touching the user's index. */
function snapshotWorktree(repo: string, warn?: (message: string) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "difftale-index-"));
  try {
    const index = join(dir, "index");
    const real = resolve(repo, git(["rev-parse", "--git-path", "index"], { cwd: repo }).trim());
    if (existsSync(real)) {
      copyFileSync(real, index);
      // Git trusts the cached state of files older than the index. A newer copy would hide edits made right after a
      // commit, so keep the original time, rounded down to be safe.
      const modified = Math.floor(statSync(real).mtimeMs / 1000);
      utimesSync(index, modified, modified);
    }
    const options = { cwd: repo, env: { GIT_INDEX_FILE: index } };
    // A repository inside this one is not part of it. Git lists it with a trailing slash instead of its files.
    const nested = git(["ls-files", "--others", "--exclude-standard", "-z"], options)
      .split("\0")
      .filter((path) => path.endsWith("/"));
    for (const path of nested) warn?.(`the nested repository ${path} is not included`);
    const skip = nested.map((path) => `:(exclude,literal)${path.slice(0, -1)}`);
    git(["-c", "core.safecrlf=false", "add", "--all", "--sparse", "--", ".", ...skip], options, warn);
    addSubmodules(options, warn);
    return git(["write-tree"], options).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Record the checked-out commit of every submodule; "git add" skips those that .gitmodules asks to ignore. */
function addSubmodules(options: { cwd: string; env: Record<string, string> }, warn?: (message: string) => void): void {
  for (const entry of git(["ls-files", "--stage", "-z"], options).split("\0")) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (!entry.startsWith("160000 ") || !existsSync(join(options.cwd, path, ".git"))) continue;
    git(["update-index", "--", path], options);
    if (tryGit(["status", "--porcelain"], { cwd: join(options.cwd, path) })) {
      warn?.(`uncommitted changes inside the submodule ${path} are not included`);
    }
  }
}

/** Diff BASE...HEAD in the repository at `cwd` and return everything an agent needs to write the story. */
export function collect(options: CollectOptions): Bundle {
  const repo = git(["rev-parse", "--show-toplevel"], options).replace(/\n$/, "");
  const cwd = repo;
  const baseRef = options.base ?? "origin/HEAD";
  const headSha = resolveCommit(options.head ?? "HEAD", cwd);
  const baseSha = tryGit(["merge-base", resolveCommit(baseRef, cwd), headSha], { cwd })?.trim();
  const headRef = options.head ?? (git(["branch", "--show-current"], { cwd }).trim() || headSha.slice(0, 10));
  if (!baseSha) throw new CliError(`${baseRef} and ${headRef} have no common ancestor.`);
  const tree = options.worktree
    ? snapshotWorktree(repo, options.warn)
    : git(["rev-parse", `${headSha}^{tree}`], { cwd }).trim();

  // Plumbing plus explicit settings, so the user's diff configuration cannot change the format.
  const diffTree = (format: string[], paths: string[]) =>
    git(
      [
        ...["-c", "core.quotePath=false", "-c", "diff.suppressBlankEmpty=false", "diff-tree", "-r", "-M"],
        ...[
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=none",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          ...format,
        ],
        ...[baseSha, tree, "--", ...paths],
      ],
      { cwd: options.cwd }, // pathspecs are relative to the caller
    );
  // Without rename detection, so that a file renamed out of an excluded path is still named.
  const names = (paths: string[]) => diffTree(["--name-only", "--no-renames", "-z"], paths).split("\0").filter(Boolean);
  const exclude = options.exclude ?? [];
  for (const pattern of exclude) {
    if (pattern === "" || pattern.startsWith(":")) {
      throw new CliError(`--exclude takes a plain path or pattern, not "${pattern}".`, 2);
    }
    if (names([pattern]).length === 0) options.warn?.(`--exclude ${pattern} matches no changed file`);
  }
  const pathspecs = exclude.length > 0 ? [":(top)", ...exclude.map((pattern) => `:(exclude)${pattern}`)] : [];
  const kept = new Set(names(pathspecs));
  const excluded = exclude.length > 0 ? names([]).filter((name) => !kept.has(name)) : [];
  const hunks = kept.size > 0 ? parseDiff(diffTree(["-p", "-U3"], pathspecs)) : [];
  if (hunks.length === 0) {
    const reason = excluded.length > 0 ? `; ${excluded.length} changed files are excluded` : "";
    throw new CliError(`No changes between ${baseRef} and ${headRef}${reason}.`);
  }

  const log = git(["log", "--no-show-signature", "-z", "--format=%H%n%B", `${baseSha}..${headSha}`], { cwd });
  return {
    version: BUNDLE_VERSION,
    id: createHash("sha256").update(JSON.stringify(hunks)).digest("hex").slice(0, 12),
    repo,
    base: { ref: baseRef, sha: baseSha },
    head: { ref: headRef, sha: headSha, tree, worktree: options.worktree ?? false },
    commits: log
      .split("\0")
      .filter(Boolean)
      .map((entry) => ({ sha: entry.slice(0, entry.indexOf("\n")), message: entry.slice(entry.indexOf("\n")).trim() })),
    excluded,
    hunks,
  };
}
