import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { expect, onTestFinished, test } from "vitest";
import { collect } from "../src/collect.js";
import { unquote } from "../src/diff.js";
import { Repo } from "./repo.js";

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

test("splits a file into hunks with line numbers", () => {
  const before = lines(40);
  const repo = new Repo({ "a.txt": `${before.join("\n")}\n` });
  const after = before.with(1, "changed 2").toSpliced(30, 0, "added");
  repo.write({ "a.txt": `${after.join("\n")}\n` });
  repo.commit("change a\n\nbecause");

  const bundle = collect({ cwd: repo.dir, base: "main" });
  expect(bundle.hunks.map((h) => [h.id, h.file, h.oldStart, h.newStart])).toEqual([
    ["H1", "a.txt", 1, 1],
    ["H2", "a.txt", 28, 28],
  ]);
  expect(bundle.hunks[0]?.lines).toContain("-line 2");
  expect(bundle.commits.map((c) => c.message)).toEqual(["change a\n\nbecause"]);
});

test("keeps changes that have no hunks, and header facts of those that do", () => {
  const text = `${lines(20).join("\n")}\n`;
  const repo = new Repo({
    "old name.txt": text,
    "moved.txt": text.toUpperCase(),
    "run.sh": "echo\n",
    bin: Buffer.from([0, 1]),
  });
  repo.git("mv", "old name.txt", "new name.txt");
  repo.git("mv", "moved.txt", "edited.txt");
  repo.write({ "edited.txt": `${text.toUpperCase()}more\n`, bin: Buffer.from([0, 2]), empty: "" });
  repo.git("add", "-A");
  repo.git("update-index", "--chmod=+x", "run.sh");
  repo.git("commit", "-q", "-m", "x");

  const byFile = new Map(collect({ cwd: repo.dir, base: "main" }).hunks.map((h) => [h.file, h]));
  expect([...byFile.keys()].sort()).toEqual(["bin", "edited.txt", "empty", "new name.txt", "run.sh"]);
  expect(byFile.get("new name.txt")).toMatchObject({ oldFile: "old name.txt", lines: [] });
  expect(byFile.get("edited.txt")).toMatchObject({ oldFile: "moved.txt" });
  expect(byFile.get("edited.txt")?.lines).toContain("+MORE".toLowerCase());
  expect(byFile.get("run.sh")?.info).toEqual(["old mode 100644", "new mode 100755"]);
  expect(byFile.get("bin")?.info?.join()).toContain("Binary files");
  expect(byFile.get("empty")?.info).toEqual(["new file mode 100644"]);
});

test("reads unusual paths and contents", () => {
  const repo = new Repo({
    "ä b.txt": "x\n",
    'q"\t.txt': "x\n",
    "crlf.txt": "a\r\nb\r\n",
    "sql.txt": "-- drop\n++ x\n",
  });
  repo.write({ "ä b.txt": "y\n", 'q"\t.txt': "y\n", "crlf.txt": "a\r\nc\r\n", "sql.txt": "" });
  repo.commit("x");
  const byFile = new Map(collect({ cwd: repo.dir, base: "main" }).hunks.map((h) => [h.file, h]));
  expect([...byFile.keys()].sort()).toEqual(["crlf.txt", 'q"\t.txt', "sql.txt", "ä b.txt"]);
  expect(byFile.get("crlf.txt")?.lines).toEqual([" a\r", "-b\r", "+c\r"]);
  expect(byFile.get("sql.txt")?.lines).toEqual(["--- drop", "-++ x"]);
  expect(unquote('"a/\\303\\244\\\\"')).toBe("a/ä\\");
});

test("ignores the user's diff configuration", () => {
  const repo = new Repo({ "a.txt": "one\n\ntwo\n" });
  repo.write({ "a.txt": "one\n\nthree\n" });
  repo.commit("x");
  const expected = collect({ cwd: repo.dir, base: "main" }).hunks;
  for (const [key, value] of Object.entries({
    "diff.noprefix": "true",
    "diff.mnemonicPrefix": "true",
    "diff.external": "false",
    "diff.suppressBlankEmpty": "true",
    "diff.context": "0",
    "color.ui": "always",
  })) {
    repo.git("config", key, value);
  }
  expect(collect({ cwd: repo.dir, base: "main" }).hunks).toEqual(expected);
  expect(expected[0]?.lines).toEqual([" one", " ", "-two", "+three"]);
});

test("--worktree sees uncommitted and untracked files and leaves the index alone", () => {
  const repo = new Repo({ "a.txt": "a\n", ".gitignore": "ignored\n" });
  repo.write({ "a.txt": "b\n", "new.txt": "n\n", ignored: "i\n" });
  const status = repo.git("status", "--porcelain");
  const bundle = collect({ cwd: repo.dir, base: "main", worktree: true });
  expect(bundle.hunks.map((h) => h.file)).toEqual(["a.txt", "new.txt"]);
  expect(repo.git("status", "--porcelain")).toBe(status);
  expect(() => collect({ cwd: repo.dir, base: "main" })).toThrow("No changes");
});

