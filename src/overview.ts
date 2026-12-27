import { type Html, html, prose, raw } from "./html.js";
import type { Flow, Hunk, Step } from "./types.js";

/** More tiles than this in one row say nothing. The rest is summed up in one. */
const MAX_TILES = 100;
/** Up to here the tiles of a row fit next to each other. */
const MAX_IN_LINE = 40;

export interface Size {
  added: number;
  removed: number;
}

export function sizeOf(hunks: Hunk[]): Size {
  const count = (sign: string) =>
    hunks.reduce((sum, { lines }) => sum + lines.filter((line) => line[0] === sign).length, 0);
  return { added: count("+"), removed: count("-") };
}

export const sizeText = ({ added, removed }: Size): Html =>
  html`<span class="plus">+${added}</span> <span class="minus">−${removed}</span>`;

export interface MapRow {
  id: string;
  title: Html;
  hunks: Hunk[];
  tests: Hunk[];
}

/** A picture of the change: one row per section, one tile per hunk, as wide as the hunk is long. */
export function changeMap(rows: MapRow[], questioned: Set<string>, changed: Set<string>): Html {
  const total = (hunks: Hunk[]) => {
    const { added, removed } = sizeOf(hunks);
    return added + removed;
  };
  const longest = Math.max(1, ...rows.map(({ hunks, tests }) => total([...hunks, ...tests])));
  const tile = (hunks: Hunk[], target: string, label: string, kind: string) => {
    const size = sizeOf(hunks);
    const lines = size.added + size.removed;
    // Only numbers reach the style attribute.
    const style = `--w:${((lines / longest) * 100).toFixed(2)}%;--del:${((size.removed / Math.max(1, lines)) * 100).toFixed(1)}%`;
    return html`<a class="tile${kind}" href="#${target}" style="${raw(style)}" title="${label}: +${size.added} −${size.removed}" aria-label="${label}, ${size.added} added, ${size.removed} removed"></a>`;
  };
  return html`<div class="map" role="group" aria-label="Size of the change by chapter">${rows.map(
    ({ id, title, hunks, tests }) => {
      const all = [...hunks, ...tests];
      const isTest = new Set(tests);
      const rest = all.slice(MAX_TILES);
      return html`<div class="map-row"><a class="map-title" href="#${id}">${title}</a><div class="tiles${all.length > MAX_IN_LINE && " many"}">${all
        .slice(0, MAX_TILES)
        .map((hunk) => {
          const kind = `${isTest.has(hunk) ? " test" : ""}${questioned.has(hunk.id) ? " asked" : ""}${changed.has(hunk.id) ? " changed" : ""}`;
          return tile([hunk], hunk.id, `${hunk.id} ${hunk.file}`, kind);
        })}${rest.length > 0 && tile(rest, id, `${rest.length} more hunks`, "")}</div><span class="size">${sizeText(sizeOf(all))}</span></div>`;
    },
  )}<p class="legend"><span class="key add">added</span><span class="key del">removed</span>${rows.some(({ tests }) => tests.length > 0) && html`<span class="key test">tests</span>`}${questioned.size > 0 && html`<span class="key asked">has a check</span>`}</p></div>`;
}

const SIGNS: Record<NonNullable<Step["kind"]>, string> = { new: "New", gone: "Gone", problem: "Problem" };

type Column = [before: Step | undefined, after: Step | undefined];

/** Put equal steps in the same column. What differs between two of them is paired in order. */
export function alignSteps(before: Step[], after: Step[]): Column[] {
  const same = (i: number, j: number) => before[i]?.text === after[j]?.text;
  // Length of the longest common subsequence from (i, j) on.
  const common = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));
  const at = (i: number, j: number) => common[i]?.[j] ?? 0;
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      const row = common[i];
      if (row) row[j] = same(i, j) ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const columns: Column[] = [];
  let [gone, added]: [Step[], Step[]] = [[], []];
  const flush = () => {
    // A new step has no counterpart unless something was removed or went wrong at this point.
    for (let k = 0; k < Math.max(gone.length, added.length); k++) columns.push([gone[k], added[k]]);
    [gone, added] = [[], []];
  };
  let [i, j] = [0, 0];
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && same(i, j)) {
      flush();
      columns.push([before[i++], after[j++]]);
    } else if (j >= after.length || (i < before.length && at(i + 1, j) >= at(i, j + 1))) gone.push(before[i++] as Step);
    else added.push(after[j++] as Step);
  }
  flush();
  return columns;
}

/** The steps before and after the change, as two lanes with equal steps below each other. */
export function flowChart({ before = [], after }: Flow): Html {
  const columns = before.length > 0 ? alignSteps(before, after) : after.map((step): Column => [undefined, step]);
  const lane = (title: string, side: 0 | 1) => {
    const steps = columns.map((column, i) => {
      const step = column[side];
      if (!step) return undefined;
      const { text, kind, hunk } = step;
      const isSame = !kind && column[0]?.text === column[1]?.text;
      const label = html`${kind && html`<small>${SIGNS[kind]}</small>`}${prose(text)}`;
      return html`<li class="${kind ?? (isSame && "same")}" style="${raw(`--c:${i + 1}`)}">${hunk ? html`<a href="#${hunk}">${label}</a>` : html`<span>${label}</span>`}</li>`;
    });
    return html`<div class="lane"><h3>${title}</h3><ol style="${raw(`--n:${columns.length}`)}">${steps}</ol></div>`;
  };
  return html`<div class="flow">${before.length > 0 && lane("Before", 0)}${lane("After", 1)}</div>`;
}
