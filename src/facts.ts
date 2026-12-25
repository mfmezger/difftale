import type { Facts, Hunk } from "./types.js";

/** A block counts as moved when it shares this many lines, and at least half of its removed or its added side. */
const MIN_MOVED_LINES = 4;
/** Lines that many hunks add, such as "return None", say nothing about a move. */
const MAX_HUNKS_PER_LINE = 10;

const significant = (line: string) => /\w.*\w/.test(line);

/** The hunk's lines with this sign, without indentation, that it does not also have with the other sign. */
function oneSided(hunk: Hunk, sign: "+" | "-"): Set<string> {
  const side = (s: string) => hunk.lines.filter((line) => line[0] === s).map((line) => line.slice(1).trim());
  const other = new Set(side(sign === "+" ? "-" : "+"));
  return new Set(side(sign).filter((line) => significant(line) && !other.has(line)));
}

/** Find code that one hunk removes and another adds, whatever its indentation. */
export function findMoves(hunks: Hunk[]): Facts["moved"] {
  const added = new Map(hunks.map((hunk) => [hunk.id, oneSided(hunk, "+")]));
  const addedIn = new Map<string, string[]>();
  for (const [id, lines] of added) for (const line of lines) addedIn.set(line, [...(addedIn.get(line) ?? []), id]);

  return hunks.flatMap((hunk) => {
    const removed = oneSided(hunk, "-");
    const shared = new Map<string, number>();
    for (const line of removed) {
      const targets = addedIn.get(line) ?? [];
      if (targets.length > MAX_HUNKS_PER_LINE) continue;
      for (const id of targets) shared.set(id, (shared.get(id) ?? 0) + 1);
    }
    return [...shared]
      .filter(([id, lines]) => {
        const smaller = Math.min(removed.size, added.get(id)?.size ?? 0);
        return lines >= MIN_MOVED_LINES && lines * 2 >= smaller;
      })
      .map(([to, lines]) => ({ from: hunk.id, to, lines }));
  });
}

/** For every hunk that takes part in a move, the indexes of its moved lines. */
export function movedLines(hunks: Hunk[], moved: Facts["moved"]): Map<string, Set<number>> {
  const byId = new Map(hunks.map((hunk) => [hunk.id, hunk]));
  const result = new Map<string, Set<number>>();
  const mark = (hunk: Hunk, sign: string, lines: Set<string>) => {
    const indexes = result.get(hunk.id) ?? new Set();
    result.set(hunk.id, indexes);
    for (const [i, line] of hunk.lines.entries()) {
      if (line[0] === sign && lines.has(line.slice(1).trim())) indexes.add(i);
    }
  };
  for (const { from, to } of moved) {
    const source = byId.get(from);
    const target = byId.get(to);
    if (!source || !target) continue;
    const added = oneSided(target, "+");
    const shared = new Set([...oneSided(source, "-")].filter((line) => added.has(line)));
    mark(source, "-", shared);
    mark(target, "+", shared);
  }
  return result;
}