test("--head explains another branch, from a subdirectory too", () => {
  const repo = new Repo({ "a.txt": "a\n", "dir/b.txt": "b\n" });
  repo.write({ "a.txt": "b\n" });
  repo.commit("x");
  repo.git("switch", "-q", "main");
  const bundle = collect({ cwd: `${repo.dir}/dir`, base: "main", head: "feature" });
  expect(bundle.hunks.map((h) => h.file)).toEqual(["a.txt"]);
  expect(bundle.head.ref).toBe("feature");
});

test("--exclude leaves files out and names them", () => {
  const repo = new Repo({ "a.txt": "a\n", "x/pkg.lock": "a\n" });
  repo.write({ "a.txt": "b\n", "x/pkg.lock": "b\n" });
  repo.commit("x");
  const bundle = collect({ cwd: repo.dir, base: "main", exclude: ["*.lock"] });
  expect(bundle.hunks.map((h) => h.file)).toEqual(["a.txt"]);
  expect(bundle.excluded).toEqual(["x/pkg.lock"]);
  expect(() => collect({ cwd: repo.dir, base: "main", exclude: ["*"] })).toThrow("2 changed files are excluded");
});

test("--worktree sees a same-size edit made right after a commit", async () => {
  const repo = new Repo({ "a.txt": "a\n" });
  repo.write({ "a.txt": "b\n" });
  await new Promise((resolve) => setTimeout(resolve, 1100)); // the index copy must not look newer than the edit
  expect(collect({ cwd: repo.dir, base: "main", worktree: true }).hunks[0]?.lines).toEqual(["-a", "+b"]);
});

test("--worktree works in a sparse checkout", () => {
  const repo = new Repo({ "in/a.txt": "a\n", "out/b.txt": "b\n" });
  repo.git("sparse-checkout", "set", "in");
  repo.write({ "in/a.txt": "b\n", "out/new.txt": "n\n" });
  const bundle = collect({ cwd: repo.dir, base: "main", worktree: true });
  expect(bundle.hunks.map((h) => h.file)).toEqual(["in/a.txt", "out/new.txt"]);
  expect(bundle.omitted).toEqual([]);
});

test("--exclude is relative to the current directory and warns when it matches nothing", () => {
  const repo = new Repo({ "a.txt": "a\n", "svc/secret.env": "a\n" });
  repo.write({ "a.txt": "b\n", "svc/secret.env": "b\n" });
  repo.commit("x");
  const warnings: string[] = [];
  const run = (cwd: string) =>
    collect({ cwd, base: "main", exclude: ["secret.env"], warn: (m) => warnings.push(m) }).excluded;
  expect(run(`${repo.dir}/svc`)).toEqual(["svc/secret.env"]);
  expect(warnings).toEqual([]);
  expect(run(repo.dir)).toEqual([]);
  expect(warnings).toEqual(["--exclude secret.env matches no changed file"]);
  expect(() => collect({ cwd: repo.dir, base: "main", exclude: [":(icase)A.TXT"] })).toThrow("plain path or pattern");
});

test("names an excluded file that was renamed to an included one", () => {
  const repo = new Repo({ "pkg.lock": "a\nb\nc\n" });
  repo.git("mv", "pkg.lock", "plain.txt");
  repo.commit("x");
  const bundle = collect({ cwd: repo.dir, base: "main", exclude: ["*.lock"] });
  expect(bundle.excluded).toEqual(["pkg.lock"]);
  expect(bundle.hunks.map((h) => h.file)).toEqual(["plain.txt"]);
});

test("shows submodule changes that .gitmodules asks to ignore", () => {
  const repo = new Repo({ ".gitmodules": '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n' });
  repo.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
  repo.git("commit", "-q", "-m", "x");
  expect(collect({ cwd: repo.dir, base: "main" }).hunks.map((h) => h.file)).toEqual(["sub"]);
});

test("--worktree sees ignored submodule bumps and warns about what it cannot include", () => {
  const repo = new Repo({ "a.txt": "a\n" });
  const nest = (dir: string) => {
    repo.git("init", "-q", dir);
    repo.git(
      "-C",
      dir,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    );
  };
  nest("sub");
  repo.write({ ".gitmodules": '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n' });
  repo.git("-c", "advice.addEmbeddedRepo=false", "add", "-f", ".gitmodules", "sub");
  repo.git("commit", "-q", "-m", "add submodule");
  nest("sub");
  repo.write({ "sub/dirty.txt": "x\n", "a.txt": "b\n" });
  repo.git("init", "-q", "nested");

  const warnings: string[] = [];
  const bundle = collect({ cwd: repo.dir, base: "HEAD", worktree: true, warn: (m) => warnings.push(m) });
  expect(bundle.hunks.map((h) => h.file)).toEqual(["a.txt", "sub"]);
  expect(warnings).toEqual([
    "not included: the nested repository nested/",
    "not included: uncommitted changes inside the submodule sub",
  ]);
});

