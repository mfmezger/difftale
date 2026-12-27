import { expect, test } from "vitest";
import { collect } from "../src/collect.js";
import { Repo } from "./repo.js";

/** The dangling names, as "name in file: references", after a change to these files. `undefined` deletes one. */
function dangling(before: Record<string, string>, after: Record<string, string | undefined>): string[] {
  const repo = new Repo(before);
  for (const [path, content] of Object.entries(after)) if (content === undefined) repo.git("rm", "-q", path);
  repo.write(
    Object.fromEntries(Object.entries(after).flatMap(([path, content]) => (content ? [[path, content]] : []))),
  );
  repo.commit("x");
  return collect({ cwd: repo.dir, base: "main" }).facts.dangling.map(
    ({ name, file, references }) => `${name} in ${file}: ${references.join(" ")}`,
  );
}

const PY = "def run(x):\n    pass\n\n\nkept = 1\n";
const TS = "export function run() {}\nexport const kept = 1;\n";

test.each([
  ["app/main.py", "from app.util import run\n", "1"],
  ["app/main.py", "from .util import (\n    kept,  # run\n    run as r,\n)\n", "3"],
  ["app/sub/main.py", "def f():\n    from ..util import kept, run\n", "2"],
  ["app/main.py", "from util import run\n", "1"],
  ["main.py", "import app.util\n\napp.util.run(1)\napp.util.kept\n", "3"],
  ["main.py", "from app import util as u, x\n\nu.run(1)  # u.run\nu.run(2)\n", "3 main.py:4"],
  ["app/main.py", "from . import util\nx = [util.run]\n", "2"],
])("finds what %s still takes from a Python module: %j", (path, source, lines) => {
  const result = dangling({ "app/util.py": PY, [path]: source }, { "app/util.py": "kept = 2\n" });
  expect(result).toEqual([`run in app/util.py: ${path}:${lines}`]);
});

test.each([
  ["app/main.ts", 'import { kept, run } from "./util";\n', "1"],
  ["app/main.tsx", 'import type {\n  kept,\n  type run as R,\n} from "../app/util.js"\n', "3"],
  ["web/main.js", 'import * as u from "@/app/util";\nu.kept();\nu.run();\n', "3"],
  ["app/main.js", 'const { kept, run: r } = require("./util");\n', "1"],
  ["app/main.js", 'const util = require("./util");\nutil.run();\n', "2"],
  ["app/index.ts", 'export { run } from "./util";\n', "1"],
  ["app/App.vue", '<script>\nimport { run } from "./util"\n</script>\n', "2"],
])("finds what %s still takes from a script module: %j", (path, source, lines) => {
  const result = dangling({ "app/util.ts": TS, [path]: source }, { "app/util.ts": "export const kept = 2;\n" });
  expect(result).toEqual([`run in app/util.ts: ${path}:${lines}`]);
});

test("finds imports of a deleted module and of an index file", () => {
  const before = {
    "app/__init__.py": PY,
    "app/util.py": PY,
    "a.py": "from app import run\n",
    "b.py": "import app.util\n",
  };
  expect(dangling({ ...before, "c.py": "from app.util import kept\n" }, { "app/util.py": undefined })).toEqual([
    "kept in app/util.py: c.py:1",
  ]);
  expect(dangling(before, { "app/__init__.py": "kept = 2\n" })).toEqual(["run in app/__init__.py: a.py:1"]);
  const web = { "lib/index.ts": TS, "a.ts": 'import { run } from "./lib";\n' };
  expect(dangling(web, { "lib/index.ts": "export const kept = 2;\n" })).toEqual(["run in lib/index.ts: a.ts:1"]);
});

test("finds a use of the old place although another file has the name now", () => {
  const before = {
    "app/util.py": PY,
    "stale.py": "from app.util import run\n",
    "moved.py": "from app.new import run\n",
  };
  expect(dangling(before, { "app/util.py": "kept = 1\n", "app/new.py": PY })).toEqual([
    "run in app/util.py: stale.py:1",
  ]);
});

test.each([
  // The module still has the name.
  ["py", "from x import (\n    other,\n    run,\n)\n"],
  ["py", "from x import *\n"],
  ["py", "try:\n    import fast\nexcept E:\n    def run():\n        pass\n"],
  ["ts", 'export * from "./x";\n'],
  ["ts", 'export { run } from "./x";\n'],
  ["ts", "export const { a, run } = make();\n"],
])("accepts a %s module that provides the name in another way: %j", (extension, after) => {
  const user = extension === "py" ? "from app.util import run\n" : 'import { run } from "./util";\n';
  const before = { [`app/util.${extension}`]: extension === "py" ? PY : TS, [`app/main.${extension}`]: user };
  expect(dangling(before, { [`app/util.${extension}`]: after })).toEqual([]);
});

