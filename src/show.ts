import { sizeOf } from "./overview.js";
import { nextCollect } from "./since.js";
import { type Bundle, CliError, type Hunk } from "./types.js";

const size = (hunks: Hunk[]) => {
  const { added, removed } = sizeOf(hunks);
  return `+${added} -${removed}`;
};
const name = ({ id, file, oldFile }: Hunk) => `${id} ${oldFile ? `${oldFile} -> ` : ""}${file}`;

/** What the bundle holds, without the code. */
function overview(bundle: Bundle): string {
  const { id, base, head, commits, excluded, omitted, facts, since, hunks } = bundle;
  const list = (title: string, lines: string[]) =>
    lines.length > 0 ? [`\n${title}`, ...lines.map((l) => `  ${l}`)] : [];
  const mark = (id: string) => (since?.hunks[id] ? `  changed since ${since.sha.slice(0, 10)}` : "");
  return [
    `Bundle ${id}`,
    `${base.ref}...${head.ref} at ${head.sha}${head.worktree ? ` plus uncommitted changes (tree ${head.tree})` : ""}`,
    `For the next review: ${nextCollect(bundle)}`,
    ...list(
      "Commits",
      commits.map(({ sha, message }) => `${sha.slice(0, 10)} ${message.replace(/\n(?=.)/g, "\n    ")}`),
    ),
    ...list("Excluded files", excluded),
    ...list("Uncommitted changes not included", omitted),
    ...list(
      "Moved code",
      facts.moved.map(({ from, to, lines }) => `${lines} lines from ${from} to ${to}`),
    ),
    ...list(
      "Removed names that still seem to be used",
      facts.dangling.map(({ name, file, references }) => `${name} from ${file}, used in ${references.join(", ")}`),
    ),
    ...list(
      `No longer changed since ${since?.sha.slice(0, 10)}`,
      (since?.dropped ?? []).map(
        ({ file, lines }) => `${file} (${lines.length} lines, show them by the name of the file)`,
      ),
    ),
    ...list(
      `Hunks (${hunks.length})`,
      hunks.map((hunk) => `${name(hunk)} ${size([hunk])}${mark(hunk.id)}`),
    ),
  ].join("\n");
}

function hunkText(hunk: Hunk, since: Bundle["since"]): string {
  const change = since?.hunks[hunk.id];
  const fresh = new Set(change?.fresh);
  return [
    `=== ${name(hunk)} ${size([hunk])}`,
    ...(hunk.info ?? []),
    ...(hunk.lines.length > 0 ? [`@@ -${hunk.oldStart} +${hunk.newStart} @@`] : []),
    ...hunk.lines.map((line, i) => (since ? `${fresh.has(i) ? "*" : " "} ${line}` : line)),
    ...(change && change.gone.length > 0
      ? [`--- no longer in the diff since ${since?.sha.slice(0, 10)}`, ...change.gone.map((line) => `  ${line}`)]
      : []),
  ].join("\n");
}

/** The bundle as text: an overview, or the hunks with these ids or files. */
export function show(bundle: Bundle, wanted: string[]): string {
  if (wanted.length === 0) return `${overview(bundle)}\n`;
  const picked = new Set<Hunk>();
  const dropped = bundle.since?.dropped.filter(({ file }) => wanted.includes(file)) ?? [];
  for (const item of wanted) {
    if (dropped.some(({ file }) => file === item)) continue;
    const found = bundle.hunks.filter(({ id, file, oldFile }) => [id, file, oldFile].includes(item));
    if (found.length === 0) throw new CliError(`No hunk or file "${item}" in the bundle.`, 2);
    for (const hunk of found) picked.add(hunk);
  }
  return `${[
    ...[...picked].map((hunk) => hunkText(hunk, bundle.since)),
    ...dropped.map(({ file, lines }) =>
      [`=== ${file}, no longer in the diff since ${bundle.since?.sha.slice(0, 10)}`, ...lines].join("\n"),
    ),
  ].join("\n\n")}\n`;
}
