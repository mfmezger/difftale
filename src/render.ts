import { createHash } from "node:crypto";
import { asset } from "./assets.js";
import { movedLines } from "./facts.js";
import { readObjects } from "./git.js";
import { Highlighter, language, type Token } from "./highlight.js";
import { type Html, html, prose, raw } from "./html.js";
import { changedSpans, pairLines, type Spans } from "./intraline.js";
import type { Bundle, Facts, Hunk, HunkRef, Story } from "./types.js";

type Side = "old" | "new";
type Sources = (hunk: Hunk, side: Side) => Promise<Token[][]>;

/** Read and highlight whole files, so strings and comments that start above a hunk are coloured right. */
function highlightedSources(bundle: Bundle, highlighter: Highlighter): Sources {
  const objectName = (hunk: Hunk, side: Side) =>
    side === "old" ? `${bundle.base.sha}:${hunk.oldFile ?? hunk.file}` : `${bundle.head.tree}:${hunk.file}`;
  const needed = bundle.hunks.filter((hunk) => hunk.lines.length > 0 && language(hunk.file));
  const names = new Set(needed.flatMap((hunk) => [objectName(hunk, "old"), objectName(hunk, "new")]));
  const objects = readObjects([...names], bundle.repo);
  const cache = new Map<string, Promise<Token[][]>>();
  return (hunk, side) => {
    const name = objectName(hunk, side);
    const lines =
      cache.get(name) ??
      // Without highlighting the page is still right.
      highlighter
        .lines(side === "old" ? (hunk.oldFile ?? hunk.file) : hunk.file, objects.get(name) ?? "")
        .catch(() => []);
    cache.set(name, lines);
    return lines;
  };
}

/** Tokens as markup, with the characters in `spans` marked as changed. */
function paint(tokens: Token[], spans: Spans): Html {
  let start = 0;
  return html`${tokens.map(({ text, className }) => {
    const offset = start;
    start += text.length;
    const inside = spans.filter(([from, to]) => from < start && to > offset);
    const cuts = inside.flatMap(([from, to]) => [Math.max(from - offset, 0), Math.min(to - offset, text.length)]);
    // Between the cuts, every second piece lies in a span.
    const pieces = [0, ...cuts].map((cut, i, all) => {
      const piece = text.slice(cut, all[i + 1]);
      return i % 2 ? html`<mark>${piece}</mark>` : piece;
    });
    return className ? html`<span class="${className}">${pieces}</span>` : pieces;
  })}`;
}

interface HunkFacts {
  /** Identifies the hunk by its content across runs, for the comments and ticks in the browser. */
  key: string;
  moved: Facts["moved"];
  movedLines: Set<number>;
}

async function renderHunk(hunk: Hunk, sources: Sources, facts: HunkFacts): Promise<Html> {
  const [oldLines, newLines] = await Promise.all([sources(hunk, "old"), sources(hunk, "new")]);
  // Show line endings only where they differ within the hunk; otherwise they are noise.
  const code = hunk.lines.filter((line) => !line.startsWith("\\"));
  const mixedEndings = new Set(code.map((line) => line.endsWith("\r"))).size > 1;

  const content = (line: string) => line.slice(1).replace(/\r$/, "");
  const spans = new Map<number, Spans>();
  for (const [removed, added] of pairLines(hunk.lines)) {
    const changed = changedSpans(content(hunk.lines[removed] ?? ""), content(hunk.lines[added] ?? ""));
    spans.set(removed, changed.before).set(added, changed.after);
  }

  let oldNumber = hunk.oldStart;
  let newNumber = hunk.newStart;
  const rows = hunk.lines.map((line, i) => {
    const sign = line[0];
    if (sign === "\\") return html`<tr class="meta"><th></th><th></th><td>${line}</td></tr>`;
    const highlighted = sign === "-" ? oldLines[oldNumber - 1] : newLines[newNumber - 1];
    const text = content(line);
    // Use the highlighted line only if it is the same text: the repository may have moved on since collect.
    const same = highlighted?.map((token) => token.text).join("") === text;
    const markup = paint(same && highlighted ? highlighted : [{ text }], spans.get(i) ?? []);
    const ending = mixedEndings && line.endsWith("\r") && html`<span class="eol">␍</span>`;
    const kind = sign === "+" ? "add" : sign === "-" ? "del" : "ctx";
    return html`<tr class="${kind}${facts.movedLines.has(i) && " mv"}"><th>${sign !== "+" && oldNumber++}</th><th>${sign !== "-" && newNumber++}</th><td data-sign="${sign ?? ""}">${markup}${ending}</td></tr>`;
  });
  const moves = facts.moved.map(({ from, to, lines }) => {
    const [label, other] = from === hunk.id ? ["moved to", to] : ["moved from", from];
    return html` <a href="#${other}" title="${lines} lines">${label} ${other}</a>`;
  });
  return html`<article class="hunk" id="${hunk.id}" data-key="${facts.key}" data-file="${hunk.file}">
<header><span class="path">${hunk.oldFile && html`${hunk.oldFile} → `}${hunk.file}</span>${moves} <a href="#${hunk.id}">${hunk.id}</a></header>
${hunk.info && html`<p class="info">${hunk.info.join(" · ")}</p>`}
${rows.length > 0 && html`<div class="scroll"><table>${rows}</table></div>`}
</article>`;
}

const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12);

