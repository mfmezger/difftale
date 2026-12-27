import type { Hunk } from "./types.js";

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Undo git's C-style quoting of unusual paths ("a/tab\there"). */
export function unquote(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const parts: Buffer[] = [];
  for (const [, octal, escaped, plain] of path.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gs)) {
    if (octal) parts.push(Buffer.from([Number.parseInt(octal, 8)]));
    else if (escaped) parts.push(Buffer.from([ESCAPES[escaped] ?? escaped.charCodeAt(0)]));
    else parts.push(Buffer.from(plain ?? ""));
  }
  return Buffer.concat(parts).toString("utf8");
}

/** The path after a header keyword. Git ends unquoted names that contain spaces with a tab. */
function headerPath(value: string, prefix: "a/" | "b/" | ""): string {
  return unquote(value.replace(/\t$/, "")).slice(prefix.length);
}

/** Split a git patch into hunks. Every file change yields at least one, even without "@@" lines. */
export function parseDiff(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let file = "";
  let oldFile = "";
  let info: string[] = [];
  let current: Hunk | undefined;
  let blobs = "";
  let fileHasHunk = true;

  const add = (oldStart: number, newStart: number) => {
    current = { id: `H${hunks.length + 1}`, file, oldStart, newStart, lines: [] };
    if (oldFile !== file) current.oldFile = oldFile;
    if (!fileHasHunk && info.length > 0) current.info = info;
    fileHasHunk = true;
    hunks.push(current);
  };
  const endFile = () => {
    if (!fileHasHunk) add(0, 0);
  };

  // Split on "\n" only: a "\r" or "\f" belongs to the line's content.
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    const header = HUNK_HEADER.exec(line);
    if (line.startsWith("diff --git ")) {
      endFile();
      // "a/<path> b/<path>": both halves have the same length unless it is a rename, which names its paths below.
      const paths = line.slice("diff --git ".length);
      file = headerPath(paths.slice((paths.length + 1) / 2), "b/");
      oldFile = file;
      info = [];
      current = undefined;
      fileHasHunk = false;
    } else if (header) {
      add(Number(header[1]), Number(header[2]));
    } else if (current) {
      current.lines.push(line);
    } else if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      oldFile = headerPath(line.slice(line.indexOf(" from ") + 6), "");
      info.push(line);
    } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      file = headerPath(line.slice(line.indexOf(" to ") + 4), "");
      info.push(line);
    } else if (line.startsWith("index ")) {
      blobs = line.replace(/([0-9a-f]{12})[0-9a-f]+/g, "$1");
    } else if (line.startsWith("similarity index ")) {
      // It changes with every edit of the file, and would make its first hunk look different.
    } else if (line !== "" && !/^(--- |\+\+\+ )/.test(line)) {
      info.push(line);
      // Without lines, only the blobs tell one version of the file from the next.
      if (line.startsWith("Binary files ")) info.push(blobs);
    }
  }
  endFile();
  return hunks;
}
