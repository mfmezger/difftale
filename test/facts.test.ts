import { expect, test } from "vitest";
import { collect } from "../src/collect.js";
import { changedSpans, pairLines } from "../src/intraline.js";
import { Repo } from "./repo.js";

const body = (indent: string) =>
  ["first = load()", "second = parse(first)", "check(second)", "store(second)", "report(second)"]
    .map((line) => `${indent}${line}\n`)
    .join("");

test("finds code that moved to another hunk, whatever its indentation", () => {
  const repo = new Repo({ "a.py": `def run():\n${body("    ")}`, "b.py": "x = 1\n", "c.py": "y = 1\n" });
  repo.write({
    "a.py": "def run():\n    pass\n",
    "b.py": `x = 1\nif x:\n${body("        ")}`,
    "c.py": "return None\n",
  });
  repo.commit("x");
  expect(collect({ cwd: repo.dir, base: "main" }).facts.moved).toEqual([{ from: "H1", to: "H2", lines: 5 }]);
});

test("does not call a reindented block or a few common lines moved", () => {
  const repo = new Repo({ "a.py": body(""), "b.py": "import os\nimport sys\nold()\n" });
  repo.write({ "a.py": `if x:\n${body("    ")}`, "b.py": "new()\n", "c.py": "import os\nimport sys\nother()\n" });
  repo.commit("x");
  expect(collect({ cwd: repo.dir, base: "main" }).facts.moved).toEqual([]);
});

test("pairs removed with added lines", () => {
  expect(pairLines([" x", "-a", "-b", "+A", "+B", "+C", " y", "+z", "-q"])).toEqual([
    [1, 3],
    [2, 4],
  ]);
  expect(pairLines(["-a", "\\ No newline at end of file", "+b"])).toEqual([[0, 2]]);
});

test("marks the words that changed in a line", () => {
  const cut = (before: string, after: string) => {
    const spans = changedSpans(before, after);
    return [spans.before.map(([a, b]) => before.slice(a, b)), spans.after.map(([a, b]) => after.slice(a, b))];
  };
  expect(cut("call(alpha, beta)", "call(alpha, gamma, 1)")).toEqual([["beta"], ["gamma, 1"]]);
  expect(cut("a = old + 1", "b = old + 2")).toEqual([
    ["a", "1"],
    ["b", "2"],
  ]);
  expect(cut("return x", "raise ValueError('no')")).toEqual([[], []]);
  expect(cut("same", "same")).toEqual([[], []]);
});
