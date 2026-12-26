import { type Html, html, raw } from "./html.js";
import type { Hunk } from "./types.js";

const MAX_COLUMNS = 44;
/** Room for at least this many columns, so that a small change does not become a giant picture. */
const MIN_COLUMNS = 20;
/** Lines per column; a longer hunk continues in the next one. */
const FLOORS = 36;
const WIDTH = 46;
const GAP = 5;
const PITCH = 10;
/** Characters that fill a column. Longer lines are cut. */
const CHARACTERS = 80;

const KINDS: Record<string, string> = { "+": "add", "-": "del", " ": "ctx" };

/** The diff as a skyline: every hunk is a building, every one of its lines a stroke with its real indent and length. */
export function skyline(hunks: Hunk[]): Html | undefined {
  const drawn = hunks.filter(({ lines }) => lines.length > 0);
  // A large diff is thinned out evenly, so that its last files are in the picture too.
  const columnsAt = (step: number) =>
    drawn.reduce((sum, { lines }) => sum + Math.ceil(Math.ceil(lines.length / step) / FLOORS), 0);
  const shown = drawn.length > MAX_COLUMNS ? thin(drawn, drawn.length / MAX_COLUMNS) : drawn;
  let step = 1;
  while (shown.length < MAX_COLUMNS && columnsAt(step) > MAX_COLUMNS) step++;
  if (shown.length === 0) return undefined;

  const columns: { id: string; file: string; lines: string[] }[] = [];
  for (const { id, file, lines } of shown) {
    const some = step === 1 ? lines : thin(lines, step);
    const limit = drawn.length > MAX_COLUMNS ? FLOORS : some.length;
    for (let i = 0; i < limit; i += FLOORS) columns.push({ id, file, lines: some.slice(i, i + FLOORS) });
  }

  const height = Math.max(...columns.map(({ lines }) => lines.length)) * PITCH;
  const width = Math.max(MIN_COLUMNS, columns.length) * (WIDTH + GAP);
  const buildings = columns.map(({ id, file, lines }, i) => {
    const paths: Record<string, string> = { ctx: "", del: "", add: "" };
    for (const [j, line] of lines.entries()) {
      const kind = KINDS[line[0] ?? ""];
      const text = line.slice(1).replaceAll("\t", "    ").trimEnd();
      if (!kind || text === "") continue;
      const start = Math.min(text.length - text.trimStart().length, CHARACTERS * 0.8);
      const length = Math.max(3, Math.min(text.length, CHARACTERS) - start);
      const x = i * (WIDTH + GAP) + (start / CHARACTERS) * WIDTH;
      const y = height - (lines.length - j) * PITCH + PITCH / 2;
      paths[kind] += `M${x.toFixed(1)} ${y}h${((length / CHARACTERS) * WIDTH).toFixed(1)}`;
    }
    // Only numbers reach the attributes that are inserted as they are.
    const strokes = Object.entries(paths).map(([kind, d]) => d && html`<path class="${kind}" d="${raw(d)}"/>`);
    return html`<a href="#${id}" tabindex="-1" style="${raw(`--i:${i}`)}"><title>${file}</title>${strokes}</a>`;
  });
  return html`<svg class="skyline" viewBox="${raw(`0 0 ${width} ${height}`)}" preserveAspectRatio="xMinYMax meet" aria-hidden="true">${buildings}</svg>`;
}

/** Every `step`-th item. */
function thin<T>(items: T[], step: number): T[] {
  return Array.from({ length: Math.ceil(items.length / step) }, (_, i) => items[Math.floor(i * step)] as T);
}
