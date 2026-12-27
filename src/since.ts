import type { Hunk, Since } from "./types.js";

/** Above this many comparisons lines are matched without regard to their order. */
const MAX_CELLS = 4_000_000;

const isChange = (line: string) => line[0] === "+" || line[0] === "-";
/** The path on the old side: it stays the same when a later commit renames the file. */
const origin = ({ file, oldFile }: Hunk) => oldFile ?? file;

function byOrigin(hunks: Hunk[]): Map<string, Hunk[]> {
  const files = new Map<string, Hunk[]>();
  for (const hunk of hunks) files.set(origin(hunk), [...(files.get(origin(hunk)) ?? []), hunk]);
  return files;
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
      positions.set(line, [...(positions.get(line) ?? []), i]);
    }
    for (let j = start; j < start + columns; j++) {
      const i = positions.get(after[j] ?? "")?.pop();
      if (i !== undefined) pairs.push([i, j]);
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

/**
 * Compare two versions of a diff by what they add and remove. Context and line numbers do not count: a hunk that only
 * moved because the base did is not a change to review again.
 */
export function compareDiffs(before: Hunk[], after: Hunk[]): Pick<Since, "hunks" | "dropped"> {
  const hunks: Since["hunks"] = {};
  const dropped: Since["dropped"] = [];
  const earlier = byOrigin(before);
  const later = byOrigin(after);

  for (const [name, now] of later) {
    const then = earlier.get(name) ?? [];
    const old = then.flatMap((hunk) => hunk.lines.filter(isChange).map((line) => ({ hunk, line })));
    const owners = now.flatMap((hunk) =>
      hunk.lines.flatMap((line, index) => (isChange(line) ? [{ hunk, line, index }] : [])),
    );
    const entry = (hunk: Hunk) => {
      const change = hunks[hunk.id] ?? { fresh: [], gone: [] };
      hunks[hunk.id] = change;
      return change;
    };
    const pairs = matchLines(
      old.map(({ line }) => line),
      owners.map(({ line }) => line),
    );
    const partner = new Map(pairs);
    const known = new Set(pairs.map(([, j]) => j));
    for (const [j, { hunk, index }] of owners.entries()) if (!known.has(j)) entry(hunk).fresh.push(index);
    // A line that is gone belongs where its neighbours are now, first those from its own earlier hunk.
    const kept = [...partner.keys()].sort((a, b) => a - b);
    let next = 0;
    for (const [i, { hunk, line }] of old.entries()) {
      if (partner.has(i)) {
        next++;
        continue;
      }
      const around = [kept[next - 1], kept[next]].filter((k) => k !== undefined);
      const neighbour = around.find((k) => old[k]?.hunk === hunk) ?? around[0];
      const target = neighbour === undefined ? now[0] : owners[partner.get(neighbour) ?? -1]?.hunk;
      if (target) entry(target).gone.push(line);
    }
    // A new mode, name or binary content has no lines.
    const details = (list: Hunk[]) => JSON.stringify([list[0]?.file, list[0]?.info]);
    if (now[0] && details(then) !== details(now)) entry(now[0]);
  }
  for (const [name, then] of earlier) {
    if (!later.has(name)) dropped.push({ file: name, lines: then.flatMap(({ lines }) => lines.filter(isChange)) });
  }
  return { hunks, dropped };
}
