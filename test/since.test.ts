import { expect, test } from "vitest";
import { collect } from "../src/collect.js";
import { show } from "../src/show.js";
import { matchLines } from "../src/since.js";
import { checkStory } from "../src/story.js";
import { Repo, storyFor } from "./repo.js";

const numbered = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join("");
const head = (repo: Repo) => repo.git("rev-parse", "HEAD").trim();

test("matches lines in order", () => {
  expect(matchLines(["a", "b", "}"], ["a", "x", "}", "b", "}"])).toEqual([
    [0, 0],
    [1, 3],
    [2, 4],
  ]);
  expect(matchLines([], ["a"])).toEqual([]);
  expect(matchLines(["a", "a"], ["a"])).toEqual([[0, 0]]);
  // Too long to compare every pair: equal lines are matched without their order.
  const many = Array.from({ length: 3000 }, (_, i) => `${i}`);
  expect(matchLines(["x", ...many, "y"], ["z", ...many.toReversed(), "w"])).toHaveLength(3000);
});

test("finds what is new, what is gone and what stayed since a commit", () => {
  const repo = new Repo({ "a.txt": numbered(1, 40), "b.txt": "b\n", "c.txt": "c\n", "d.txt": "d\n" });
  repo.write({ "a.txt": `first\n${numbered(1, 40)}last\n`, "b.txt": "b1\nb2\n", "c.txt": "c1\n", "d.txt": "d1\n" });
  repo.commit("one");
  const reviewed = head(repo);
  repo.write({ "a.txt": `first\n${numbered(1, 40)}last\nlater\n`, "b.txt": "b1\nb3\n", "c.txt": "c\n" });
  repo.commit("two");

  const bundle = collect({ cwd: repo.dir, base: "main", since: reviewed });
  expect(bundle.hunks.map(({ id, file }) => `${id} ${file}`)).toEqual(["H1 a.txt", "H2 a.txt", "H3 b.txt", "H4 d.txt"]);
  expect(bundle.since).toEqual({
    sha: reviewed,
    hunks: { H2: { fresh: [4], gone: [] }, H3: { fresh: [2], gone: ["+b2"] } },
    dropped: [{ file: "c.txt", lines: ["-c", "+c1"] }],
  });
  expect(collect({ cwd: repo.dir, base: "main", since: "HEAD" }).since).toMatchObject({ hunks: {}, dropped: [] });
  expect(collect({ cwd: repo.dir, base: "main" })).not.toHaveProperty("since");
  expect(() => collect({ cwd: repo.dir, base: "main", since: "nope" })).toThrow("Unknown commit: nope");
});

test("puts a line that is gone next to the lines of its earlier hunk", () => {
  const repo = new Repo({ "a.txt": numbered(1, 40) });
  const write = (last: string) => repo.write({ "a.txt": `top\n${numbered(1, 40)}${last}` });
  write("gone\nstays\n");
  repo.commit("one");
  const reviewed = head(repo);
  write("stays\n");
  repo.commit("two");
  const { since } = collect({ cwd: repo.dir, base: "main", since: reviewed });
  expect(since?.hunks).toEqual({ H2: { fresh: [], gone: ["+gone"] } });
});

test("changes that came in from the base do not count", () => {
  const repo = new Repo({ "a.txt": numbered(1, 20), "z.txt": "z\n" });
  repo.write({ "a.txt": numbered(1, 20).replace("line 18\n", "changed\n") });
  repo.commit("one");
  const reviewed = head(repo);
  repo.git("switch", "-q", "main");
  repo.write({ "a.txt": numbered(1, 20).replace("line 15\n", "new context\n"), "z.txt": "zz\n" });
  repo.commit("elsewhere");
  repo.git("switch", "-q", "feature");
  repo.git("rebase", "-q", "main");

  const { since, hunks } = collect({ cwd: repo.dir, base: "main", since: reviewed });
  expect(hunks).toHaveLength(1);
  expect(since).toEqual({ sha: reviewed, hunks: {}, dropped: [] });
});

test("sees new names, modes and binary content, and compares with an uncommitted state", () => {
  const repo = new Repo({ "a.txt": numbered(1, 20), "b.bin": Buffer.from([0, 1]), "c.txt": "c\n" });
  repo.write({ "a.txt": numbered(1, 21), "b.bin": Buffer.from([0, 2]) });
  const { tree } = collect({ cwd: repo.dir, base: "main", worktree: true }).head;
  repo.git("mv", "a.txt", "moved.txt");
  repo.write({ "b.bin": Buffer.from([0, 3]), "c.txt": "d\n" });
  const { since, hunks } = collect({ cwd: repo.dir, base: "main", worktree: true, since: tree });
  expect(since?.sha).toBe(tree);
  expect(hunks.map(({ id, file }) => [file, since?.hunks[id]])).toEqual([
    ["b.bin", { fresh: [], gone: [] }],
    ["c.txt", { fresh: [0, 1], gone: [] }],
    ["moved.txt", { fresh: [], gone: [] }],
  ]);
});

test("show prints an overview, hunks by id or file, and marks new lines", () => {
  const repo = new Repo({ "a.txt": "a\n", "b.txt": "b\n" });
  repo.write({ "a.txt": "a1\n", "b.txt": "b1\n" });
  repo.commit("one");
  const reviewed = head(repo);
  repo.write({ "a.txt": "a2\n" });
  repo.commit("two");
  const bundle = collect({ cwd: repo.dir, base: "main", since: reviewed });
  const since = `changed since ${reviewed.slice(0, 10)}`;
  expect(show(bundle, [])).toContain(`Hunks (2)\n  H1 a.txt +1 -1  ${since}\n  H2 b.txt +1 -1\n`);
  expect(show(bundle, ["a.txt", "H1"])).toBe(
    `=== H1 a.txt +1 -1\n@@ -1 +1 @@\n  -a\n* +a2\n--- no longer in the diff since ${reviewed.slice(0, 10)}\n  +a1\n`,
  );
  expect(show({ ...bundle, since: undefined }, ["H2"])).toBe("=== H2 b.txt +1 -1\n@@ -1 +1 @@\n-b\n+b1\n");
  expect(() => show(bundle, ["H9"])).toThrow('No hunk or file "H9"');
});

test("rejects tests that do not exist in the reviewed version", () => {
  const repo = new Repo({ "a.ts": "a\n", "a.test.ts": 'test("works")\n' });
  repo.write({ "a.ts": "b\n" });
  repo.commit("x");
  const bundle = collect({ cwd: repo.dir, base: "main" });
  const check = (file: string, name: string) => {
    const story = storyFor(bundle);
    story.chapters[0]?.hunks.forEach((ref) => {
      ref.coveredBy = [{ file, test: name }];
    });
    return checkStory(story, bundle).unassigned;
  };
  expect(check("a.test.ts", "works")).toEqual([]);
  expect(() => check("a.test.ts", "fails")).toThrow('coveredBy[0]: a.test.ts does not contain "fails"');
  expect(() => check("b.test.ts", "works")).toThrow("cannot read b.test.ts");
});
