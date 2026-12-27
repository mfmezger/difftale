import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { Bundle, Story } from "../src/types.js";
import { cli, Repo, storyFor, tempDir } from "./repo.js";

/** Collect the repository's branch, write the story and render it. */
function tell(repo: Repo, change: (story: Story, bundle: Bundle) => void = () => {}, options: string[] = []) {
  const dir = tempDir();
  const bundlePath = join(dir, "bundle.json");
  const collected = repo.cli("collect", "main", "-o", bundlePath, ...options);
  expect(collected).toMatchObject({ status: 0, stdout: `${bundlePath}\n` });
  const bundle: Bundle = JSON.parse(readFileSync(bundlePath, "utf8"));
  const story = storyFor(bundle);
  change(story, bundle);
  writeFileSync(bundlePath, JSON.stringify(bundle));
  writeFileSync(join(dir, "story.json"), JSON.stringify(story));
  const result = repo.cli("render", bundlePath, join(dir, "story.json"));
  const path = join(dir, "difftale.html");
  return { result, path, page: existsSync(path) ? readFileSync(path, "utf8") : "" };
}

function changedRepo(): Repo {
  const repo = new Repo({ "a.ts": "const a = 1;\n", "b.txt": "b\n", "c.txt": "c\n" });
  repo.write({ "a.ts": "const a = 2;\n", "b.txt": "<script>alert(1)</script>\n", "c.txt": "d\n" });
  repo.commit("change");
  return repo;
}

/** The text of a page, without the tags that highlighting puts into code. */
const text = (page: string) => page.replace(/<[^>]*>/g, "");
const ids = (page: string) => [...page.matchAll(/<article class="hunk" id="(H\d+)"/g)].map((m) => m[1]).sort();

