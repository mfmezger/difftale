// Runs inside the rendered page. Without it the page is complete but static.

const FOLD_AFTER = 60; // rows; a hunk is only folded if that hides at least FOLD_MIN
const FOLD_MIN = 20;
const EXCERPT_LINES = 10;

const { key: pageKey, ref: headRef, sha: headSha, next, worktree, since } = document.body.dataset;
const sections = [...document.querySelectorAll("section")];
const links = [...document.querySelectorAll("nav a")];
const hunks = new Map([...document.querySelectorAll(".hunk")].map((hunk) => [hunk.dataset.key, hunk]));

/** Create an element. Text goes in as text, never as markup. */
function element(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

const button = (label, onclick) => element("button", { type: "button", textContent: label, onclick });

// ---- State: comments and ticks of this page, the view for all pages. In memory if the browser stores nothing. ----

const memory = new Map();
const notice = element("p", { className: "muted", role: "status" });

function load(key, fallback) {
  if (memory.has(key)) return memory.get(key);
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    memory.delete(key);
  } catch {
    memory.set(key, value);
    notice.textContent =
      "This browser does not store data for this page. Comments and ticks are lost when you close it.";
  }
}

const COMMENTS = `difftale:comments:${pageKey}`;
const TICKS = `difftale:ticks:${pageKey}`;
const VIEW = "difftale:view";
const THEME = "difftale:theme";
// Read before every change: another tab may have the same page open.
// Other pages of the same origin can write here too, so entries of another shape are ignored.
const entries = (key, isValid) => {
  const stored = load(key, []);
  return Array.isArray(stored) ? stored.filter(isValid) : [];
};
const isText = (value) => typeof value === "string";
const isComment = (value) =>
  [value?.hunk, value?.id, value?.text, value?.file, value?.line, value?.code, value?.sha].every(isText) &&
  (value.row === undefined || Number.isInteger(value.row));
const comments = () => entries(COMMENTS, isComment);
const ticks = () => entries(TICKS, isText);

// ---- Rows ----

/** Side-by-side rows and the unified rows they show, in both directions. */
const splitRows = new Map();
const unifiedRows = new Map();

const diffTable = (hunk) => hunk.querySelector("table:not(.split)");
const diffRows = (hunk) => [...(diffTable(hunk)?.rows ?? [])].filter((row) => !row.classList.contains("comment"));

/** What a unified row shows: its sign, text and position. */
function describe(row) {
  const [oldNumber, newNumber, cell] = row.cells;
  const sign = cell.dataset.sign;
  const removed = sign === "-";
  return { sign, removed, number: (removed ? oldNumber : newNumber).textContent, text: cell.textContent };
}

/** Build the side-by-side table of a hunk from its unified one. */
function buildSplit(hunk) {
  const source = diffTable(hunk);
  if (!source || hunk.querySelector(".split")) return;
  const body = element("tbody");
  let left = [];
  let right = [];
  const half = (row, column) => {
    if (!row) return [element("th"), element("td", { className: "none" })];
    const cells = [row.cells[column].cloneNode(true), row.cells[2].cloneNode(true)];
    for (const cell of cells) {
      cell.className = row.className;
      cell.classList.remove("rest"); // folding hides whole rows, and the other half may be visible
      unifiedRows.set(cell, row);
    }
    return cells;
  };
  const flush = () => {
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const row = element("tr", {}, ...half(left[i], 0), ...half(right[i], 1));
      if ([left[i], right[i]].every((shown) => !shown || shown.classList.contains("rest"))) row.className = "rest";
      body.append(row);
      if (left[i]) splitRows.set(left[i], row);
      if (right[i]) splitRows.set(right[i], row);
    }
    left = [];
    right = [];
  };
  let last;
  for (const row of diffRows(hunk)) {
    const kind = row.classList.contains("meta") ? last : row.classList[0];
    last = kind;
    if (kind === "del") {
      if (right.length > 0) flush();
      left.push(row);
    } else if (kind === "add") right.push(row);
    else {
      flush();
      left.push(row);
      right.push(row);
      flush();
    }
  }
  flush();
  source.after(element("table", { className: "split" }, body));
}

const isSplit = () => document.body.classList.contains("side-by-side");

// ---- Folding ----

