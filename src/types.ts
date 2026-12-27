export const BUNDLE_VERSION = 4;

/** One reviewable unit: a hunk, or a file change that has no hunks (binary, pure rename, mode change). */
export interface Hunk {
  id: string;
  file: string;
  /** Path on the old side, only when it differs. */
  oldFile?: string;
  /** Git's extended header lines (new file, rename, mode, binary); on the first hunk of a file only. */
  info?: string[];
  oldStart: number;
  newStart: number;
  /** Diff lines including their " ", "+", "-" or "\" prefix; empty when the change has no hunks. */
  lines: string[];
}

/** What can be computed from the diff, so that neither the agent nor the reader has to find it. */
export interface Facts {
  /** Lines that hunk `from` removes and hunk `to` adds. */
  moved: { from: string; to: string; lines: number }[];
  /** Names that `file` no longer defines although the new version still seems to use them, with some "path:line". */
  dangling: { name: string; file: string; references: string[] }[];
}

/** How the diff differs from the one at an earlier commit. */
export interface Since {
  /** The commit, or the tree of an earlier `--worktree` run. */
  sha: string;
  /** Only hunks that changed: indexes of the lines that are new, and lines that are no longer there. */
  hunks: Record<string, { fresh: number[]; gone: string[] }>;
  /** Files that were part of the diff and no longer are. */
  dropped: { file: string; lines: string[] }[];
}

export interface Bundle {
  version: number;
  /** Hash of the hunks. The story repeats it, so a story cannot be rendered against a different diff. */
  id: string;
  /** Absolute path of the repository, used to read files for highlighting. */
  repo: string;
  base: { ref: string; sha: string };
  /** `tree` is what was diffed; with `worktree` it is a snapshot that includes uncommitted changes. */
  head: { ref: string; sha: string; tree: string; worktree: boolean };
  commits: { sha: string; message: string }[];
  /** The `--exclude` patterns, relative to the root of the repository. */
  exclude: string[];
  /** The files they left out. */
  excluded: string[];
  /** Uncommitted changes that `--worktree` could not include, as phrases for the reader. */
  omitted: string[];
  facts: Facts;
  /** With `--since` only. */
  since?: Since;
  hunks: Hunk[];
}

export interface HunkRef {
  id: string;
  note?: string;
  /** Existing tests that would fail without this hunk. Empty: there is none. Missing: the agent says nothing. */
  coveredBy?: { file: string; test: string }[];
}

export interface Check {
  text: string;
  hunk?: string;
  /** What the agent ran to answer the question, as it reports it. */
  evidence?: { command: string; output: string; result: "ok" | "problem" | "unclear" };
}

/** One step of a process the change affects. */
export interface Step {
  text: string;
  kind?: "new" | "gone" | "problem";
  hunk?: string;
}

export interface Flow {
  before?: Step[];
  after: Step[];
}

export interface Chapter {
  title: string;
  why: string;
  how?: string[];
  flow?: Flow;
  hunks: HunkRef[];
  tests?: HunkRef[];
}

export interface Story {
  bundle: string;
  title: string;
  summary: string[];
  chapters: Chapter[];
  mechanical: string[];
  checks: Check[];
}

/** An expected failure: printed without a stack trace, with its exit code. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 | 3 = 1,
  ) {
    super(message);
  }
}