test("--worktree names edits that git was told to hide", () => {
  const repo = new Repo({
    "a.txt": "a\n",
    "assumed.txt": "a\n",
    "gone.txt": "a\n",
    "skipped.txt": "a\n",
    "same.txt": "a\n",
  });
  const sub = new Repo({ "s.txt": "s\n" });
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", sub.dir, "sub");
  repo.commit("add submodule");
  repo.git("update-index", "--assume-unchanged", "assumed.txt", "gone.txt", "same.txt", "sub");
  repo.git("-C", "sub", "checkout", "-q", "--detach", "HEAD~0");
  repo.git("-C", "sub", "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "x", "--allow-empty");
  rmSync(`${repo.dir}/gone.txt`);
  repo.git("update-index", "--skip-worktree", "skipped.txt");
  repo.write({ "a.txt": "b\n", "assumed.txt": "b\n", "skipped.txt": "b\n", "same.txt": "a\n" });
  const flags = repo.git("ls-files", "-v");
  const bundle = collect({ cwd: repo.dir, base: "HEAD", worktree: true });
  expect(bundle.hunks.map((h) => h.file)).toEqual(["a.txt"]);
  expect(bundle.omitted).toEqual([
    "the change to assumed.txt, which git was told to hide",
    "the change to gone.txt, which git was told to hide",
    "the change to skipped.txt, which git was told to hide",
    "the change to sub, which git was told to hide",
  ]);
  expect(repo.git("ls-files", "-v")).toBe(flags);
});

test("--worktree neither stores nor needs to read excluded files, but names them", () => {
  const repo = new Repo({ "a.txt": "a\n", "svc/old.env": "a\n", "svc/gone.env": "a\n", "svc/locked.env": "a\n" });
  repo.write({ "a.txt": "b\n", "svc/old.env": "SECRET\n", "svc/new.env": "SECRET\n", "svc/locked.env": "b\n" });
  repo.git("rm", "-q", "--cached", "svc/gone.env");
  rmSync(`${repo.dir}/svc/gone.env`);
  chmodSync(`${repo.dir}/svc/locked.env`, 0);
  const warnings: string[] = [];
  const bundle = collect({
    cwd: `${repo.dir}/svc`,
    base: "main",
    worktree: true,
    exclude: ["*.env"],
    warn: (m) => warnings.push(m),
  });
  expect(bundle.hunks.map((h) => h.file)).toEqual(["a.txt"]);
  expect(bundle.excluded).toEqual(["svc/gone.env", "svc/locked.env", "svc/new.env", "svc/old.env"]);
  expect(warnings).toEqual([]);
  const secret = repo.git("hash-object", "svc/new.env").trim();
  expect(() => repo.git("cat-file", "-e", secret)).toThrow();
});

test("--worktree reports submodules whose changes git hides or cannot read", () => {
  const repo = new Repo({ "a.txt": "a\n" });
  const sub = new Repo({ "s.txt": "s\n" });
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", sub.dir, "sub");
  repo.commit("add submodule");
  repo.write({ "a.txt": "b\n" });
  const omitted = () => collect({ cwd: repo.dir, base: "HEAD", worktree: true }).omitted;
  expect(omitted()).toEqual([]);

  repo.git("-C", "sub", "config", "status.showUntrackedFiles", "no");
  repo.write({ "sub/new.txt": "x\n" });
  expect(omitted()).toEqual(["uncommitted changes inside the submodule sub"]);

  rmSync(`${repo.dir}/sub/new.txt`);
  repo.git("update-index", "--assume-unchanged", "sub"); // otherwise "git add" fails first
  repo.write({ ".git/modules/sub/index": "junk" });
  expect(omitted()).toEqual(["uncommitted changes inside the submodule sub"]);
});

test("--worktree does not store an excluded file that is in a merge conflict", () => {
  const repo = new Repo({ "a.txt": "a\n", "svc/x.env": "a\n" });
  repo.write({ "a.txt": "b\n", "svc/x.env": "b\n" });
  repo.commit("ours");
  repo.git("switch", "-q", "main");
  repo.write({ "svc/x.env": "c\n" });
  repo.commit("theirs");
  repo.git("switch", "-q", "feature");
  expect(() => repo.git("merge", "main")).toThrow();
  repo.write({ "svc/x.env": "SECRET\n" });
  const bundle = collect({ cwd: `${repo.dir}/svc`, base: "main~1", worktree: true, exclude: ["*.env"] });
  expect(bundle.excluded).toEqual(["svc/x.env"]);
  expect(bundle.hunks.map((h) => h.file)).toEqual(["a.txt"]);
  const secret = repo.git("hash-object", "svc/x.env").trim();
  expect(() => repo.git("cat-file", "-e", secret)).toThrow();
});

test("--worktree works in a repository with a split index", () => {
  const repo = new Repo({ "a.txt": "a\n" });
  repo.git("config", "core.splitIndex", "true");
  repo.write({ "a.txt": "b\n" });
  const files = readdirSync(`${repo.dir}/.git`);
  expect(collect({ cwd: repo.dir, base: "main", worktree: true }).hunks).toHaveLength(1);
  expect(readdirSync(`${repo.dir}/.git`)).toEqual(files);
});

test("--worktree runs no hooks and leaves the indexes of submodules alone", () => {
  const repo = new Repo({ "a.txt": "a\n" });
  const sub = new Repo({ "s.txt": "s\n" });
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", sub.dir, "sub");
  repo.commit("add submodule");
  const hook = `${repo.dir}/.git/hook.sh`;
  repo.write({ ".git/hook.sh": `#!/bin/sh\ntouch "${repo.dir}/hook-ran"\n`, "a.txt": "b\n" });
  chmodSync(hook, 0o755);
  repo.git("config", "core.fsmonitor", hook);
  repo.write({ ".git/hooks/post-index-change": readFileSync(hook) });
  chmodSync(`${repo.dir}/.git/hooks/post-index-change`, 0o755);
  utimesSync(`${repo.dir}/sub/s.txt`, 1, 1); // makes "git status" want to refresh the submodule's index
  const index = readFileSync(`${repo.dir}/.git/modules/sub/index`);

  collect({ cwd: repo.dir, base: "HEAD", worktree: true });
  expect(existsSync(`${repo.dir}/hook-ran`)).toBe(false);
  expect(readFileSync(`${repo.dir}/.git/modules/sub/index`).equals(index)).toBe(true);
});

test("attributes do not hide the lines of text files", () => {
  const repo = new Repo({ "a.ts": "a\n" });
  repo.write({ ".gitattributes": "*.ts -diff\n", "a.ts": "b\n" });
  repo.commit("x");
  const run = () => collect({ cwd: repo.dir, base: "main", head: "feature" }).hunks;
  const hunks = run();
  expect(hunks.find((h) => h.file === "a.ts")?.lines).toEqual(["-a", "+b"]);
  repo.git("switch", "-q", "main");
  expect(run()).toEqual(hunks);
});

test("--worktree copes with core.safecrlf and reports unreadable directories", () => {
  const repo = new Repo({ "a.txt": "a\n" });
  repo.git("config", "core.autocrlf", "input");
  repo.git("config", "core.safecrlf", "true");
  repo.write({ "a.txt": "b\r\n", "private/x.txt": "x\n" });
  repo.git("add", "private");
  repo.git("update-index", "--skip-worktree", "private/x.txt");
  chmodSync(`${repo.dir}/private`, 0);
  onTestFinished(() => chmodSync(`${repo.dir}/private`, 0o700));
  const warnings: string[] = [];
  const bundle = collect({ cwd: repo.dir, base: "main", worktree: true, warn: (m) => warnings.push(m) });
  expect(bundle.hunks.map((h) => h.file)).toEqual(["a.txt", "private/x.txt"]);
  expect(warnings).toEqual(["not included: the unreadable directory private/"]);
  expect(bundle.omitted).toEqual(["the unreadable directory private/"]);
});

test("keeps different bytes different in files that are not UTF-8", () => {
  const repo = new Repo({ "latin.txt": Buffer.from("caf\xe9 ä\n", "latin1") });
  repo.write({ "latin.txt": Buffer.from("caf\xe8 ä\n", "latin1") });
  repo.commit("x");
  expect(collect({ cwd: repo.dir, base: "main" }).hunks[0]?.lines).toEqual(["-café ä", "+cafè ä"]);
});

test("names hunks that are too large to read", () => {
  const repo = new Repo({ "min.js": "a" });
  repo.write({ "min.js": "b".repeat(60_000) });
  repo.commit("x");
  const { stderr } = repo.cli("collect", "main", "-o", `${repo.dir}/bundle.json`);
  expect(stderr).toContain("Large hunk: H1 min.js (");
});

test("reports unknown refs", () => {
  const repo = new Repo({ "a.txt": "a\n" });
  expect(() => collect({ cwd: repo.dir })).toThrow("git remote set-head");
  expect(() => collect({ cwd: repo.dir, base: "--output=x" })).toThrow("Unknown commit: --output=x");
});
