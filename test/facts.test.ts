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

test("names definitions that are gone but still used", () => {
  const repo = new Repo({
    "app/util.py": "def parse_it(x):\n    return x\n\n\ndef renamed():\n    pass\n\n\nLIMIT = 3\n",
    "app/main.py": "from app.util import parse_it\n\n# parse_it is great\nparse_it(1)\nparse_items()\n",
    "app/own.py": "import util\n\n\ndef parse_it():\n    pass\n",
    "app/unrelated.py": "parse_it = other.LIMIT\n",
    "web/a.ts": "export function helper() {}\nexport const kept = 1;\n",
    "web/b.ts": 'import { helper } from "./a";\n',
    "app/alias.py": "from app.util import kept as parse_it\n\nparse_it()\n",
    "web/c.ts": 'import { kept } from "./a";\n$("#helper");\nget("helper", kept);\n',
    "docs.md": "parse_it lives in util\n",
  });
  repo.write({ "app/util.py": "def renamed(y):\n    pass\n", "web/a.ts": "export const kept = 2;\n" });
  repo.commit("x");
  expect(collect({ cwd: repo.dir, base: "main" }).facts.dangling).toEqual([
    { name: "parse_it", file: "app/util.py", references: ["app/main.py:1", "app/main.py:4"] },
    { name: "helper", file: "web/a.ts", references: ["web/b.ts:1"] },
  ]);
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
