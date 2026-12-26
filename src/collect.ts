import { createHash } from "node:crypto";
import { findDangling } from "./dangling.js";
import { parseDiff } from "./diff.js";
import { findMoves } from "./facts.js";
import { git, tryGit } from "./git.js";
import { BUNDLE_VERSION, type Bundle, CliError, type Hunk } from "./types.js";
import { snapshotWorktree } from "./worktree.js";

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

/** The bundle's id: a hash of its hunks. */
export function hashHunks(hunks: Hunk[]): string {
  return createHash("sha256").update(JSON.stringify(hunks)).digest("hex").slice(0, 12);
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
  const exclude = options.exclude ?? [];
  for (const pattern of exclude) {
    if (pattern === "" || pattern.startsWith(":")) {
      throw new CliError(`--exclude takes a plain path or pattern, not "${pattern}".`, 2);
    }
  }
  const snapshot = options.worktree
    ? snapshotWorktree({ repo, cwd: options.cwd, exclude, warn: options.warn })
    : undefined;
  const tree = snapshot?.tree ?? git(["rev-parse", `${headSha}^{tree}`], { cwd }).trim();
  const omitted = snapshot?.omitted ?? [];
  for (const change of omitted) options.warn?.(`not included: ${change}`);

  // Plumbing plus explicit settings, so the user's diff configuration cannot change the format. Attributes come from an
  // empty tree: otherwise a "-diff" in the checked-out .gitattributes would hide the lines of a text file.
  const emptyTree = git(["hash-object", "-t", "tree", "--stdin"], { cwd }).trim();
  const diffTree = (format: string[], paths: string[]) =>
    git(
      [
        ...[
          "-c",
          "core.quotePath=false",
          "-c",
          "diff.suppressBlankEmpty=false",
          "-c",
          "core.attributesFile=/dev/null",
          "diff-tree",
          "-r",
          "-M",
        ],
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
      { cwd: options.cwd, env: { GIT_ATTR_SOURCE: emptyTree } }, // pathspecs are relative to the caller
    );
  // Without rename detection, so that a file renamed out of an excluded path is still named.
  const names = (paths: string[]) => diffTree(["--name-only", "--no-renames", "-z"], paths).split("\0").filter(Boolean);
  const uncommitted = [...(snapshot?.excluded.values() ?? [])].flat();
  for (const pattern of exclude) {
    const matches = names([pattern]).length + (snapshot?.excluded.get(pattern)?.length ?? 0);
    if (matches === 0) options.warn?.(`--exclude ${pattern} matches no changed file`);
  }
  const pathspecs = exclude.length > 0 ? [":(top)", ...exclude.map((pattern) => `:(exclude)${pattern}`)] : [];
  const kept = new Set(names(pathspecs));
  const committed = exclude.length > 0 ? names([]).filter((name) => !kept.has(name)) : [];
  const excluded = [...new Set([...committed, ...uncommitted])].sort();
  const hunks = kept.size > 0 ? parseDiff(diffTree(["-p", "-U3", "--full-index"], pathspecs)) : [];
  if (hunks.length === 0) {
    const reason = excluded.length > 0 ? `; ${excluded.length} changed files are excluded` : "";
    throw new CliError(`No changes between ${baseRef} and ${headRef}${reason}.`);
  }

  const log = git(["log", "--no-show-signature", "-z", "--format=%H%n%B", `${baseSha}..${headSha}`], { cwd });
  return {
    version: BUNDLE_VERSION,
    id: hashHunks(hunks),
    repo,
    base: { ref: baseRef, sha: baseSha },
    head: { ref: headRef, sha: headSha, tree, worktree: options.worktree ?? false },
    commits: log
      .split("\0")
      .filter(Boolean)
      .map((entry) => ({ sha: entry.slice(0, entry.indexOf("\n")), message: entry.slice(entry.indexOf("\n")).trim() })),
    excluded,
    omitted,
    facts: { moved: findMoves(hunks), dangling: findDangling(hunks, tree, repo) },
    hunks,
  };
}
