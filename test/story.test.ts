import { expect, test } from "vitest";
import { checkStory } from "../src/story.js";
import type { Bundle } from "../src/types.js";
import { storyFor } from "./repo.js";

const hunk = (id: string) => ({ id, file: "a", oldStart: 1, newStart: 1, lines: ["+a"] });
const bundle: Bundle = {
  version: 4,
  id: "abc",
  repo: "/nowhere",
  base: { ref: "main", sha: "0" },
  head: { ref: "x", sha: "1", tree: "2", worktree: false },
  commits: [],
  exclude: [],
  excluded: [],
  omitted: [],
  facts: { moved: [], dangling: [] },
  hunks: [hunk("H1"), hunk("H2"), hunk("H3")],
};

test("accepts a complete story", () => {
  expect(checkStory(storyFor(bundle), bundle).unassigned).toEqual([]);
});

test("returns forgotten hunks instead of failing", () => {
  const story = { ...storyFor(bundle), chapters: [], mechanical: ["H2"] };
  expect(checkStory(story, bundle).unassigned).toEqual(["H1", "H3"]);
});

test.each([
  ["another bundle", { bundle: "zzz" }, 'does not match the bundle\'s id "abc"'],
  ["an unknown hunk", { mechanical: ["H9"] }, "story.mechanical: unknown hunk H9"],
  ["a duplicate hunk", { mechanical: ["H1"] }, "H1 is already in story.chapters[0].hunks"],
  ["an unknown hunk in a check", { checks: [{ text: "t", hunk: "H9" }] }, "story.checks[0].hunk: unknown hunk H9"],
  [
    "a misspelt field",
    { chapters: [{ title: "t", why: "w", hunks: [], test: [] }] },
    "story.chapters[0].test: unknown",
  ],
  ["a wrong type", { summary: "text" }, "story.summary: expected array, got string"],
  ["an empty text", { title: " " }, "story.title: must not be empty"],
  [
    "an unknown kind of step",
    { chapters: [{ title: "t", why: "w", hunks: [{ id: "H1" }], flow: { after: [{ text: "s", kind: "x" }] } }] },
    "story.chapters[0].flow.after[0].kind: must be one of new, gone, problem",
  ],
  [
    "an unknown hunk in a step",
    { chapters: [{ title: "t", why: "w", hunks: [{ id: "H1" }], flow: { after: [{ text: "s", hunk: "H9" }] } }] },
    "story.chapters[0].flow.after[0].hunk: unknown hunk H9",
  ],
  ["an empty chapter", { chapters: [{ title: "t", why: "w", hunks: [] }] }, "story.chapters[0]: has no hunks"],
])("rejects %s", (_, change, message) => {
  expect(() => checkStory({ ...storyFor(bundle), ...change }, bundle)).toThrow(message);
});

test("rejects something that is not a story", () => {
  expect(() => checkStory(null, bundle)).toThrow("story: expected object, got null");
  expect(() => checkStory({}, bundle)).toThrow("story.chapters: missing");
});
