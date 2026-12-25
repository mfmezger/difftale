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

/** The dangling names, as "name in file: references", after a change to these files. */
function dangling(before: Record<string, string>, after: Record<string, string>): string[] {
  const repo = new Repo(before);
  repo.write(after);
  repo.commit("x");
  return collect({ cwd: repo.dir, base: "main" }).facts.dangling.map(
    ({ name, file, references }) => `${name} in ${file}: ${references.join(" ")}`,
  );
}

test.each([
  [
    "an overload is left",
    "u.ts",
    "export function run(a: 1): 1;\nexport function run(a: any) {}\n",
    "export function run(a: any) {}\n",
  ],
  ["it is re-exported", "u.ts", "export function run() {}\n", 'export {\n  other,\n  run,\n} from "./x";\n'],
  ["it is unpacked", "u.ts", "export const run = 1;\n", "export const { a, run } = make();\n"],
  ["it is a const enum", "u.ts", "export const enum run { A }\nx();\n", "export const enum run { A, B }\ny();\n"],
  [
    "it is defined deeper",
    "u.py",
    "def run():\n    pass\n",
    "try:\n    import fast\nexcept E:\n    def run():\n        pass\n",
  ],
  ["it is imported", "u.py", "def run():\n    pass\n", "from x import (\n    other,\n    run,\n)\n"],
  ["it is one of several targets", "u.py", "run = 1\n", "other, run = 1, 2\n"],
  ["it is in a group", "u.go", "const run = 1\n", "const (\n\tother = 1\n\trun = 1\n)\n"],
  ["it is used from elsewhere", "u.rs", "pub fn run() {}\n", "pub use x::{other, run};\n"],
])("does not call a name gone when %s", (_, file, before, after) => {
  const user = { [`main${file.slice(1)}`]: "u.run\n" };
  expect(dangling({ [file]: before, ...user }, { [file]: after })).toEqual([]);
  // The same change without the name is reported.
  expect(dangling({ [file]: before, ...user }, { [file]: "\n" })).toHaveLength(file === "u.go" ? 0 : 1);
});

test("captures names, not keywords", () => {
  expect(
    dangling({ "u.rs": "static mut COUNT: u8 = 0;\n", "m.rs": "use u;\nCOUNT; mut x\n" }, { "u.rs": "\n" }),
  ).toEqual(["COUNT in u.rs: m.rs:2"]);
});

test("a name that moved is only missing where it is still taken from the old place", () => {
  const before = {
    "util.py": "def parse_it():\n    pass\n",
    "stale.py": "from util import parse_it\n",
    "moved.py": "import util\nfrom fresh import parse_it\n",
    "through.py": "import util\nfrom package import parse_it\n",
  };
  expect(dangling(before, { "util.py": "\n", "fresh.py": "def parse_it():\n    pass\n" })).toEqual([
    "parse_it in util.py: stale.py:1",
  ]);
  expect(
    dangling(
      { "util.ts": "export function run() {}\n", "stale.ts": 'import { a, run } from "./util";\n' },
      { "util.ts": "run();\n", "fresh.ts": "export function run() {}\n" },
    ),
  ).toEqual(["run in util.ts: stale.ts:1 util.ts:1"]);
});

test("scripts without imports share their names", () => {
  const before = { "util.js": "function helper() {}\n", "page.js": "// needs util\nhelper();\n" };
  expect(dangling(before, { "util.js": "\n", "core.js": "function helper() {}\n" })).toEqual([]);
  expect(dangling(before, { "util.js": "helper('to import');\n", "core.js": "function helper() {}\n" })).toEqual([]);
  expect(dangling(before, { "util.js": "\n" })).toEqual(["helper in util.js: page.js:2"]);
});

test("files of a Go package share their names", () => {
  const before = { "app/a.go": "package app\nfunc helper() {}\n" };
  const after = { "app/a.go": "package app\nvar x = helper()\n" };
  expect(dangling(before, { ...after, "app/b.go": "package app\nfunc helper() {}\n" })).toEqual([]);
  expect(dangling(before, { ...after, "other/b.go": "package other\nfunc helper() {}\n" })).toHaveLength(1);
});

test("a module that became a directory still provides its names", () => {
  const before = { "app/util.py": "def parse_it():\n    pass\n", "main.py": "from app.util import parse_it\n" };
  const repo = new Repo(before);
  repo.git("rm", "-q", "app/util.py");
  repo.write({ "app/util/__init__.py": "from .parse import *\n", "app/util/parse.py": before["app/util.py"] });
  repo.commit("x");
  expect(collect({ cwd: repo.dir, base: "main" }).facts.dangling).toEqual([]);
});

test("reads long lines and minified files quickly", () => {
  const cases: [string, string, string][] = [
    ["u.py", "def run():\n    pass\n", `${"a, ".repeat(20000)}\nfrom x import (${"q, ".repeat(20000)}\n`],
    ["u.ts", "export function run() {}\n", "import a export { a const {a ".repeat(10000)],
    ["u.rs", "pub fn run() {}\n", "use a ".repeat(30000)],
  ];
  for (const [file, before, after] of cases) {
    const start = performance.now();
    expect(dangling({ [file]: before }, { [file]: `${after}\nrun()\n` })).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(5000);
  }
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