/**
 * Keys that depend on the content of the hunks, not on their ids or line numbers. Only identical hunks of a file are
 * told apart by their position in the old version: a comment must rather expire than move to the twin.
 */
function hunkKeys(hunks: Hunk[]): Map<string, string> {
  const keys = hunks.map(({ file, oldFile, info, lines }) => hash(file, oldFile, info, lines));
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return new Map(
    hunks.map(({ id, oldStart }, i) => {
      const key = keys[i] ?? "";
      return [id, counts.get(key) === 1 ? key : `${key}-${oldStart}`];
    }),
  );
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Render a checked story as one self-contained HTML page. */
export async function render(bundle: Bundle, story: Story, unassigned: string[]): Promise<string> {
  const highlighter = new Highlighter();
  const sources = highlightedSources(bundle, highlighter);
  const keys = hunkKeys(bundle.hunks);
  const { moved, dangling } = bundle.facts;
  const marked = movedLines(bundle.hunks, moved);
  const hunks = new Map(
    await Promise.all(
      bundle.hunks.map(async (hunk) => {
        const facts = {
          key: keys.get(hunk.id) ?? "",
          moved: moved.filter(({ from, to }) => from === hunk.id || to === hunk.id),
          movedLines: marked.get(hunk.id) ?? new Set<number>(),
        };
        return [hunk.id, await renderHunk(hunk, sources, facts)] as const;
      }),
    ),
  );
  /** Changes when any of the hunks does, so that a "reviewed" tick expires. */
  const sectionKey = (ids: string[]) => hash(ids.map((id) => keys.get(id)).sort());

  const rows = (refs: HunkRef[]) =>
    refs.map(({ id, note }) => html`<div class="row"><p class="note">${note && prose(note)}</p>${hunks.get(id)}</div>`);
  const list = (ids: string[]) => ids.map((id) => hunks.get(id));

  const sections = story.chapters.map((chapter, i) => {
    const tests = chapter.tests ?? [];
    return {
      id: `c${i + 1}`,
      title: html`${i + 1}. ${prose(chapter.title)}`,
      ids: [...chapter.hunks, ...tests].map(({ id }) => id),
      body: html`<p class="why">${prose(chapter.why)}</p>
${chapter.how && chapter.how.length > 0 && html`<ul class="how">${chapter.how.map((point) => html`<li>${prose(point)}</li>`)}</ul>`}
${rows(chapter.hunks)}
${tests.length > 0 && html`<details><summary>Tests (${tests.length})</summary>${rows(tests)}</details>`}`,
    };
  });
  if (unassigned.length > 0) {
    sections.push({
      id: "unassigned",
      title: html`Unassigned`,
      ids: unassigned,
      body: html`<p class="why">The story does not mention these hunks. Read them yourself.</p>${list(unassigned)}`,
    });
  }
  if (story.mechanical.length > 0) {
    sections.push({
      id: "mechanical",
      title: html`Mechanical`,
      ids: story.mechanical,
      body: html`<details><summary>${plural(story.mechanical.length, "hunk")} marked as needing no explanation</summary>${list(story.mechanical)}</details>`,
    });
  }

  const { base, head, excluded, omitted } = bundle;
  const files = new Set(bundle.hunks.map((hunk) => hunk.file)).size;
  const page = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${story.title}</title>
<style>${raw(asset("page.css"))}${raw(highlighter.css())}</style>
</head>
<body data-key="${hash(bundle.repo, base.ref, head.ref)}" data-ref="${head.ref}" data-sha="${head.sha}"${head.worktree && html` data-worktree`}>
<nav aria-label="Chapters">${sections.map((s) => html`<a href="#${s.id}"><span>${s.title}</span><span class="count">${s.ids.length}</span></a>`)}<div id="tools"></div></nav>
<main>
<h1>${prose(story.title)}</h1>
<p class="meta">${base.ref}...${head.ref} at ${head.sha.slice(0, 10)}${head.worktree && " plus uncommitted changes"} · ${plural(files, "file")} · ${plural(bundle.hunks.length, "hunk")}</p>
${unassigned.length > 0 && html`<p class="warning"><a href="#unassigned">${plural(unassigned.length, "hunk")} not covered by the story</a></p>`}
${excluded.length > 0 && html`<details class="warning"><summary>${plural(excluded.length, "changed file")} excluded from this page</summary><ul>${excluded.map((file) => html`<li><code>${file}</code></li>`)}</ul></details>`}
${omitted.length > 0 && html`<details class="warning" open><summary>${plural(omitted.length, "uncommitted change")} not on this page</summary><ul>${omitted.map((change) => html`<li>${change}</li>`)}</ul></details>`}
<div id="outdated"></div>
<div class="intro">
<ul>${story.summary.map((point) => html`<li>${prose(point)}</li>`)}</ul>
${story.checks.length + dangling.length > 0 && html`<div class="checks"><h2>Check</h2><ul>${story.checks.map((c) => html`<li>${c.hunk && html`<a href="#${c.hunk}">${c.hunk}</a> `}${prose(c.text)}</li>`)}${dangling.map(({ name, file, references }) => html`<li>Removed from <code>${file}</code> but apparently still used: <code>${name}</code> in ${references.join(", ")}</li>`)}</ul></div>`}
</div>
${sections.map((s) => html`<section id="${s.id}" data-key="${sectionKey(s.ids)}"><h2>${s.title}</h2>${s.body}</section>`)}
</main>
<script>${raw(asset("page.js"))}</script>
</body>
</html>
`;
  return page.value;
}
