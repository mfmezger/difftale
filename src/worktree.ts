import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type GitOptions, git, tryGit } from "./git.js";

export interface Snapshot {
  tree: string;
  /** Changed files that each exclude pattern kept out of the tree. */
  excluded: Map<string, string[]>;
  /** Changes that could not be included, each as a phrase for the reader. */
  omitted: string[];
}

interface SnapshotOptions {
  repo: string;
  /** The caller's directory: exclude patterns are relative to it. */
  cwd: string;
  exclude: string[];
  warn?: (message: string) => void;
}

const split = (output: string) => output.split("\0").filter(Boolean);

/**
 * Write the working tree, including untracked but not ignored files, as a git tree without touching the user's index.
 * The content of excluded files is not stored, not even in the object database.
 */
export function snapshotWorktree({ repo, cwd, exclude, warn }: SnapshotOptions): Snapshot {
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
    const inCwd = { ...options, cwd };

    // A repository inside this one is not part of it. Git lists it with a trailing slash instead of its files.
    const nested = split(git(["ls-files", "--others", "--exclude-standard", "-z"], options)).filter(isDirectory);
    const omitted = nested.map((path) => `the nested repository ${path}`);
    const excluded = new Map(exclude.map((pattern) => [pattern, changedFiles(pattern, inCwd)]));

    if (exclude.length > 0) {
      // "git add" stores files in a merge conflict even if a pathspec excludes them, unless the index forgets them.
      const conflicts = split(git(["ls-files", "--unmerged", "--full-name", "-z", "--", ...exclude], inCwd)).map(
        pathOf,
      );
      const input = conflicts.map((path) => `${path}\0`).join("");
      git(["update-index", "--force-remove", "-z", "--stdin"], { ...options, input });
    }

    const skip = [
      ...exclude.map((pattern) => `:(exclude)${pattern}`),
      ...nested.map((path) => `:(top,exclude,literal)${path.slice(0, -1)}`),
    ];
    const add = ["-c", "core.safecrlf=false", "add", "--all", "--sparse", "--", ":(top)", ...skip];
    git(add, inCwd, (message) => {
      for (const line of message.split("\n")) {
        const unreadable = /^warning: could not open directory '(.*)'/.exec(line)?.[1];
        if (unreadable) omitted.push(`the unreadable directory ${unreadable}`);
        else warn?.(line);
      }
    });
    omitted.push(...addSubmodules(options));
    const tree = git(["write-tree"], options).trim();
    omitted.push(...hiddenChanges(options));
    return { tree, excluded, omitted };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The path in "<facts>\t<path>". */
const pathOf = (entry: string) => entry.slice(entry.indexOf("\t") + 1);

const isDirectory = (path: string) => path.endsWith("/");

function changedFiles(pattern: string, options: GitOptions): string[] {
  const list = ["ls-files", "--modified", "--deleted", "--others", "--exclude-standard", "--full-name", "-z"];
  return split(git([...list, "--", pattern], options)).filter((path) => !isDirectory(path));
}

/** Record the checked-out commit of every submodule; "git add" skips those that .gitmodules asks to ignore. */
function addSubmodules(options: GitOptions): string[] {
  const omitted: string[] = [];
  for (const entry of split(git(["ls-files", "--stage", "-z"], options))) {
    const path = pathOf(entry);
    if (!entry.startsWith("160000 ") || !existsSync(join(options.cwd, path, ".git"))) continue;
    git(["update-index", "--", path], options);
    // Undefined when git cannot tell; then the reader should look, too.
    if (tryGit(["status", "--porcelain", "--untracked-files=normal"], { cwd: join(options.cwd, path) }) !== "") {
      omitted.push(`uncommitted changes inside the submodule ${path}`);
    }
  }
  return omitted;
}

/**
 * Edits that the user told git to hide with assume-unchanged or skip-worktree. They are often private local settings,
 * so they are named, not shown. Changes the index of `options`.
 */
function hiddenChanges(options: GitOptions): string[] {
  const sparse = tryGit(["config", "--type=bool", "core.sparseCheckout"], options)?.trim() === "true";
  // "<tag> <mode> <sha> <stage>\t<path>"
  const hidden = split(git(["ls-files", "-v", "--stage", "-z"], options))
    .filter((entry) => /^[a-zS]/.test(entry))
    .map((entry) => ({ entry: entry.slice(2), path: pathOf(entry), skipped: /^s/i.test(entry) }))
    // Files outside a sparse checkout are flagged too, but were never there.
    .filter(({ path, skipped }) => !(sparse && skipped && !existsSync(join(options.cwd, path))));
  if (hidden.length === 0) return [];
  // Entering them again drops the flags and the cached file times, so git compares the content.
  const input = hidden.map(({ entry }) => `${entry}\0`).join("");
  git(["update-index", "-z", "--index-info"], { ...options, input });
  tryGit(["update-index", "-q", "--refresh"], options); // fails when files differ, which is what we look for
  const changed = new Set(split(git(["diff-files", "--name-only", "--ignore-submodules=dirty", "-z"], options)));
  return hidden
    .filter(({ path }) => changed.has(path))
    .map(({ path }) => `the change to ${path}, which git was told to hide`);
}
