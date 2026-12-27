#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { asset } from "./assets.js";
import { collect, hashHunks } from "./collect.js";
import { render } from "./render.js";
import { show } from "./show.js";
import { checkStory, invalid } from "./story.js";
import { BUNDLE_VERSION, type Bundle, CliError } from "./types.js";

const USAGE = `Turn a git diff into a review page that reads like a story, written by your coding agent.

Usage:
  difftale guide                                 instructions and JSON schema for the agent
  difftale collect [BASE] [options]              write the diff as bundle.json, print its path
  difftale show BUNDLE [ID | FILE]...            print an overview of the bundle, or some of its hunks
  difftale render BUNDLE STORY [options]         check the story, write the page, print its path

Options for collect (BASE defaults to origin/HEAD):
  --head REF           explain REF instead of the checked-out commit
  --worktree           include uncommitted and untracked files
  --exclude PATTERN    leave files out, relative to the current directory; repeatable
  --since REF          mark what changed since the last review; its page names REF
  -o, --output FILE    default: bundle.json in a new temporary directory

Options for render:
  -o, --output FILE    default: difftale.html next to BUNDLE
  --open               open the page in the browser

Exit codes: 0 ok, 1 failure, 2 wrong usage, 3 invalid story`;

/** A hunk above this size is usually generated or minified and not worth the agent's context. */
const LARGE_HUNK_CHARS = 50_000;

const log = (message: string) => process.stderr.write(`${message}\n`);

function parse<T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true });
  } catch (error) {
    throw new CliError((error as Error).message, 2);
  }
}

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new CliError(`Cannot read ${path}: ${(error as Error).message}`);
  }
}

function write(path: string, content: string): void {
  try {
    writeFileSync(path, content);
  } catch (error) {
    throw new CliError(`Cannot write ${path}: ${(error as Error).message}`);
  }
  process.stdout.write(`${path}\n`);
}

function readBundle(path: string): Bundle {
  let bundle: Bundle | null;
  try {
    bundle = JSON.parse(read(path));
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`${path} is not JSON: ${(error as Error).message}`);
  }
  if (bundle?.version !== BUNDLE_VERSION || !Array.isArray(bundle.hunks)) {
    throw new CliError(`${path} is not a bundle this version understands. Run difftale collect again.`);
  }
  if (hashHunks(bundle.hunks) !== bundle.id) {
    throw new CliError(`The hunks in ${path} were changed after difftale collect. Run it again.`);
  }
  return bundle;
}

function openInBrowser(path: string): void {
  const [command, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [path]]
      : process.platform === "win32"
        ? ["explorer.exe", [path]]
        : ["xdg-open", [path]];
  spawn(command, args, { detached: true, stdio: "ignore" })
    .on("error", (error) => log(`Cannot open the browser: ${error.message}`))
    .unref();
}

function runCollect(args: string[]): void {
  const { values, positionals } = parse(args, {
    head: { type: "string" },
    worktree: { type: "boolean" },
    exclude: { type: "string", multiple: true },
    since: { type: "string" },
    output: { type: "string", short: "o" },
  });
  if (positionals.length > 1) throw new CliError("collect takes at most one BASE.", 2);
  if (values.head !== undefined && values.worktree) {
    throw new CliError("--head and --worktree cannot be combined.", 2);
  }

  const { output, ...options } = values;
  const bundle = collect({
    cwd: process.cwd(),
    base: positionals[0],
    ...options,
    warn: (message) => log(`Warning: ${message}`),
  });
  const sizes = bundle.hunks.map((hunk) => hunk.lines.join("\n").length);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  log(`${bundle.hunks.length} hunks, ${total} characters, ${bundle.excluded.length} files excluded`);
  for (const [i, { id, file }] of bundle.hunks.entries()) {
    const size = sizes[i] ?? 0;
    if (size > LARGE_HUNK_CHARS) log(`Large hunk: ${id} ${file} (${size} characters)`);
  }
  if (bundle.since) {
    const changed = Object.keys(bundle.since.hunks).length;
    log(
      `${changed} hunks changed since ${bundle.since.sha.slice(0, 10)}, ${bundle.since.dropped.length} files dropped`,
    );
  }
  const path = output ? resolve(output) : join(mkdtempSync(join(tmpdir(), "difftale-")), "bundle.json");
  write(path, `${JSON.stringify(bundle, null, 1)}\n`);
}

function runShow(args: string[]): void {
  const [path, ...wanted] = parse(args, {}).positionals;
  if (!path) throw new CliError("show needs BUNDLE.", 2);
  process.stdout.write(show(readBundle(path), wanted));
}

async function runRender(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, {
    output: { type: "string", short: "o" },
    open: { type: "boolean" },
  });
  const [bundlePath, storyPath] = positionals;
  if (!bundlePath || !storyPath || positionals.length > 2) throw new CliError("render needs BUNDLE and STORY.", 2);

  const bundle = readBundle(bundlePath);
  const source = read(storyPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw invalid([`not JSON: ${(error as Error).message}`]);
  }
  const { story, unassigned } = checkStory(parsed, bundle);
  const path = resolve(values.output ?? join(dirname(bundlePath), "difftale.html"));
  const page = await render(bundle, story, unassigned);
  if (unassigned.length > 0) log(`Warning: ${unassigned.length} unassigned hunks: ${unassigned.join(", ")}`);
  write(path, page);
  if (values.open) openInBrowser(path);
}

async function main([command, ...args]: string[]): Promise<void> {
  if (command === "collect") return runCollect(args);
  if (command === "show") return runShow(args);
  if (command === "render") return runRender(args);
  if (command === "guide") {
    process.stdout.write(asset("guide.md").replace("{{schema}}", () => asset("story.schema.json").trim()));
  } else if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(`${USAGE}\n`);
  } else if (command === "--version") {
    process.stdout.write(`${JSON.parse(asset("../package.json")).version}\n`);
  } else {
    throw new CliError(`${command ? `Unknown command: ${command}` : "Missing command."}\n\n${USAGE}`, 2);
  }
}

// Whoever reads the output may stop early, as `head` does.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
});

main(process.argv.slice(2)).catch((error: unknown) => {
  log(error instanceof CliError ? error.message : String((error as Error)?.stack ?? error));
  process.exitCode = error instanceof CliError ? error.exitCode : 1;
});
