import type { Bundle, Hunk, Since } from "./types.js";

/** Above this many comparisons lines are matched greedily. That finds fewer pairs, so more lines count as new. */
const MAX_CELLS = 25_000_000;

const quote = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

/**
 * The command that collects the next version for a second review, to be run at the root of the repository. It carries
 * everything that decides what this review has shown: its base, its head and what was excluded.
 */
export function nextCollect({ base, head, exclude }: Bundle): string {
  const isBranch = head.ref !== head.sha.slice(0, 10);
  return [
    ...["difftale", "collect", base.ref],
    ...(head.worktree ? ["--worktree"] : isBranch ? ["--head", head.ref] : []),
    ...exclude.flatMap((pattern) => ["--exclude", pattern]),
    ...["--since", `${base.sha.slice(0, 12)}..${(head.worktree ? head.tree : head.sha).slice(0, 12)}`],
  ]
    .map(quote)
    .join(" ");
}

/** An added or removed line with its place in the base version. */
interface Change {
  hunk: Hunk;
  /** Index in the hunk. */
  index: number;
  line: string;
  /** Like `line`, but different if the newline at the end of the file is missing. */
  key: string;
  /** Number of a removed line; for an added one, the number of the line it comes after. */
  position: number;
}

/** Where a line of the earlier base is in the current one, if it still exists. */
type LineMap = (line: number) => number | undefined;

/** The path on the old side: it stays the same when a later commit renames the file. */
const origin = ({ file, oldFile }: Hunk) => oldFile ?? file;

function byOrigin(hunks: Hunk[]): Map<string, Hunk[]> {
  const files = new Map<string, Hunk[]>();
  for (const hunk of hunks) {
    const list = files.get(origin(hunk));
    if (list) list.push(hunk);
    else files.set(origin(hunk), [hunk]);
  }
  return files;
}

function changesOf(hunks: Hunk[]): Change[] {
  return hunks.flatMap((hunk) => {
    const changes: Change[] = [];
    let next = Math.max(1, hunk.oldStart);
    for (const [index, line] of hunk.lines.entries()) {
      const key = hunk.lines[index + 1]?.startsWith("\\") ? `${line}\n` : line;
      if (line[0] === "+") changes.push({ hunk, index, line, key, position: next - 1 });
      if (line[0] === "-") changes.push({ hunk, index, line, key, position: next });
      if (line[0] === "-" || line[0] === " ") next++;
    }
    return changes;
  });
}

/** Translate line numbers with the hunks between two versions of a file, which must have no context. */
function lineMap(hunks: Hunk[]): LineMap {
  const edits = hunks.map(({ oldStart, lines }) => {
    const removed = lines.filter((line) => line[0] === "-").length;
    const added = lines.filter((line) => line[0] === "+").length;
    // Without removed lines, git names the line before the insertion.
    return { start: removed > 0 ? oldStart : oldStart + 1, removed, added };
  });
  return (line) => {
    let offset = 0;
    for (const { start, removed, added } of edits) {
      if (line < start) break;
      if (line < start + removed) return undefined;
      offset += added - removed;
    }
    return line + offset;
  };
}

/** Pairs of equal lines in both lists, in order. */
export function matchLines(before: string[], after: string[]): [number, number][] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end++;
  }
  const pairs: [number, number][] = Array.from({ length: start }, (_, i) => [i, i]);
  const rows = before.length - start - end;
  const columns = after.length - start - end;
  if (rows * columns > MAX_CELLS) {
    const positions = new Map<string, number[]>();
    for (let i = start + rows - 1; i >= start; i--) {
      const line = before[i] ?? "";
      const list = positions.get(line);
      if (list) list.push(i);
      else positions.set(line, [i]);
    }
    let last = -1;
    for (let j = start; j < start + columns; j++) {
      const list = positions.get(after[j] ?? "") ?? [];
      while ((list.at(-1) ?? last + 1) <= last) list.pop();
      const i = list.pop();
      if (i === undefined) continue;
      pairs.push([i, j]);
      last = i;
    }
  } else {
    // Length of the longest common subsequence from (i, j) on.
    const width = columns + 1;
    const common = new Uint32Array((rows + 1) * width);
    const at = (i: number, j: number) => common[i * width + j] ?? 0;
    const same = (i: number, j: number) => before[start + i] === after[start + j];
    for (let i = rows - 1; i >= 0; i--) {
      for (let j = columns - 1; j >= 0; j--) {
        common[i * width + j] = same(i, j) ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
      }
    }
    for (let i = 0, j = 0; i < rows && j < columns; ) {
      if (same(i, j)) pairs.push([start + i++, start + j++]);
      else if (at(i + 1, j) >= at(i, j + 1)) i++;
      else j++;
    }
  }
  for (let k = end; k > 0; k--) pairs.push([before.length - k, after.length - k]);
  return pairs;
}