test.each([
  // The file does not take the name from the module.
  ["py", "from app.util import kept\n\nkept.run()\nx = 'util.run'\n\n\ndef run():\n    '''util.run'''\n"],
  ["py", "import app.util\n\nparser.run()\n# app.util.run\nprint('app.util.run')\n"],
  ["py", "from other.util import run\n"],
  ["py", "from app.util import util\n\nutil.run()\n"],
  ["ts", 'import { kept } from "./util";\nuser.run;\nlog("run was retired");\n// import { run } from "./util";\n'],
  [
    "ts",
    'import { run } from "util";\nimport { run as r } from "@scope/util";\nimport { run as s } from "./x/util";\n',
  ],
  ["ts", 'import util from "./util";\nutil.run();\n'],
  ["ts", 'function run() {}\n\nexport { run }\nexport { kept } from "./util"\n'],
  ["ts", 'import * as util from "./util";\nfunction f(util: X) {\n  util.run();\n}\n'],
  ["ts", 'const t = `\nimport { run } from "./util";\n`;\n'],
  ["py", 'T = """\nfrom app.util import run\n"""\n'],
  ["py", "from app import util\n\n\ndef f(util):\n    return util.run\n"],
])("does not take other uses in a %s file for this one: %j", (extension, user) => {
  const before = { [`app/util.${extension}`]: extension === "py" ? PY : TS, [`app/main.${extension}`]: user };
  expect(dangling(before, { [`app/util.${extension}`]: "\n" }).filter((entry) => entry.startsWith("run"))).toEqual([]);
});

test("does not judge an import that can mean another module", () => {
  const before = { "a/app/util.py": PY, "b/app/util.py": PY, "main.py": "from app.util import run\n" };
  expect(dangling(before, { "a/app/util.py": "kept = 1\n" })).toEqual([]);
  expect(
    dangling({ "app/logging.py": PY, "main.py": "from logging import run\n" }, { "app/logging.py": "\n" }),
  ).toEqual([]);
});

test("does not blame a module whose package moved or that another app has too", () => {
  const user = { "tests/a.py": "from pkg import run\n", "tests/b.py": "import mod\n\nmod.run()\n" };
  const moved = { "pkg/__init__.py": undefined, "mod.py": undefined, "src/pkg/__init__.py": "def run(y):\n    pass\n" };
  expect(dangling({ "pkg/__init__.py": PY, "mod.py": PY, ...user }, { ...moved, "src/mod.py": "run = 1\n" })).toEqual(
    [],
  );
  const apps = {
    "admin/src/utils.ts": TS,
    "web/src/utils/index.ts": 'export * from "./dates";\n',
    "web/src/utils/dates.ts": TS,
    "web/src/page.ts": 'import { run } from "@/utils";\n',
  };
  expect(dangling(apps, { "admin/src/utils.ts": "export const kept = 1;\n" })).toEqual([]);
});

test("does not take an object of a package for its module of the same name", () => {
  const before = { "app/__init__.py": "from .app import app\n", "app/app.py": `${PY}app = Flask()\n` };
  const after = { "app/app.py": "kept = 1\napp = Flask()\n" };
  expect(dangling({ ...before, "main.py": "from app import app\n\napp.run()\n" }, after)).toEqual([]);
});

test("accepts a module that became a directory, and a name that became a submodule", () => {
  const init = "from .parse import *\n";
  const before = { "app/util.py": PY, "main.py": "from app.util import run\n" };
  expect(dangling(before, { "app/util.py": undefined, "app/util/__init__.py": init, "app/util/parse.py": PY })).toEqual(
    [],
  );
  const submodule = { "app/__init__.py": PY, "main.py": "from app import run\n" };
  expect(dangling(submodule, { "app/__init__.py": "kept = 1\n", "app/run.py": "x = 1\n" })).toEqual([]);
});

test("leaves uses in the same file to linters", () => {
  expect(dangling({ "a.py": "config = load()\n" }, { "a.py": "def go(config):\n    return config.x\n" })).toEqual([]);
});

test("reads a string literal of many megabytes", () => {
  const before = { "app/util.ts": TS, "app/main.ts": 'import { run } from "./util";\n' };
  for (const quote of ['"', "'", "`"]) {
    const long = `const run = ${quote}${"A".repeat(9_000_000)}${quote};\n`;
    expect(dangling({ ...before, "engine.ts": long }, { "app/util.ts": "\n" })).toHaveLength(1);
  }
}, 60_000);

test("reads long lines and minified files quickly", () => {
  const cases: [string, string, string][] = [
    ["py", "from x import (", "q, "],
    ["py", "from x import a\n", "import "],
    ["ts", "", "import a export { a const {a "],
    ["ts", "", "import a\n"],
    ["ts", "x('", "/* ` "],
  ];
  for (const [extension, start, part] of cases) {
    const [util, main] = [`app/util.${extension}`, `app/main.${extension}`];
    const user = `${extension === "py" ? "from app.util import run" : 'import { run } from "./util";'}\n${start}`;
    const before = performance.now();
    const found = dangling(
      { [util]: extension === "py" ? PY : TS, [main]: user + part.repeat(30000) },
      { [util]: "\n" },
    );
    expect(found).toEqual([`run in ${util}: ${main}:1`]);
    expect(performance.now() - before).toBeLessThan(5000);
  }
});
