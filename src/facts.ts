import { basename, dirname, extname } from "node:path";
import { readObjects, tryGit } from "./git.js";
import type { Facts, Hunk } from "./types.js";

/** A block counts as moved when it shares this many lines, and at least half of its removed or its added side. */
const MIN_MOVED_LINES = 4;
/** Lines that many hunks add, such as "return None", say nothing about a move. */
const MAX_HUNKS_PER_LINE = 10;
const MAX_REFERENCES = 3;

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

/** How a language family defines a name at the top level of a file. */
const DEFINITIONS: { extensions: string[]; patterns: RegExp[] }[] = [
  {
    extensions: [".py", ".pyi"],
    patterns: [/^(?:async\s+)?(?:def|class)\s+(\w+)/, /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/],
  },
  {
    extensions: [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".vue", ".svelte"],
    patterns: [
      /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|const\s+enum|const|let|var|interface|type|enum)\s+(\w+)/,
    ],
  },
  { extensions: [".go"], patterns: [/^(?:func|type|var|const)\s+(\w+)/] },
  {
    extensions: [".rs"],
    patterns: [
      /^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const|extern(?:\s+"[^"]*")?)\s+)*(?:fn|struct|enum|trait|type|const|static(?:\s+mut)?|mod)\s+(\w+)/,
    ],
  },
];

const definitionsFor = (file: string) => DEFINITIONS.find(({ extensions }) => extensions.includes(extname(file)));

function definedName(line: string, patterns: RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const name = pattern.exec(line)?.[1];
    if (name) return name;
  }
  return undefined;
}

/** The word by which other files import `file`: its name, or its directory if the directory is the module. */
function moduleName(file: string): string {
  const name = basename(file, extname(file));
  const directory = basename(dirname(file));
  return ["index", "__init__", "mod", "lib"].includes(name) || extname(file) === ".go" ? directory : name;
}

const escaped = (text: string) => text.replace(/\W/g, "\\$&");
const word = (text: string) => new RegExp(`(?<![\\w$])${escaped(text)}(?![\\w$])`);
/** Like `word`, but not as a whole string or an id such as "#save" in HTML and CSS. */
const identifier = (text: string) => new RegExp(`(?<![\\w$#"'])${escaped(text)}(?![\\w$"'])`);

/** Whether the new version of a file still has the name: defined at any level, imported, re-exported or unpacked. */
function provides(source: string, name: string, file: string): boolean {
  const patterns = definitionsFor(file)?.patterns ?? [];
  if (source.split("\n").some((line) => definedName(line.trimStart(), patterns) === name)) return true;
  const n = `(?<![\\w$])${escaped(name)}(?![\\w$])`;
  // Bounded, so that a long line or a minified file cannot make the search quadratic.
  const some = "{0,1000}";
  const forms = [
    `\\bas\\s+${n}`,
    // Python: import name; from m import a, name; from m import (a, name); a, name = ...
    `^[ \\t]*(?:from[ \\t]+[\\w.]+[ \\t]+)?import[ \\t]+(?:[\\w., \\t]${some}|\\([^)]${some})${n}`,
    `^[(\\w, \\t]${some}${n}[\\w, \\t)]${some}=(?!=)`,
    // JavaScript: import name from; import { name } from; export { name } from; const { name } = ...
    `\\bimport\\s[^;"']${some}${n}[^;"']${some}\\bfrom\\b`,
    `\\bexport\\s*\\{[^}]${some}${n}[^}]${some}\\}\\s*from\\b`,
    `\\b(?:const|let|var)\\s*[{[][^;]${some}?${n}[^;]${some}?[}\\]]\\s*(?::[^=]${some})?=`,
    // Rust: use a::name; use a::{b, name}
    `\\buse\\s[^;]${some}${n}[^;]${some};`,
    // Go: a member of a const, var or type group
    ...(extname(file) === ".go"
      ? [`^[ \\t]+${n}(?:[ \\t]*$|[ \\t]+[^\\n]*=|[ \\t]+(?:struct|interface|func)\\b)`]
      : []),
  ];
  return forms.some((form) => new RegExp(form, "m").test(source));
}

