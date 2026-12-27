import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { collect } from "../src/collect.js";
import { show } from "../src/show.js";
import { matchLines, nextCollect } from "../src/since.js";
import { checkStory } from "../src/story.js";
import type { Bundle } from "../src/types.js";
import { Repo, storyFor } from "./repo.js";

const numbered = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join("");
/** What a page of this bundle tells the agent to pass as `--since`. */
const ref = (bundle: Bundle) => nextCollect(bundle).split(" ").at(-1);
const head = (repo: Repo) => repo.git("rev-parse", "HEAD").trim();

test("matches lines in order", () => {
  expect(matchLines(["a", "b", "}"], ["a", "x", "}", "b", "}"])).toEqual([
    [0, 0],
    [1, 3],
    [2, 4],
  ]);
  expect(matchLines([], ["a"])).toEqual([]);
  expect(matchLines(["a", "a"], ["a"])).toEqual([[0, 0]]);
  // Too long to compare every pair: still in order, so a line that moved is not matched.
  const many = Array.from({ length: 6000 }, (_, i) => `${i}`);
  const moved = [...many.slice(0, 100), ...many.slice(101, 5900), "100", ...many.slice(5900)];
  const pairs = matchLines(["x", ...many, "y"], ["z", ...moved, "w"]);
  expect(pairs).toHaveLength(5999);
  expect(pairs.every(([i, j], k) => k === 0 || (i > (pairs[k - 1]?.[0] ?? 0) && j > (pairs[k - 1]?.[1] ?? 0)))).toBe(
    true,
  );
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
  expect(collect({ cwd: repo.dir, base: "main", since: "HEAD" }).since).toEqual({
    sha: head(repo),
    hunks: {},
    dropped: [],
  });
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

test("a line that moved is new, even past unchanged code or to another function", () => {
  const sinceEdit = (base: string, first: string, second: string) => {
    const repo = new Repo({ "a.txt": base });
    repo.write({ "a.txt": first });
    repo.commit("one");
    const reviewed = head(repo);
    repo.write({ "a.txt": second });
    repo.commit("two");
    return collect({ cwd: repo.dir, base: "main", since: reviewed }).since?.hunks;
  };
  const code = "def pay():\n    debit()\n    log()\n";
  expect(
    sinceEdit(code, code.replace("    debit", "    auth()\n    debit"), code.replace("    log", "    auth()\n    log")),
  ).toEqual({ H1: { fresh: [2], gone: ["+    auth()"] } });

  const two = `first\nold()\n${numbered(1, 20)}second\nold()\n`;
  expect(sinceEdit(two, two.replace("old()", "new()"), two.replace(/old\(\)\n$/, "new()\n"))).toEqual({
    H1: { fresh: [3, 4], gone: ["-old()", "+new()"] },
  });
  expect(sinceEdit("a\n", "a\nb\n", "a\nb")).toEqual({ H1: { fresh: [1], gone: ["+b"] } });
});

test("changes that came in from the base do not count", () => {
  const repo = new Repo({ "a.txt": numbered(1, 20), "z.txt": "z\n" });
  repo.write({ "a.txt": numbered(1, 20).replace("line 18\n", "changed\nadded\n") });
  repo.commit("one");
  const reviewed = head(repo);
  repo.git("switch", "-q", "main");
  const moved = `top\n${numbered(1, 20).replace("line 5\n", "").replace("line 15\n", "new context\nmore\n")}`;
  repo.write({ "a.txt": moved, "z.txt": "zz\n" });
  repo.commit("elsewhere");
  repo.git("switch", "-q", "feature");
  repo.git("rebase", "-q", "main");

  const { since, hunks } = collect({ cwd: repo.dir, base: "main", since: reviewed });
  expect(hunks).toHaveLength(1);
  expect(since).toEqual({ sha: reviewed, hunks: {}, dropped: [] });

  // The same change at another place is not the reviewed one, although the base moved.
  repo.write({ "a.txt": moved.replace("line 12\n", "changed\nadded\n") });
  repo.commit("two");
  const again = collect({ cwd: repo.dir, base: "main", since: reviewed });
  expect(again.since?.hunks).toEqual({ H1: { fresh: [3, 4, 5], gone: ["-line 18", "+changed", "+added"] } });
});

test("sees new names, modes and binary content, and compares with an uncommitted state", () => {
  const repo = new Repo({ "a.txt": numbered(1, 20), "b.bin": Buffer.from([0, 1]), "c.txt": "c\n" });
  repo.write({ "a.txt": numbered(1, 21), "b.bin": Buffer.from([0, 2]) });
  const reviewed = collect({ cwd: repo.dir, base: "main", worktree: true });
  const { tree } = reviewed.head;
  repo.git("mv", "a.txt", "moved.txt");
  repo.write({ "b.bin": Buffer.from([0, 3]), "c.txt": "d\n" });
  const { since, hunks } = collect({ cwd: repo.dir, base: "main", worktree: true, since: ref(reviewed) });
  expect(since?.sha).toBe(tree);
  expect(hunks.map(({ id, file }) => [file, since?.hunks[id]])).toEqual([
    ["b.bin", { fresh: [], gone: [] }],
    ["c.txt", { fresh: [0, 1], gone: [] }],
    ["moved.txt", { fresh: [], gone: [] }],
  ]);
});

test("an uncommitted state is compared with its own base", () => {
  const repo = new Repo({ "a.txt": "a\n", "b.txt": "b\n" });
  repo.write({ "a.txt": "a\nx\n" });
  const reviewed = collect({ cwd: repo.dir, base: "main", worktree: true });
  repo.commit("one");
  repo.git("switch", "-q", "main");
  repo.write({ "a.txt": "a\ny\n", "b.txt": "bb\n" });
  repo.commit("elsewhere");
  repo.git("switch", "-q", "feature");
  repo.git("merge", "-q", "-s", "ours", "main");
  // The merge dropped both changes of the base, which nobody has reviewed.
  const { since, hunks } = collect({ cwd: repo.dir, base: "main", worktree: true, since: ref(reviewed) });
  expect(hunks.map(({ file }) => file)).toEqual(["a.txt", "b.txt"]);
  expect(since).toMatchObject({
    hunks: { H1: { fresh: expect.arrayContaining([1]) }, H2: { fresh: [0, 1] } },
    dropped: [],
  });
  expect(() => collect({ cwd: repo.dir, base: "main", since: reviewed.head.tree })).toThrow("Pass BASE..TREE");
});

test("names the whole command for the next review", () => {
  const repo = new Repo({ "a.txt": "a\n", "sub/b.lock": "b\n", "sub/it's.txt": "c\n" });
  repo.write({ "a.txt": "a1\n", "sub/b.lock": "b1\n", "sub/it's.txt": "c1\n" });
  repo.commit("one");
  const [base, now] = [repo.git("rev-parse", "main").slice(0, 12), head(repo).slice(0, 12)];
  const bundle = collect({ cwd: `${repo.dir}/sub`, base: "main", exclude: ["*.lock", "it's.txt"] });
  expect(nextCollect(bundle)).toBe(
    `difftale collect main --head feature '--exclude=sub/*.lock' '--exclude=sub/it'\\''s.txt' --since ${base}..${now}`,
  );
  const again = collect({ cwd: repo.dir, base: "main", head: "feature", exclude: bundle.exclude, since: ref(bundle) });
  expect(again.excluded).toEqual(bundle.excluded);
  expect(again.since).toEqual({ sha: head(repo), hunks: {}, dropped: [] });

  const absolute = collect({ cwd: `${repo.dir}/sub`, base: "main", exclude: [`${repo.dir}/sub/b.lock`] });
  expect(absolute.exclude).toEqual([`${repo.dir}/sub/b.lock`]);

  repo.git("switch", "-q", "--detach");
  expect(nextCollect(collect({ cwd: repo.dir, base: "main" }))).toBe(`difftale collect main --since ${base}..${now}`);
  expect(nextCollect(collect({ cwd: repo.dir, base: "main", worktree: true }))).toContain(
    "collect main --worktree --since",
  );
});

test("the next review keeps its base when the first one was relative to HEAD", () => {
  const next = (repo: Repo, ...args: string[]) => {
    const path = repo.cli("collect", ...args).stdout.trim();
    const command = nextCollect(JSON.parse(readFileSync(path, "utf8")));
    return () => {
      const result = repo.cli(...command.split(" ").slice(1));
      expect(result.status).toBe(0);
      const bundle: Bundle = JSON.parse(readFileSync(result.stdout.trim(), "utf8"));
      return [
        bundle.base.ref,
        bundle.head.ref,
        bundle.hunks.map(({ file }) => file),
        Object.keys(bundle.since?.hunks ?? {}),
      ];
    };
  };
  const repo = new Repo({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
  const base = repo.git("rev-parse", "main").slice(0, 12);
  repo.write({ "a.txt": "a1\n" });
  repo.commit("one");
  const relative = ["HEAD~1", "@~1", repo.git("rev-parse", "main").trim()].map((ref) => next(repo, ref));
  const sha = next(repo, "main", "--head", head(repo));
  const uncommitted = next(repo, "main", "--worktree");
  repo.write({ "b.txt": "b1\n" });
  repo.commit("two");
  repo.write({ "c.txt": "c1\n" });
  repo.commit("three");
  const all = ["a.txt", "b.txt", "c.txt"];
  for (const run of relative) expect(run()).toEqual([base, "feature", all, ["H2", "H3"]]);
  expect(sha()).toEqual(["main", "feature", all, ["H2", "H3"]]);
  expect(uncommitted()).toEqual(["main", "feature", all, ["H2", "H3"]]);

  const [start] = [repo.git("rev-parse", "HEAD").slice(0, 12)];
  repo.write({ "a.txt": "a2\n" });
  const own = [next(repo, "HEAD", "--worktree"), next(repo, "feature", "--worktree")];
  repo.write({ "b.txt": "b2\n" });
  repo.commit("four");
  for (const run of own) expect(run()).toEqual([start, "feature", ["a.txt", "b.txt"], ["H2"]]);
});

test("translates places for more files than fit on a command line", () => {
  const files = (text: string) => Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`f${i}.txt`, text]));
  const repo = new Repo(files(numbered(1, 9)));
  repo.write(files(numbered(1, 10)));
  repo.commit("one");
  const reviewed = head(repo);
  repo.git("switch", "-q", "main");
  repo.write(files(`top\n${numbered(1, 9)}`));
  repo.commit("elsewhere");
  repo.git("switch", "-q", "feature");
  repo.git("rebase", "-q", "main");
  expect(collect({ cwd: repo.dir, base: "main", since: reviewed }).since).toEqual({
    sha: reviewed,
    hunks: {},
    dropped: [],
  });
});

test("another similarity of a renamed file is not a change", () => {
  const repo = new Repo({ "a.txt": numbered(1, 100) });
  repo.git("mv", "a.txt", "b.txt");
  const write = (text: string) => repo.write({ "b.txt": text });
  write(numbered(1, 100).replace("line 5\n", "new\n"));
  repo.commit("one");
  const reviewed = head(repo);
  write(
    numbered(1, 100)
      .replace("line 5\n", "new\n")
      .replace(/line 8\d\n/g, ""),
  );
  repo.commit("two");
  expect(Object.keys(collect({ cwd: repo.dir, base: "main", since: reviewed }).since?.hunks ?? {})).toEqual(["H2"]);
});

test("show prints an overview, hunks by id or file, and marks new lines", () => {
  const repo = new Repo({ "a.txt": "a\n", "b.txt": "b\n" });
  repo.write({ "a.txt": "a1\n", "b.txt": "b1\n" });
  repo.commit("one\n\nBecause.");
  const reviewed = head(repo);
  repo.write({ "a.txt": "a2\n" });
  repo.commit("two");
  const bundle = collect({ cwd: repo.dir, base: "main", since: reviewed });
  const since = `changed since ${reviewed.slice(0, 10)}`;
  expect(show(bundle, [])).toMatch(
    new RegExp(`^Bundle ${bundle.id}\nmain\\.\\.\\.feature at .*\nFor the next review: ${nextCollect(bundle)}\n`),
  );
  expect(show(bundle, [])).toContain("one\n\n    Because.");
  expect(show(bundle, [])).toContain(`Hunks (2)\n  H1 a.txt +1 -1  ${since}\n  H2 b.txt +1 -1\n`);
  expect(show(bundle, ["a.txt", "H1"])).toBe(
    `=== H1 a.txt +1 -1\n@@ -1 +1 @@\n  -a\n* +a2\n--- no longer in the diff since ${reviewed.slice(0, 10)}\n  +a1\n`,
  );
  expect(show({ ...bundle, since: undefined }, ["H2"])).toBe("=== H2 b.txt +1 -1\n@@ -1 +1 @@\n-b\n+b1\n");
  repo.write({ "a.txt": "a\n" });
  repo.commit("three");
  const dropped = collect({ cwd: repo.dir, base: "main", since: reviewed });
  expect(show(dropped, [])).toContain("  a.txt (2 lines, show them by the name of the file)\n");
  expect(show(dropped, ["a.txt"])).toBe(`=== a.txt, no longer in the diff since ${reviewed.slice(0, 10)}\n-a\n+a1\n`);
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