const place = (sign: string | undefined, position: number) => `${sign}${position}`;

/** The changes that are in both versions of the diff: the same text at the same place of the base. */
function matchChanges(then: Change[], now: Change[], map: LineMap): Set<Change> {
  const places = Map.groupBy(now, ({ line, position }) => place(line[0], position));
  const earlier = Map.groupBy(then, ({ line, position }) => {
    if (line[0] === "-") return place("-", map(position) ?? Number.NaN);
    // An added line stays where one of the lines around it is.
    const before = position === 0 ? 0 : map(position);
    const after = (map(position + 1) ?? Number.NaN) - 1;
    return place("+", before !== undefined && places.has(place("+", before)) ? before : after);
  });
  const matched = new Set<Change>();
  for (const [key, old] of earlier) {
    const current = places.get(key) ?? [];
    const keys = (changes: Change[]) => changes.map((change) => change.key);
    for (const [i, j] of matchLines(keys(old), keys(current))) {
      for (const change of [old[i], current[j]]) if (change) matched.add(change);
    }
  }
  return matched;
}

/** The hunk that is closest to a line of the base. */
function closest(hunks: Hunk[], line: number): Hunk | undefined {
  const distance = ({ oldStart, lines }: Hunk) => {
    const end = oldStart + lines.filter((l) => l[0] === "-" || l[0] === " ").length;
    return Math.max(oldStart - line, line - end, 0);
  };
  return hunks.reduce<Hunk | undefined>((best, h) => (best && distance(best) <= distance(h) ? best : h), undefined);
}

/**
 * Compare two versions of a diff by what they add and remove, and where. Context does not count: a hunk that only
 * looks different because the base changed around it needs no second review. In doubt a line counts as new.
 *
 * `base` holds what changed between the bases of the two versions, without context.
 */
export function compareDiffs(before: Hunk[], after: Hunk[], base: Hunk[]): Pick<Since, "hunks" | "dropped"> {
  const hunks: Since["hunks"] = {};
  const dropped: Since["dropped"] = [];
  const earlier = byOrigin(before);
  const later = byOrigin(after);
  const bases = byOrigin(base);

  for (const [name, now] of later) {
    const then = earlier.get(name) ?? [];
    const map = lineMap(bases.get(name) ?? []);
    const entry = (hunk: Hunk) => {
      const change = hunks[hunk.id] ?? { fresh: [], gone: [] };
      hunks[hunk.id] = change;
      return change;
    };
    const [old, current] = [changesOf(then), changesOf(now)];
    const matched = matchChanges(old, current, map);
    for (const change of current) if (!matched.has(change)) entry(change.hunk).fresh.push(change.index);
    for (const change of old) {
      if (matched.has(change)) continue;
      const target = closest(now, map(change.position) ?? change.position);
      if (target) entry(target).gone.push(change.line);
    }
    // A new mode, name or binary content has no lines.
    const details = (list: Hunk[]) => JSON.stringify([list[0]?.file, list[0]?.info]);
    if (now[0] && details(then) !== details(now)) entry(now[0]);
  }
  for (const [name, then] of earlier) {
    if (!later.has(name)) dropped.push({ file: name, lines: changesOf(then).map(({ line }) => line) });
  }
  return { hunks, dropped };
}