/** Where a file explicitly takes the name from the module: "module.name" or an import of both. */
function importOf(name: string, module: string): RegExp {
  const [n, m] = [`(?<![\\w$])${escaped(name)}(?![\\w$])`, `(?<![\\w$])${escaped(module)}(?![\\w$])`];
  const forms = [
    `${m}(?:\\.|::(?:\\{[^}]{0,1000})?)${n}`,
    `${m}[ \\t]+import[ \\t]*(?:\\([^)]{0,1000}|[^\\n(]{0,1000})${n}`,
    `${n}[^;"'()]{0,1000}\\bfrom\\s*["'][^"'\\n]{0,1000}${m}(?:\\.\\w+)?["']`,
  ];
  return new RegExp(forms.join("|"));
}

/**
 * Find top-level names that the diff removes but the new version still uses, in the same file or in files that mention
 * its module. This reads text, not syntax: it is a hint, not a proof.
 */
export function findDangling(hunks: Hunk[], tree: string, cwd: string): Facts["dangling"] {
  /** `file` is the old path, `path` the new one. */
  const removed = new Map<string, { name: string; file: string; path: string }>();
  const addedIn = new Map<string, Set<string>>();
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      const file = line[0] === "-" ? (hunk.oldFile ?? hunk.file) : hunk.file;
      const name = definedName(line.slice(1), definitionsFor(file)?.patterns ?? []);
      if (!name || name.length < 3) continue;
      if (line[0] === "-") removed.set(`${file}\0${name}`, { name, file, path: hunk.file });
      if (line[0] === "+") addedIn.set(name, (addedIn.get(name) ?? new Set()).add(file));
    }
  }
  const candidates = [...removed.values()];
  if (candidates.length === 0) return [];

  // Without lazy fetching: in a partial clone this would download every file.
  const options = { cwd, env: { GIT_NO_LAZY_FETCH: "1" }, input: candidates.map(({ name }) => `${name}\n`).join("") };
  const files = (tryGit(["grep", "-l", "-z", "-w", "-I", "-F", "-f", "-", tree, "--"], options) ?? "")
    .split("\0")
    .filter((name) => name && definitionsFor(name));
  const sources = new Map(
    [...readObjects(files, cwd)].map(([object, source]) => [object.slice(tree.length + 1), source]),
  );
  const filesWith = new Map<string, string[]>(candidates.map(({ name }) => [name, []]));
  for (const [path, source] of sources) {
    for (const found of new Set(source.match(/\w+/g))) filesWith.get(found)?.push(path);
  }

  return candidates.flatMap(({ name, file, path: newFile }) => {
    if (provides(sources.get(newFile) ?? "", name, newFile)) return [];
    const language = definitionsFor(file);
    const uses = identifier(name);
    const alias = new RegExp(`\\bas\\s+${escaped(name)}\\b`);
    const mentionsModule = word(moduleName(file));
    const takesFrom = importOf(name, moduleName(file));
    const newHomes = [...(addedIn.get(name) ?? [])];
    // The module became a directory, such as util.py and util/parse.py: it can still provide the name.
    if (newHomes.some((home) => dirname(home).split("/").includes(moduleName(file)))) return [];
    const references: string[] = [];
    for (const path of filesWith.get(name) ?? []) {
      if (references.length >= MAX_REFERENCES) break;
      const source = sources.get(path) ?? "";
      if (definitionsFor(path) !== language || !uses.test(source)) continue;
      if (path !== newFile && !mentionsModule.test(source)) continue;
      // If the diff also adds the name elsewhere, it probably moved. Then only a clear trace of the old place counts:
      // another file takes it from there, or the old file does not know the new place. Scripts without imports and
      // files of a Go package share their names.
      const isScript = extname(path) === ".js" && !/^\s*import\b|\brequire\s*\(/m.test(source);
      const knowsNewHome = () =>
        isScript ||
        newHomes.some(
          (home) => word(moduleName(home)).test(source) || (extname(path) === ".go" && dirname(home) === dirname(path)),
        );
      if (newHomes.length > 0 && (path === newFile ? knowsNewHome() : !takesFrom.test(source))) continue;
      const lines = source.split("\n");
      // A file that defines the name itself, at any level, means its own.
      const isOwn = (line: string) =>
        definedName(line.trimStart(), language?.patterns ?? []) === name || alias.test(line);
      if (lines.some(isOwn)) continue;
      for (const [i, line] of lines.entries()) {
        if (uses.test(line) && !/^\s*(?:#|\/\/|\/?\*)/.test(line)) references.push(`${path}:${i + 1}`);
      }
    }
    return references.length > 0 ? [{ name, file, references: references.slice(0, MAX_REFERENCES) }] : [];
  });
}
