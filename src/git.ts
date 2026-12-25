import { spawnSync } from "node:child_process";
import { CliError } from "./types.js";

export interface GitOptions {
  cwd: string;
  /** Sent to stdin. */
  input?: string;
  env?: Record<string, string>;
}

/** Keeps git from running the repository's hooks and from writing shared index files into it. GIT_OPTIONAL_LOCKS below keeps it from refreshing an index. */
const QUIET = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false"];

function spawnGit(args: string[], { cwd, env, input }: GitOptions) {
  return spawnSync("git", [...QUIET, ...args], {
    cwd,
    env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", ...env },
    input,
    maxBuffer: 2 ** 30,
  });
}

function run(args: string[], options: GitOptions) {
  const result = spawnGit(args, options);
  if (result.error) throw new CliError(`Cannot run git: ${result.error.message}`);
  return result;
}

/** Run git and return stdout; fail with git's own message. `warn` receives what git reports when it succeeds. */
export function git(args: string[], options: GitOptions, warn?: (message: string) => void): string {
  const result = run(args, options);
  const message = decode(result.stderr).trim();
  if (result.status !== 0) throw new CliError(`git failed: ${message}`);
  if (message) warn?.(message);
  return decode(result.stdout);
}

/** Run git and return stdout, or undefined when git reports a failure. */
export function tryGit(args: string[], options: GitOptions): string | undefined {
  const result = run(args, options);
  return result.status === 0 ? decode(result.stdout) : undefined;
}

/** Read many "<tree>:<path>" objects with one git process. Whatever cannot be read is left out, even all of it. */
export function readObjects(names: string[], cwd: string): Map<string, string> {
  const objects = new Map<string, string>();
  const input = names.map((name) => `${name}\0`).join("");
  const result = spawnGit(["cat-file", "--batch", "-z"], { cwd, input });
  if (result.error) return objects;
  const { stdout } = result;
  let position = 0;
  for (const name of names) {
    const missing = Buffer.from(`${name} missing\n`);
    if (stdout.subarray(position, position + missing.length).equals(missing)) {
      position += missing.length;
      continue;
    }
    // "<sha> <type> <size>\n<content>\n"
    const end = stdout.indexOf(10, position);
    const header = stdout.toString("latin1", position, Math.max(end, position));
    if (/^[0-9a-f]+ submodule$/.test(header)) {
      position = end + 1;
      continue;
    }
    const size = /^[0-9a-f]+ \w+ (\d+)$/.exec(header)?.[1];
    if (size === undefined) break; // no repository, or an answer we do not understand
    position = end + 1 + Number(size) + 1;
    objects.set(name, decode(stdout.subarray(end + 1, position - 1)));
  }
  return objects;
}

/** Decode as UTF-8, and lines or names that are not valid UTF-8 as Latin-1, so that different bytes stay different. */
function decode(bytes: Buffer): string {
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const decodePart = (part: Buffer) => {
    try {
      return utf8.decode(part);
    } catch {
      return undefined;
    }
  };
  const whole = decodePart(bytes);
  if (whole !== undefined) return whole;
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 10 && bytes[i] !== 0 && i < bytes.length - 1) continue;
    const part = bytes.subarray(start, i + 1);
    parts.push(decodePart(part) ?? part.toString("latin1"));
    start = i + 1;
  }
  return parts.join("");
}
