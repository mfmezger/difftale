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
export function changeMap(rows: MapRow[], questioned: Set<string>): Html {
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
          const kind = `${isTest.has(hunk) ? " test" : ""}${questioned.has(hunk.id) ? " asked" : ""}`;
          return tile([hunk], hunk.id, `${hunk.id} ${hunk.file}`, kind);
        })}${rest.length > 0 && tile(rest, id, `${rest.length} more hunks`, "")}</div><span class="size">${sizeText(sizeOf(all))}</span></div>`;
    },
  )}<p class="legend"><span class="key add">added</span><span class="key del">removed</span>${rows.some(({ tests }) => tests.length > 0) && html`<span class="key test">tests</span>`}${questioned.size > 0 && html`<span class="key asked">has a check</span>`}</p></div>`;
}

const SIGNS: Record<NonNullable<Step["kind"]>, string> = { new: "New", gone: "Gone", problem: "Problem" };

/** The steps before and after the change, as two lanes. */
export function flowChart({ before = [], after }: Flow): Html {
  const lane = (title: string, steps: Step[]) =>
    steps.length > 0 &&
    html`<div class="lane"><h3>${title}</h3><ol>${steps.map(({ text, kind, hunk }) => {
      const label = html`${kind && html`<small>${SIGNS[kind]}</small>`}${prose(text)}`;
      return html`<li class="${kind}">${hunk ? html`<a href="#${hunk}">${label}</a>` : html`<span>${label}</span>`}</li>`;
    })}</ol></div>`;
  return html`<div class="flow">${lane("Before", before)}${lane("After", after)}</div>`;
}
