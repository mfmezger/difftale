import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import type { Bundle, Story } from "../src/types.js";

const CLI = join(import.meta.dirname, "../dist/cli.js");

/** A temporary directory that is removed after the test. */
export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "difftale-test-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Run the built CLI. */
export function cli(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
}

/** A git repository with one commit on `main`, checked out on the branch `feature`. */
export class Repo {
  readonly dir = tempDir();

  constructor(files: Record<string, string | Buffer>) {
    this.git("init", "-q", "-b", "main");
    this.git("config", "user.name", "Test");
    this.git("config", "user.email", "test@example.com");
    this.git("config", "commit.gpgsign", "false");
    this.git("config", "core.autocrlf", "false");
    this.write(files);
    this.commit("base");
    this.git("switch", "-q", "-c", "feature");
  }

  git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }

  write(files: Record<string, string | Buffer>): void {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(this.dir, path)), { recursive: true });
      writeFileSync(join(this.dir, path), content);
    }
  }

  commit(message: string): void {
    this.git("add", "-A");
    this.git("commit", "-q", "-m", message);
  }

  cli(...args: string[]) {
    return cli(this.dir, ...args);
  }
}

/** A valid story that puts every hunk into one chapter. */
export function storyFor(bundle: Bundle): Story {
  return {
    bundle: bundle.id,
    title: "A title",
    summary: ["A summary"],
    chapters: [{ title: "A chapter", why: "A reason", hunks: bundle.hunks.map(({ id }) => ({ id })) }],
    mechanical: [],
    checks: [],
  };
}
