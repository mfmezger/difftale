import { asset } from "./assets.js";
import { readObjects } from "./git.js";
import { Highlighter, language } from "./highlight.js";
import { type Html, html, prose, raw } from "./html.js";
import type { Bundle, Hunk, HunkRef, Story } from "./types.js";

type Lines = { text: string; markup: Html }[];
type Side = "old" | "new";
type Sources = (hunk: Hunk, side: Side) => Promise<Lines>;

/** Read and highlight whole files, so strings and comments that start above a hunk are coloured right. */
function highlightedSources(bundle: Bundle, highlighter: Highlighter): Sources {
  const objectName = (hunk: Hunk, side: Side) =>
    side === "old" ? `${bundle.base.sha}:${hunk.oldFile ?? hunk.file}` : `${bundle.head.tree}:${hunk.file}`;
  const needed = bundle.hunks.filter((hunk) => hunk.lines.length > 0 && language(hunk.file));
  const names = new Set(needed.flatMap((hunk) => [objectName(hunk, "old"), objectName(hunk, "new")]));
  const objects = readObjects([...names], bundle.repo);
  const cache = new Map<string, Promise<Lines>>();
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

async function renderHunk(hunk: Hunk, sources: Sources): Promise<Html> {
  const [oldLines, newLines] = await Promise.all([sources(hunk, "old"), sources(hunk, "new")]);
  // Show line endings only where they differ within the hunk; otherwise they are noise.
  const code = hunk.lines.filter((line) => !line.startsWith("\\"));
  const mixedEndings = new Set(code.map((line) => line.endsWith("\r"))).size > 1;

  let oldNumber = hunk.oldStart;
  let newNumber = hunk.newStart;
  const rows = hunk.lines.map((line) => {
    const sign = line[0];
    if (sign === "\\") return html`<tr class="meta"><td></td><td></td><td>${line}</td></tr>`;
    const highlighted = sign === "-" ? oldLines[oldNumber - 1] : newLines[newNumber - 1];
    const text = line.slice(1).replace(/\r$/, "");
    // Use the highlighted line only if it is the same text: the repository may have moved on since collect.
    const markup = highlighted?.text === text ? highlighted.markup : text;
    const ending = mixedEndings && line.endsWith("\r") && html`<span class="eol">␍</span>`;
    const kind = sign === "+" ? "add" : sign === "-" ? "del" : "ctx";
    return html`<tr class="${kind}"><td>${sign !== "+" && oldNumber++}</td><td>${sign !== "-" && newNumber++}</td><td data-sign="${sign ?? ""}">${markup}${ending}</td></tr>`;
  });
  return html`<article class="hunk" id="${hunk.id}">
<header><span class="path">${hunk.oldFile && html`${hunk.oldFile} → `}${hunk.file}</span> <a href="#${hunk.id}">${hunk.id}</a></header>
${hunk.info && html`<p class="info">${hunk.info.join(" · ")}</p>`}
${rows.length > 0 && html`<div class="scroll"><table>${rows}</table></div>`}
</article>`;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Render a checked story as one self-contained HTML page. */
export async function render(bundle: Bundle, story: Story, unassigned: string[]): Promise<string> {
  const highlighter = new Highlighter();
  const sources = highlightedSources(bundle, highlighter);
  const hunks = new Map(
    await Promise.all(bundle.hunks.map(async (h) => [h.id, await renderHunk(h, sources)] as const)),
  );

  const rows = (refs: HunkRef[]) =>
    refs.map(({ id, note }) => html`<div class="row"><p class="note">${note && prose(note)}</p>${hunks.get(id)}</div>`);
  const list = (ids: string[]) => ids.map((id) => hunks.get(id));

  const sections = story.chapters.map((chapter, i) => {
    const tests = chapter.tests ?? [];
    return {
      id: `c${i + 1}`,
      title: html`${i + 1}. ${prose(chapter.title)}`,
      count: chapter.hunks.length + tests.length,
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
      count: unassigned.length,
      body: html`<p class="why">The story does not mention these hunks. Read them yourself.</p>${list(unassigned)}`,
    });
  }
  if (story.mechanical.length > 0) {
    sections.push({
      id: "mechanical",
      title: html`Mechanical`,
      count: story.mechanical.length,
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
<body>
<nav aria-label="Chapters">${sections.map((s) => html`<a href="#${s.id}"><span>${s.title}</span><span class="count">${s.count}</span></a>`)}</nav>
<main>
<h1>${prose(story.title)}</h1>
<p class="meta">${base.ref}...${head.ref} at ${head.sha.slice(0, 10)}${head.worktree && " plus uncommitted changes"} · ${plural(files, "file")} · ${plural(bundle.hunks.length, "hunk")}</p>
${unassigned.length > 0 && html`<p class="warning"><a href="#unassigned">${plural(unassigned.length, "hunk")} not covered by the story</a></p>`}
${excluded.length > 0 && html`<details class="warning"><summary>${plural(excluded.length, "changed file")} excluded from this page</summary><ul>${excluded.map((file) => html`<li><code>${file}</code></li>`)}</ul></details>`}
${omitted.length > 0 && html`<details class="warning" open><summary>${plural(omitted.length, "uncommitted change")} not on this page</summary><ul>${omitted.map((change) => html`<li>${change}</li>`)}</ul></details>`}
<div class="intro">
<ul>${story.summary.map((point) => html`<li>${prose(point)}</li>`)}</ul>
${story.checks.length > 0 && html`<div class="checks"><h2>Check</h2><ul>${story.checks.map((c) => html`<li>${c.hunk && html`<a href="#${c.hunk}">${c.hunk}</a> `}${prose(c.text)}</li>`)}</ul></div>`}
</div>
${sections.map((s) => html`<section id="${s.id}"><h2>${s.title}</h2>${s.body}</section>`)}
</main>
<script>${raw(asset("page.js"))}</script>
</body>
</html>
`;
  return page.value;
}
