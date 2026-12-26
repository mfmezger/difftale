/** Half-open character ranges. */
export type Spans = [start: number, end: number][];

const MAX_WORDS = 400;
const SCALE = 100;
/** Below this share of common text two lines are different lines, not one edited line. */
const MIN_COMMON = 0.4;

/** Pair each run of removed lines with the added lines right after it, first with first. Returns pairs of indexes. */
export function pairLines(lines: string[]): [number, number][] {
  const pairs: [number, number][] = [];
  let removed: number[] = [];
  let added: number[] = [];
  const flush = () => {
    for (let i = 0; i < Math.min(removed.length, added.length); i++) pairs.push([removed[i] ?? 0, added[i] ?? 0]);
    removed = [];
    added = [];
  };
  for (const [i, line] of lines.entries()) {
    if (line[0] === "-") {
      if (added.length > 0) flush();
      removed.push(i);
    } else if (line[0] === "+") added.push(i);
    else if (line[0] !== "\\") flush();
  }
  flush();
  return pairs;
}

/** The parts that differ between two versions of a line, word by word; nothing if they have little in common. */
export function changedSpans(before: string, after: string): { before: Spans; after: Spans } {
  const none = { before: [], after: [] };
  const a = before.match(/\w+|\s+|[^\w\s]/gu) ?? [];
  const b = after.match(/\w+|\s+|[^\w\s]/gu) ?? [];
  if (before === after || a.length > MAX_WORDS || b.length > MAX_WORDS) return none;

  // lengths[i][j]: weight of the longest common subsequence of a[i..] and b[j..]. Spaces only break ties.
  const weight = (part: string) => (part.trim() ? part.length * SCALE : 1);
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  const at = (i: number, j: number) => lengths[i]?.[j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const part = a[i] ?? "";
      const best = part === b[j] ? at(i + 1, j + 1) + weight(part) : Math.max(at(i + 1, j), at(i, j + 1));
      (lengths[i] as Uint32Array)[j] = best;
    }
  }
  const longer = Math.max(before.replace(/\s/g, "").length, after.replace(/\s/g, "").length);
  if (at(0, 0) < longer * SCALE * MIN_COMMON) return none;

  const spans = { before: [] as Spans, after: [] as Spans };
  const add = (list: Spans, start: number, part: string) => {
    const last = list.at(-1);
    if (last?.[1] === start) last[1] += part.length;
    else list.push([start, start + part.length]);
  };
  for (let i = 0, j = 0, x = 0, y = 0; i < a.length || j < b.length; ) {
    const old = a[i] ?? "";
    const now = b[j] ?? "";
    if (i < a.length && j < b.length && old === now) {
      i++;
      j++;
      x += old.length;
      y += now.length;
    } else if (j >= b.length || (i < a.length && at(i + 1, j) >= at(i, j + 1))) {
      add(spans.before, x, old);
      i++;
      x += old.length;
    } else {
      add(spans.after, y, now);
      j++;
      y += now.length;
    }
  }
  return spans;
}