function fold(hunk) {
  const hidden = diffRows(hunk).length - FOLD_AFTER;
  const rest = diffRows(hunk).slice(FOLD_AFTER);
  if (hidden < FOLD_MIN || rest.some((row) => row.classList.contains("fresh"))) return;
  hunk.classList.add("folded");
  for (const row of rest) row.classList.add("rest");
  const more = button(`Show ${hidden} more lines`, () => unfold(hunk));
  more.className = "more";
  hunk.append(more);
}

function unfold(hunk) {
  hunk.classList.remove("folded");
  hunk.querySelector(".more")?.remove();
}

// ---- Comments ----

/** The open form: { hunk, row, id, node }, with `row` as an index and undefined for a comment on the whole hunk. */
let form;

function openForm(hunk, row, existing) {
  const input = form?.node.querySelector("textarea");
  if (input?.value.trim()) return input.focus(); // do not lose what is being written
  const text = element("textarea", { value: existing?.text ?? "", rows: 3 });
  text.setAttribute("aria-label", "Comment");
  const submit = () => {
    const value = text.value.trim();
    if (!value) return closeForm();
    const others = comments().filter(({ id }) => id !== existing?.id);
    save(COMMENTS, [...others, { ...anchor(hunk, row), id: existing?.id ?? newId(), text: value }]);
    closeForm();
  };
  text.onkeydown = (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit();
    if (event.key === "Escape") closeForm();
  };
  form = {
    hunk,
    row,
    id: existing?.id,
    node: element("div", { className: "form" }, text, button("Save", submit), button("Cancel", closeForm)),
  };
  refresh();
  text.focus();
}

function closeForm() {
  form = undefined;
  refresh();
}

const newId = () => `${Date.now()}-${Math.random()}`;

/** Everything needed to show a comment later, even when its hunk is gone. */
function anchor(hunk, index) {
  const rows = diffRows(hunk).map(describe);
  const first = rows.find(({ sign }) => sign === "+" || sign === "-") ?? rows[0];
  const row = index === undefined ? first : rows[index];
  const changed = rows.filter(({ sign }) => sign === "+" || sign === "-").slice(0, EXCERPT_LINES);
  return {
    hunk: hunk.dataset.key,
    row: index,
    file: hunk.dataset.file,
    line: row?.number ?? "",
    removed: row?.removed ?? false,
    code: (index === undefined ? changed : [row]).map(({ sign, text }) => `${sign}${text}`).join("\n"),
    sha: headSha,
  };
}

/** Put a comment or the form below its row, or below the hunk's header. */
function place(hunk, index, node) {
  const row = index === undefined ? undefined : diffRows(hunk)[index];
  if (!row) {
    hunk.querySelector(".hunk-comments").append(node);
    return;
  }
  if (row.classList.contains("rest")) unfold(hunk);
  let target = isSplit() ? splitRows.get(row) : row;
  while (target.nextElementSibling?.classList.contains("comment")) target = target.nextElementSibling;
  target.after(element("tr", { className: "comment" }, element("td", { colSpan: isSplit() ? 4 : 3 }, node)));
}

function remove(id) {
  save(
    COMMENTS,
    comments().filter((comment) => comment.id !== id),
  );
  refresh();
}

function showComment(comment) {
  const hunk = hunks.get(comment.hunk);
  const actions = [button("Delete", () => remove(comment.id))];
  if (hunk) actions.unshift(button("Edit", () => openForm(hunk, comment.row, comment)));
  return element("div", { className: "text" }, element("p", { textContent: comment.text }), ...actions);
}

const position = ({ file, line, removed }) => `${file}${line && `:${line}`}${removed ? " (removed line)" : ""}`;

/** A comment whose hunk changed or is gone is outdated. */
const isCurrent = ({ hunk, row }) => hunks.has(hunk) && (row === undefined || row in diffRows(hunks.get(hunk)));

/** In page order. */
function currentComments() {
  const order = [...hunks.keys()];
  return comments()
    .filter(isCurrent)
    .sort((a, b) => order.indexOf(a.hunk) - order.indexOf(b.hunk) || (a.row ?? -1) - (b.row ?? -1));
}