test("renders every hunk exactly once, highlighted and self-contained", () => {
  const { result, path, page } = tell(changedRepo(), (story) => {
    story.chapters[0]?.hunks.pop();
    story.chapters[0]?.hunks.pop();
    story.mechanical = ["H2"];
    if (story.chapters[0]) story.chapters[0].tests = [{ id: "H3", note: "proves `c`" }];
  });
  expect(result).toMatchObject({ status: 0, stdout: `${path}\n`, stderr: "" });
  expect(ids(page)).toEqual(["H1", "H2", "H3"]);
  expect(page).toMatch(/<span class="t\d+">const<\/span>/);
  expect(page).toContain("proves <code>c</code>");
  expect(page).not.toMatch(/(src|href)="(?!#)/);
});

test("shows forgotten hunks as unassigned and warns", () => {
  const { result, page } = tell(changedRepo(), (story) => story.chapters[0]?.hunks.pop());
  expect(result.status).toBe(0);
  expect(result.stderr).toContain("1 unassigned hunks: H3");
  expect(ids(page)).toEqual(["H1", "H2", "H3"]);
  expect(page).toContain('<section id="unassigned"');
  expect(page).toContain("1 hunk not covered by the story");
});

test("escapes code and story text", () => {
  const { page } = tell(changedRepo(), (story) => {
    story.title = "<img src=x> `<b>`";
    story.checks = [{ text: "</script><i>", hunk: "H1" }];
  });
  expect(page).not.toMatch(/<img|<b>|<i>|<script>alert/);
  expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
});

test("names on the page what --worktree could not include", () => {
  const repo = new Repo({ "a.txt": "a\n" });
  repo.write({ "a.txt": "b\n" });
  repo.git("init", "-q", "nested");
  const { page } = tell(repo, undefined, ["--worktree"]);
  expect(page).toContain("1 uncommitted change not on this page");
  expect(page).toContain("<li>the nested repository nested/</li>");
});

test("rejects a bundle from another version", () => {
  const { result } = tell(changedRepo(), (_, bundle) => {
    bundle.version = 1;
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Run difftale collect again");
});

test("rejects a bundle whose code was changed", () => {
  const { result, path } = tell(changedRepo(), (_, bundle) => bundle.hunks[0]?.lines.push("+invented"));
  expect(result).toMatchObject({ status: 1, stdout: "" });
  expect(result.stderr).toContain("were changed after difftale collect");
  expect(existsSync(path)).toBe(false);
});

test("rejects an invalid story with exit code 3 and writes no page", () => {
  const { result, path } = tell(changedRepo(), (story) => story.mechanical.push("H1"));
  expect(result).toMatchObject({ status: 3, stdout: "" });
  expect(existsSync(path)).toBe(false);
});

test.each([
  ["moved away", (bundle: Bundle) => renameSync(bundle.repo, `${bundle.repo}-moved`)],
  ["broken", (bundle: Bundle) => writeFileSync(join(bundle.repo, ".git/HEAD"), "broken")],
])("still renders when the repository is %s", (_, breakRepo) => {
  const dir = tempDir();
  const repo = changedRepo();
  tell(repo, (story, bundle) => {
    writeFileSync(join(dir, "bundle.json"), JSON.stringify(bundle));
    writeFileSync(join(dir, "story.json"), JSON.stringify(story));
    breakRepo(bundle);
  });
  const moved = `${repo.dir}-moved`;
  if (existsSync(moved)) onTestFinished(() => rmSync(moved, { recursive: true }));
  const result = cli(dir, "render", "bundle.json", "story.json");
  expect(result).toMatchObject({ status: 0, stderr: "" });
  expect(text(readFileSync(join(dir, "difftale.html"), "utf8"))).toContain("const a = 2;");
});

test("highlights files that follow a submodule named like a source file", () => {
  const repo = new Repo({ "z.js": "const a = 1;\n" });
  repo.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},chart.js`);
  repo.write({ "z.js": "const a = 2;\n" });
  repo.git("add", "z.js");
  repo.git("commit", "-q", "-m", "x");
  expect(tell(repo).page).toMatch(/<span class="t\d+">const<\/span>/);
});

test("shows the bundle's code when the repository's content differs", () => {
  const { page } = tell(changedRepo(), (_, bundle) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: bundle.repo, encoding: "utf8" }).trim();
    writeFileSync(join(bundle.repo, "a.ts"), "const foreign = 3;\n");
    git("add", "-A");
    bundle.head.tree = git("write-tree");
  });
  expect(text(page)).toContain("const a = 2;");
  expect(page).not.toContain("foreign");
});

test("shows moved code, changed words and names that are still used", () => {
  const block = ["one()", "two()", "three()", "four()"].map((call) => `  ${call};\n`).join("");
  const repo = new Repo({
    "a.ts": `export function gone() {\n${block}}\n`,
    "b.ts": 'import { gone } from "./a";\nconst size = "small <b>";\n',
  });
  repo.write({
    "a.ts": "export {};\n",
    "b.ts": 'import { gone } from "./a";\nconst size = "large <b>";\n',
    "c.ts": `function fresh() {\n${block}}\n`,
  });
  repo.commit("x");
  const { page } = tell(repo);
  expect(page).toContain('<a href="#H3" title="4 lines">moved to H3</a>');
  expect(page).toContain('<a href="#H1" title="4 lines">moved from H1</a>');
  expect(page.match(/<tr class="(add|del) mv">/g)).toHaveLength(8);
  expect(page).toContain("<code>gone</code> in b.ts:1");
  expect(page).toContain("<mark>small</mark> &lt;b&gt;");
});

test("marks line endings that change, lists excluded files, prints no stray values", () => {
  const repo = new Repo({ "a.txt": "a\r\n", "crlf.txt": "a\r\n", "x.lock": "a\n" });
  repo.write({ "a.txt": "a\n", "crlf.txt": "b\r\n", "x.lock": "b\n" });
  repo.commit("x");
  const { page } = tell(
    repo,
    (story) => {
      if (story.chapters[0]) story.chapters[0].how = [];
    },
    ["--exclude", "*.lock"],
  );
  expect(page.match(/␍/g)).toHaveLength(1);
  expect(page).toContain("<li><code>x.lock</code></li>");
  expect(page).not.toMatch(/^(0|undefined|false)$/m);
});

test("explains wrong usage with exit code 2", () => {
  const repo = changedRepo();
  expect(repo.cli().status).toBe(2);
  expect(repo.cli("tell").stderr).toContain("Unknown command: tell");
  expect(repo.cli("render", "x").status).toBe(2);
  expect(repo.cli("collect", "--nope").status).toBe(2);
  expect(repo.cli("collect", "--head", "main", "--worktree").status).toBe(2);
  expect(repo.cli("collect", "nope").status).toBe(1);
});

test("guide contains the schema", () => {
  const { stdout } = changedRepo().cli("guide");
  expect(stdout).toContain('"mechanical"');
  expect(stdout).not.toContain("{{schema}}");
});

test("show stops quietly when its reader does", () => {
  const repo = new Repo({ "a.txt": "a\n" });
  repo.write({ "a.txt": "long line\n".repeat(100_000) });
  repo.commit("x");
  const path = repo.cli("collect", "main").stdout.trim();
  const command = `"${process.execPath}" "${join(import.meta.dirname, "../dist/cli.js")}" show "${path}" H1 | head -1`;
  expect(spawnSync("sh", ["-c", command], { encoding: "utf8" })).toMatchObject({
    stdout: "=== H1 a.txt +100000 -1\n",
    stderr: "",
  });
});
