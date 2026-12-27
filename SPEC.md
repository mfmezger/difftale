# difftale: spec

Status: decided on 2026-12-24. All milestones are implemented, see [Milestones](#milestones).

## Problem

A diff is sorted by file, not by meaning. On a large branch, especially one written by an agent, the reviewer has to separate cause, consequence and noise alone.

## Goal

`difftale` turns a git diff into a review page in reading order: chapters that say why, a short note next to every important hunk, and a few concrete checks.

It is for the author first, reviewing their own and agent-written branches. Then for colleagues who receive the HTML file.

### Non-goals for v1

- Not a bug finder and not a replacement for code review.
- No server, no hosting, no accounts.
- No posting of pull request comments.
- No model calls of its own: a coding agent writes the story. An API route, for example for CI, can come later; `story.json` is the interface for it.

## Principles

1. **Nothing disappears.** Every hunk is on the page, and the page names what `--exclude` or `--worktree` left out. A committed `.gitattributes` cannot hide lines with `-diff`; only the user's own `.git/info/attributes` can. What the model does not place is shown as "Unassigned", not hidden as "Mechanical".
2. **The model only cites ids.** Code on the page always comes from git, never from the model. The one exception is the output of commands the agent ran for a check; the page says so.
3. **Facts before the model.** What can be computed (moved code, removed names) is computed and given to the model.
4. **One file.** The HTML works offline and loads nothing.
5. **English only.** Interface, story, CLI output, guide and skill, whatever the language of the chat.

## Architecture

Three steps with JSON in between. The CLI is purely local:

```
git diff --> collect --> bundle.json --> write the story --> story.json --> render --> HTML
             (local)                     (coding agent)                     (local)
```

- `bundle.json`: schema version, id (a hash of the hunks), base and head SHA, commit messages, excluded files, uncommitted changes that could not be included, hunks with ids, [computed facts](#computed-facts).
- `story.json`: the bundle's id, title, summary, chapters (why, how, flow, hunks with the tests that cover them, tests), `mechanical`, checks with evidence. `assets/story.schema.json` defines it.
- `render` checks the story against the bundle:
  - A violated schema, another bundle's id, and unknown or duplicate hunk ids, and tests that the reviewed version does not contain, are errors (exit code 3). No page is written.
  - A bundle whose hunks no longer match its id is an error (exit code 1).
  - Missing hunks are a warning on stderr that lists the ids (exit code 0). The page shows them open under "Unassigned" and states their number at the top.

## CLI

```
difftale collect [BASE]                  hunks and facts, no model
difftale show bundle.json [ID | FILE]    print an overview or some hunks as text
difftale render bundle.json story.json   check the story and write the HTML
difftale guide                           instructions and JSON schema for the agent
```

- `BASE` defaults to `origin/HEAD`. The comparison is `BASE...HEAD`.
- `--head REF` explains another branch without checking it out.
- `--worktree` adds uncommitted changes and untracked files that are not ignored. It cannot be combined with `--head`.
- `--exclude PATTERN` leaves files out of the bundle; the page lists them. Patterns are relative to the current directory, and one that matches no changed file causes a warning.
- `--since REF` marks what changed since REF, see [Reviewing again](#reviewing-again).
- `--output` and, for `render`, `--open`. By default the files go to a temporary directory, so they never end up in a `--worktree` diff.
- stdout holds only the resulting path (or the guide, or what `show` prints). Everything else goes to stderr.
- Exit codes: 0 ok, 1 failure, 2 wrong usage, 3 invalid story.
- Input is local git refs only. The agent resolves pull request numbers and URLs, not the CLI.

## Computed facts

`collect` computes them, the agent uses them for the story, and the page shows them even if the story does not.

- **Moved code**: at least 4 lines, and half of the smaller side, that one hunk removes and another adds, whatever the indentation. Both hunks link to each other, and the moved lines are dimmed.
- **Names still in use**: a top-level name that the diff removes from a module although another file still imports it from there or uses it as `module.name`. For Python, JavaScript and TypeScript; compilers find the rest. It resolves import statements but does not parse the code, so it can miss cases. Uses in the same file are left to linters. The page lists it under the checks.

## Reading

- The page opens with the title, the summary and a map of the change: one row per chapter, one tile per hunk, as wide as the hunk is long. It shows what was added and removed, which hunks are tests and which ones a check is about. The map is computed.
- A chapter can have a `flow`: the steps before and after the change. The agent names the steps, `render` draws them and puts equal steps below each other.
- A check is also shown next to the hunk it is about. If the agent answered it, the page shows the result, the command and its output.
- Next to a hunk stand the tests that cover it, or that the agent found none. The page says that the agent named them; `render` checks only that the name occurs in the file.
- Dark is the default; `t` switches to light and the browser remembers it. Headings and code use JetBrains Mono (SIL Open Font License), embedded in the page and without ligatures; running text uses the system font. Blue is the only accent; red and green are reserved for the diff.
- Unified or side-by-side view (`s`). The words that changed within a line are marked.
- Long hunks are folded behind a button that says how many lines it hides.
- Every chapter has a "Reviewed" tick. `j`/`k` move between chapters, `n` to the next one without a tick. The page ends with the chapters still to review.
- Without JavaScript the page is complete: unified, unfolded, without comments and ticks.

## Reviewing again

- `collect --since REF` compares the diff with the one at REF, an earlier commit of the branch. It is written as `BASE..COMMIT`, or `BASE..TREE` for uncommitted changes, so that the base of that review is known; a commit alone works too. The earlier diff has its own merge base, so changes that came in from the base do not count.
- A line counts as reviewed only if the same text was added or removed at the same place of the base. If the base itself changed, places are translated; in doubt a line counts as new. New lines are marked, and earlier changes that are gone are listed at their hunk, or at the top if the whole file is gone.
- The page then opens with only the hunks that changed, and those with a comment whose code did not change. It says how many are hidden in each chapter, and `u` shows everything.
- A BASE such as `HEAD~1` is replaced by its commit, because it means another one after the next commit.
- "Copy as prompt" and `show` contain the whole command for the next review, with its base, head and `--exclude` patterns. Without the patterns, a file that the earlier page left out would count as reviewed.
- Paper shows everything, also what is folded or unchanged on the screen.

## Comments

- Every hunk can take comments, on the whole hunk or on a line (click its number).
- "Copy as prompt" collects all comments with file, line, code excerpt, text and the head SHA, to paste into the agent.
- Comments live only in the browser's `localStorage`. Passing on the HTML file does not pass them on.
- They are tied to the content of the hunk, for the same repository, base and head. If it changes in a later run, or if it is one of several identical hunks and their number changes, they are listed at the top as "outdated", with links to the hunks of their file, and no longer copied. A "reviewed" tick expires instead.
- Browsers decide which local files share storage. Where each file has its own, comments carry over only if the page is written to the same path again (`--output`).
- If `localStorage` is blocked, the page still works and says that nothing is saved.

## Skill

The skill is a folder in this repository, installed with `npx skills add mfmezger/difftale`. It is thin on purpose: it says when to use the tool and points to `difftale guide`. It runs the CLI with `npx`. Steps, writing rules and JSON schema come from the CLI, so they always match its version.

The agent writes the story itself and can look things up in the repository. Where possible a fresh subagent does it: that keeps the diff out of the main context, and the author of the code does not explain their own work.

## Changes from the prototype (skills PR #10)

- The model has to name mechanical hunks explicitly. The rest is shown open as "Unassigned", with a warning.
- "Reviewed" ticks are tied to the content of a chapter's hunks. They expire when it changes.
- The API call and the model options are gone. The prompt moved to `difftale guide`.
- CSS and JS live in their own files instead of an f-string.

## Technology

- TypeScript on Node 22 or newer. Runs without installation: `npx difftale`.
- No UI framework: `render` writes finished HTML and a small script handles interaction. Reconsider if the page becomes an app.
- HTML is built with templates that escape values automatically.
- Syntax highlighting with Shiki at render time, not in the browser.
- As few runtime dependencies as possible; currently Shiki only.
- Distribution: a public npm package.

## Privacy

- The CLI makes no network requests and needs no keys. One exception is up to git: in a partial clone it fetches missing file contents from the remote.
- The coding agent reads the diff and the commit messages, so they reach its model provider. `--exclude` keeps files out, and `--worktree` does not store their content anywhere. It does not filter commit messages.
- `collect` does not change the working tree, any index, refs or configuration, and it does not run the hooks in the hooks directory. Hooks that the user defines as `hook.*` settings, new in recent git versions, still run. `--worktree` writes git objects, and runs the clean filters that `git add` would run, such as Git LFS.

## Milestones

1. **Walking skeleton (done).** `collect`, `guide`, `render` and the skill, tried on a real branch. Unified view, highlighting, checks, unassigned hunks, `j`/`k` navigation.
2. **Review tool (done).** Comments, "reviewed" ticks, side-by-side view, folding, changed parts within a line, moved code and dangling names as facts.
3. **Release.** Redesigned page, reviewing again, evidence and tests. Publish to npm under the MIT license, let the skill use `npx difftale`, close skills PR #10 with a pointer to this repository.