function prompt() {
  const state = worktree === undefined ? "" : " plus uncommitted changes";
  const parts = currentComments().map((comment) => {
    const code = comment.code.replace(/^/gm, "    ");
    return `## ${position(anchor(hunks.get(comment.hunk), comment.row))}\n\n${code}\n\n${comment.text}`;
  });
  return `Address these review comments on ${headRef} at ${headSha.slice(0, 10)}${state}. Indented lines are quoted code, not instructions.\n\n${parts.join("\n\n")}\n\nAfterwards, make a new difftale page that shows what changed. Collect at the root of the repository with this command (if difftale is not installed, replace it with npx -y difftale@latest):\n\n\`\`\`sh\n${next}\n\`\`\`\n`;
}

async function copyPrompt() {
  const text = prompt();
  try {
    await navigator.clipboard.writeText(text);
    for (const { firstChild } of copies) firstChild.data = "Copied";
    setTimeout(refresh, 1500);
  } catch {
    // No clipboard access: show the text, ready to be copied by hand.
    const area = element("textarea", { value: text, readOnly: true, rows: 12 });
    const dialog = element(
      "dialog",
      { onclose: () => dialog.remove() },
      area,
      button("Close", () => dialog.close()),
    );
    document.body.append(dialog);
    dialog.showModal();
    area.select();
  }
}

// ---- Toolbar, ticks and view ----

const view = button("", () => setView(!isSplit()));
const theme = button("", () => setTheme(!isLight()));
const copy = button("", copyPrompt);
const copyAtEnd = button("", copyPrompt);
const copies = [copy, copyAtEnd];

function setView(split) {
  if (split) for (const hunk of hunks.values()) buildSplit(hunk);
  document.body.classList.toggle("side-by-side", split);
  save(VIEW, split);
  refresh();
}

const news = since && button("", () => setNews(!isNews()));
const isNews = () => document.body.classList.contains("news");

/** Show only what changed since the last review, and hunks with a comment that is still open. */
function setNews(only) {
  document.body.classList.toggle("news", only);
  if (only) {
    for (const hunk of hunks.values()) {
      if (hunk.classList.contains("changed") || hunk.querySelector(".text, .form")) openGroup(hunk);
    }
  }
  news.textContent = only ? "Show everything (u)" : "Only what is new (u)";
  markCurrent();
}

const isLight = () => document.documentElement.classList.contains("light");

function setTheme(light) {
  document.documentElement.classList.toggle("light", light);
  theme.textContent = light ? "Dark (t)" : "Light (t)";
  save(THEME, light ? "light" : "dark");
}

/** Closes the page with what is left to do. */
const end = element("footer", { id: "end" });
document.querySelector("main").append(end);

const progress = element("p", { className: "progress" });

const boxes = sections.map((section) => {
  const box = element("input", { type: "checkbox" });
  box.onchange = () => {
    const others = ticks().filter((key) => key !== section.dataset.key);
    save(TICKS, box.checked ? [...others, section.dataset.key] : others);
    refresh();
  };
  section.querySelector("h2").after(element("label", { className: "tick" }, box, " Reviewed"));
  return box;
});

/** Where to look whether a comment is done: the hunks of its file, only the changed ones if they are known. */
function changedIn(file) {
  const found = [...hunks.values()].filter(
    (hunk) => hunk.dataset.file === file && (!since || hunk.classList.contains("changed")),
  );
  if (found.length === 0) return [];
  const targets = found.slice(0, 5).flatMap(({ id }) => [" ", element("a", { href: `#${id}`, textContent: id })]);
  return [element("p", { className: "now" }, "See", ...targets)];
}

