import { createHash } from "node:crypto";
import { posix } from "node:path";
import { findDangling } from "./dangling.js";
import { parseDiff } from "./diff.js";
import { findMoves } from "./facts.js";
import { git, tryGit } from "./git.js";
import { compareDiffs } from "./since.js";
import { BUNDLE_VERSION, type Bundle, CliError, type Hunk, type Since } from "./types.js";
import { snapshotWorktree } from "./worktree.js";

export interface CollectOptions {
  cwd: string;
  base?: string;
  head?: string;
  worktree?: boolean;
  /** Git pathspecs without magic, relative to `cwd`. */
  exclude?: string[];
  /** What was reviewed before, see `nextCollect`, to compare the diff with. */
  since?: string;
  /** Receives problems that do not stop the collection. */
  warn?: (message: string) => void;
}

/** More paths than this may not fit on a command line. Git then looks at all files. */
const MAX_PATHS = 200;

function resolveCommit(ref: string, cwd: string): string {
  const sha = tryGit(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { cwd });
  if (sha) return sha.trim();
  const hint = ref === "origin/HEAD" ? " Pass a base, or run: git remote set-head origin --auto" : "";
  throw new CliError(`Unknown commit: ${ref}.${hint}`);
}

/** Whether this names a branch or tag. Others, such as HEAD~1 or a commit, mean something else later or never move. */
function isBranchOrTag(name: string, cwd: string): boolean {
  return ["refs/heads/", "refs/remotes/", "refs/tags/", name.startsWith("refs/") ? "" : undefined].some(
    (prefix) =>
      prefix !== undefined && tryGit(["show-ref", "--verify", "--quiet", `${prefix}${name}`], { cwd }) !== undefined,
  );
}

/** The version that was reviewed before, BASE..COMMIT or BASE..TREE as `nextCollect` names it, or just a commit. */
function resolveEarlier(ref: string, baseRef: string, cwd: string) {
  const parse = (name: string) =>
    tryGit(["rev-parse", "--verify", "--quiet", "--end-of-options", name], { cwd })?.trim();
  const unknown = (name: string) =>
    new CliError(`Unknown commit: ${name}. It may exist only in the clone where it was reviewed.`);
  const range = /^([0-9a-f]+)\.\.([0-9a-f]+)$/.exec(ref);
  if (range) {
    const [base, tree] = [parse(`${range[1]}^{commit}`), parse(`${range[2]}^{tree}`)];
    if (!base || !tree) throw unknown(ref);
    return { sha: parse(`${range[2]}^{commit}`) ?? tree, base, tree };
  }
  const sha = parse(`${ref}^{commit}`);
  if (!sha) {
    // Without its base, a tree does not tell what was reviewed, and changes could be hidden as already seen.
    if (parse(`${ref}^{tree}`))
      throw new CliError(`${ref} is a tree. Pass BASE..TREE, as the page of that review names it.`);
    throw unknown(ref);
  }
  const base = tryGit(["merge-base", resolveCommit(baseRef, cwd), sha], { cwd })?.trim();
  if (!base) throw new CliError(`${baseRef} and ${ref} have no common ancestor.`);
  return { sha, base, tree: `${sha}^{tree}` };
}

/** The bundle's id: a hash of its hunks. */
export function hashHunks(hunks: Hunk[]): string {
  return createHash("sha256").update(JSON.stringify(hunks)).digest("hex").slice(0, 12);
}

/** Diff BASE...HEAD in the repository at `cwd` and return everything an agent needs to write the story. */
export function collect(options: CollectOptions): Bundle {
  const repo = git(["rev-parse", "--show-toplevel"], options).replace(/\n$/, "");
  const prefix = git(["rev-parse", "--show-prefix"], options).replace(/\n$/, "");
  const cwd = repo;
  const baseRef = options.base ?? "origin/HEAD";
  const headSha = resolveCommit(options.head ?? "HEAD", cwd);
  const baseSha = tryGit(["merge-base", resolveCommit(baseRef, cwd), headSha], { cwd })?.trim();
  const checkedOut = () => git(["branch", "--show-current"], { cwd }).trim();
  const named = options.head === undefined || options.head === "HEAD" ? checkedOut() : options.head;
  const headRef = named !== "" && isBranchOrTag(named, cwd) ? named : headSha.slice(0, 10);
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
  const diffTree = (format: string[], paths: string[], [from, to] = [baseSha, tree]) =>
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
        ...[from, to, "--", ...paths],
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
  const patch = ["-p", "-U3", "--full-index"];
  const hunks = kept.size > 0 ? parseDiff(diffTree(patch, pathspecs)) : [];
  if (hunks.length === 0) {
    const reason = excluded.length > 0 ? `; ${excluded.length} changed files are excluded` : "";
    throw new CliError(`No changes between ${baseRef} and ${headRef}${reason}.`);
  }

  let since: Since | undefined;
  if (options.since !== undefined) {
    const earlier = resolveEarlier(options.since, baseRef, cwd);
    const before = parseDiff(diffTree(patch, pathspecs, [earlier.base, earlier.tree]));
    // How the base itself moved on, only for the files in question.
    const paths = [...new Set([...before, ...hunks].map(({ file, oldFile }) => `:(top,literal)${oldFile ?? file}`))];
    const files = paths.length > MAX_PATHS ? [] : paths;
    const moved =
      earlier.base === baseSha ? "" : diffTree(["-p", "-U0", "--no-renames"], files, [earlier.base, baseSha]);
    since = { sha: earlier.sha, ...compareDiffs(before, hunks, parseDiff(moved)) };
  }

  const log = git(["log", "--no-show-signature", "-z", "--format=%H%n%B", `${baseSha}..${headSha}`], { cwd });
  return {
    version: BUNDLE_VERSION,
    id: hashHunks(hunks),
    repo,
    // The page and the next review need a base that stays where it is, or moves only as a branch does.
    base: { ref: baseRef !== headRef && isBranchOrTag(baseRef, cwd) ? baseRef : baseSha.slice(0, 12), sha: baseSha },
    head: { ref: headRef, sha: headSha, tree, worktree: options.worktree ?? false },
    commits: log
      .split("\0")
      .filter(Boolean)
      .map((entry) => ({ sha: entry.slice(0, entry.indexOf("\n")), message: entry.slice(entry.indexOf("\n")).trim() })),
    exclude: exclude.map((pattern) => (posix.isAbsolute(pattern) ? pattern : posix.join(prefix, pattern))),
    excluded,
    omitted,
    facts: { moved: findMoves(hunks), dangling: findDangling(hunks, tree, repo) },
    ...(since && { since }),
    hunks,
  };
}