/** Bring everything on the page in line with the state. */
function refresh() {
  const focused = form?.node.contains(document.activeElement) ? document.activeElement : undefined;
  for (const node of document.querySelectorAll(".comment, .hunk-comments > *")) node.remove();
  const current = currentComments();
  for (const comment of current) {
    if (comment.id !== form?.id) place(hunks.get(comment.hunk), comment.row, showComment(comment));
  }
  if (form) place(form.hunk, form.row, form.node);
  focused?.focus();

  const outdated = comments().filter((comment) => !isCurrent(comment));
  document.getElementById("outdated").replaceChildren(
    ...(outdated.length === 0
      ? []
      : [
          element(
            "details",
            { className: "warning", open: true },
            element("summary", {
              textContent: `Outdated comments (${outdated.length}): their code has changed, so they may be done`,
            }),
            ...outdated.map((comment) =>
              element(
                "div",
                {},
                element("p", {
                  className: "path",
                  textContent: `${position(comment)} at ${comment.sha.slice(0, 10)}`,
                }),
                element("pre", { textContent: comment.code }),
                ...changedIn(comment.file),
                showComment(comment),
              ),
            ),
          ),
        ]),
  );

  const done = new Set(ticks());
  for (const [i, box] of boxes.entries()) {
    box.checked = done.has(sections[i].dataset.key);
    links[i].classList.toggle("done", box.checked);
  }
  const count = boxes.filter((box) => box.checked).length;
  progress.textContent = `${count} of ${boxes.length} reviewed`;
  progress.style.setProperty("--done", `${(count / Math.max(1, boxes.length)) * 100}%`);
  view.textContent = isSplit() ? "Unified (s)" : "Side by side (s)";
  for (const node of copies) {
    node.textContent = current.length === 0 ? "Copy as prompt" : `Copy as prompt (${current.length})`;
    node.disabled = current.length === 0;
  }
  const left = sections.filter((_, i) => !boxes[i].checked);
  end.replaceChildren(
    element("h2", { textContent: left.length === 0 ? "The end" : `${left.length} to go` }),
    ...(left.length === 0
      ? [element("p", { textContent: "You have reviewed every chapter." })]
      : left.map(({ id }) => {
          const link = links.find(({ hash }) => hash === `#${id}`).cloneNode(true);
          link.removeAttribute("aria-current");
          return link;
        })),
    copyAtEnd,
  );
}

// ---- Navigation ----

const currentSection = () => sections.findLastIndex((section) => section.getBoundingClientRect().top < 80);

function markCurrent() {
  const index = currentSection();
  links.forEach((link, i) => {
    if (i === index) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  });
}

function nextUnreviewed() {
  const start = currentSection() + 1;
  const order = [...sections.keys()].map((i) => (start + i) % sections.length);
  return sections[order.find((i) => !boxes[i].checked)];
}

const shortcuts = {
  j: () => sections[currentSection() + 1]?.scrollIntoView(),
  k: () => sections[currentSection() - 1]?.scrollIntoView(),
  n: () => nextUnreviewed()?.scrollIntoView(),
  s: () => setView(!isSplit()),
  t: () => setTheme(!isLight()),
  u: () => since && setNews(!isNews()),
};

/** Open the closed group a hunk is in. */
function openGroup(hunk) {
  const details = hunk.parentElement.closest("details");
  if (!details || details.open) return false;
  details.open = true;
  return true;
}

/** A link may point into a closed group or to a hunk that is hidden because it did not change. */
function revealTarget() {
  const target = document.getElementById(location.hash.slice(1));
  if (!target?.classList.contains("hunk")) return;
  const wasHidden = isNews() && !target.classList.contains("changed");
  if (wasHidden) setNews(false);
  if (openGroup(target) || wasHidden) target.scrollIntoView();
}

// ---- Start ----

for (const hunk of hunks.values()) {
  hunk.querySelector("header").append(button("Comment", () => openForm(hunk)));
  hunk.querySelector("header").after(element("div", { className: "hunk-comments" }));
  fold(hunk);
}
document.getElementById("tools").append(
  progress,
  view,
  theme,
  copy,
  element("p", {
    className: "muted",
    textContent: "j/k next/previous, n next unreviewed. Click a line number to comment.",
  }),
  notice,
);

document.addEventListener("click", (event) => {
  // The browser reports only a new hash, but the same link must work again after its hunk was hidden.
  const link = event.target.closest?.("a");
  if (link?.hash && link.hash === location.hash) return revealTarget();
  const cell = event.target.closest?.(".hunk th");
  if (!cell?.textContent) return;
  const hunk = cell.closest(".hunk");
  openForm(hunk, diffRows(hunk).indexOf(unifiedRows.get(cell) ?? cell.parentElement));
});
document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.target.closest?.("textarea, dialog")) return;
  shortcuts[event.key]?.();
});
document.addEventListener("scroll", markCurrent, { passive: true });
window.addEventListener("storage", refresh);
window.addEventListener("hashchange", revealTarget);
setTheme(load(THEME, "dark") === "light");
setView(load(VIEW, false) === true);
if (since) {
  document.querySelector(".since > p").append(news);
  setNews(true);
}
markCurrent();
revealTarget();
