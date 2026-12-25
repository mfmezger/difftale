import { posix } from "node:path";
import { git, readObjects, tryGit } from "./git.js";
import type { Facts, Hunk } from "./types.js";

const MAX_REFERENCES = 3;
/** Shorter names are rarely imported and match in every file. */
const MIN_NAME = 3;

/** What one import statement takes from another module. */
interface Import {
  /** The module's path without extension. */
  module: string;
  /**
   * "root" if the path starts at the root of the repository, "end" if it can start at any directory, "near" if it only
   * counts for a file next to the importing one: "import logging" is usually a library.
   */
  from: "root" | "end" | "near";
  names: { name: string; offset: number }[];
  /** The expression that stands for the whole module, such as "util" after "from app import util". */
  namespace?: string;
  /** "from app import util" can also mean a name that the package itself defines. */
  submodule?: string;
  /** Where the statement is in the file. */
  start: number;
  end: number;
}

interface Language {
  extension: RegExp;
  /** A definition at the top level of a file. */
  definitions: RegExp[];
  /** A module that contains this can have names that its text does not show. */
  dynamic: RegExp;
  imports: (source: string, file: string) => Import[];
}

/** The entries of "a, b as c" or "a, type b, c: d". */
function entries(list: string, start: number): { name: string; alias: string; offset: number }[] {
  return [...list.matchAll(/[^,]+/g)].flatMap((part) => {
    const match = /^(\s*(?:type\s+(?!as\b))?)([\w$.]+)(?:(?:\s+as\s+|\s*:\s*)([\w$]+))?/.exec(part[0]);
    const [, before = "", name, alias = name] = match ?? [];
    return name && alias ? [{ name, alias, offset: start + part.index + before.length }] : [];
  });
}

/** The position of a matched statement without its indentation. */
const rangeOf = ({ 0: text, index }: RegExpExecArray) => ({
  start: index + text.search(/\S/),
  end: index + text.length,
});

const absolute = (module: string) => (module.includes("/") ? "end" : "near");

function pythonImports(source: string, file: string): Import[] {
  const result: Import[] = [];
  const statement =
    /^[ \t]*(?:from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]*(?:\(([^)]*)\)|([^\n#(]+))|import[ \t]+([^\n#]+))/gm;
  for (const match of source.matchAll(statement)) {
    const [text, dots = "", path = "", inParentheses, inLine, modules] = match;
    const range = rangeOf(match);
    if (modules !== undefined) {
      for (const { name, alias } of entries(modules, 0)) {
        const module = name.replaceAll(".", "/");
        result.push({ module, from: absolute(module), names: [], namespace: alias, ...range });
      }
      continue;
    }
    const up = dots ? posix.join(posix.dirname(file), "../".repeat(dots.length - 1)) : "";
    const module = posix.join(up, path.replaceAll(".", "/"));
    const from = dots ? "root" : absolute(module);
    const list = (inParentheses ?? inLine ?? "").replace(/#.*/g, (comment) => " ".repeat(comment.length));
    const names = entries(list, match.index + text.lastIndexOf(inParentheses ?? inLine ?? ""));
    result.push({ module, from, names, ...range });
    // Each name can also be a module of the package.
    for (const { name, alias } of names) {
      const path = posix.join(module, name);
      result.push({
        module: path,
        from: dots ? "root" : "end",
        names: [],
        namespace: alias,
        submodule: name,
        ...range,
      });
    }
  }
  return result;
}

function scriptImports(source: string, file: string): Import[] {
  const result: Import[] = [];
  const add = (match: RegExpExecArray, clause: string, offset: number, path: string) => {
    const isRelative = path.startsWith(".");
    // "@/app/util" and "~/app/util" are common aliases of a source directory. Anything else is a package.
    if (!isRelative && !/^[@~]\//.test(path)) return;
    const module = modulePath(isRelative ? posix.join(posix.dirname(file), path) : path.slice(2));
    const braces = /\{([^}]*)\}/.exec(clause);
    const names = braces ? entries(braces[1] ?? "", offset + braces.index + 1) : [];
    const namespace = /^(?:\*\s*as\s+)?([\w$]+)$/.exec(clause.trim())?.[1];
    result.push({ module, from: isRelative ? "root" : "end", names, namespace, ...rangeOf(match) });
  };
  const statement =
    /^[ \t]*(import|export)\b((?:(?!\b(?:import|export)\b)[\w$\s,*{}]){0,5000}?)\bfrom\s*["']([^"'\n]+)["']/gm;
  for (const match of source.matchAll(statement)) {
    const [text, keyword = "", clause = "", path = ""] = match;
    // The default import of "./util" is a value of its own, not the module.
    if (/[{*]/.test(clause))
      add(
        match,
        clause.replace(/^\s*type\b/, (type) => " ".repeat(type.length)),
        match.index + text.indexOf(keyword) + keyword.length,
        path,
      );
  }
  const required =
    /^[ \t]*(?:const|let|var)\s+(\{[^}=]{0,5000}\}|[\w$]+)\s*=\s*(?:await\s+import|require)\(\s*["']([^"'\n]+)["']\s*\)/gm;
  for (const match of source.matchAll(required)) {
    const [text, clause = "", path = ""] = match;
    add(match, clause, match.index + text.indexOf(clause), path);
  }
  return result;
}

const LANGUAGES: Language[] = [
  {
    extension: /\.pyi?$/,
    definitions: [/^(?:async\s+)?(?:def|class)\s+(\w+)/, /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/],
    dynamic: /\bimport[ \t]*\(?\s*\*|\b__getattr__\b|\bglobals\(|\bsys\.modules\b/,
    imports: pythonImports,
  },
  {
    extension: /\.(?:[cm]?[jt]sx?|vue|svelte)$/,
    definitions: [
      /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|const\s+enum|const|let|var|interface|type|enum)\s+([\w$]+)/,
    ],
    dynamic: /\bexport\s*\*|\bmodule\.exports\s*=\s*(?:[^{\s]|\{[^}]{0,5000}\.\.\.)/,
    imports: scriptImports,
  },
];

const languageOf = (file: string) => LANGUAGES.find(({ extension }) => extension.test(file));

/** The path by which other files import `file`: without its extension, and the directory for an index file. */
function modulePath(file: string): string {
  const path = LANGUAGES.reduce((rest, { extension }) => rest.replace(extension, ""), file);
  return path.replace(/(?:^|\/)(?:index|__init__)$/, "").replace(/\/$/, "");
}

const endsWithModule = ({ module, from }: Import, path: string) =>
  module === path || (from !== "root" && module !== "" && path.endsWith(`/${module}`));

/** Whether an import in the file `importer` probably means the module at `path`. */
const means = (statement: Import, path: string, importer: string) =>
  endsWithModule(statement, path) &&
  (statement.module === path || statement.from !== "near" || posix.dirname(path) === posix.dirname(importer));

/**
 * Find top-level names that the diff removes from a module although other files still import them from there, or use
 * them as "module.name". Only for Python, JavaScript and TypeScript. It resolves import statements but does not parse
 * the code, and rather misses a case than claims a wrong one.
 */
export function findDangling(hunks: Hunk[], tree: string, cwd: string): Facts["dangling"] {
  const removed = new Map<string, { name: string; file: string; module: string }>();
  for (const { file: newFile, oldFile, lines } of hunks) {
    const file = oldFile ?? newFile;
    const patterns = languageOf(file)?.definitions ?? [];
    for (const line of lines) {
      if (line[0] !== "-") continue;
      const name = patterns.map((pattern) => pattern.exec(line.slice(1))?.[1]).find(Boolean);
      if (name && name.length >= MIN_NAME) removed.set(`${file}\0${name}`, { name, file, module: modulePath(file) });
    }
  }
  if (removed.size === 0) return [];

  // Without lazy fetching: in a partial clone this would download every file.
  const env = { GIT_NO_LAZY_FETCH: "1" };
  const split = (output: string) => output.split("\0").filter((path) => languageOf(path));
  const input = [...removed.values()].map(({ name }) => `${name}\n`).join("");
  // Without "-w", which is very slow on long lines. The words are compared below.
  const found = tryGit(["grep", "-l", "-z", "-I", "-F", "-f", "-", tree, "--"], { cwd, env, input }) ?? "";
  const paths = split(git(["ls-tree", "-r", "-z", "--name-only", tree], { cwd }));
  const filesOf = new Map<string, string[]>();
  for (const path of paths) filesOf.set(modulePath(path), [...(filesOf.get(modulePath(path)) ?? []), path]);

  const modules = new Set([...removed.values()].map(({ module }) => module));
  const own = [...modules]
    .flatMap((module) => [module, posix.dirname(module)])
    .flatMap((module) => filesOf.get(module) ?? [])
    .map((path) => `${tree}:${path}`);
  const objects = readObjects([...new Set([...split(found), ...own])], cwd);
  const sources = new Map([...objects].map(([object, source]) => [object.slice(tree.length + 1), source]));

  /** The modules whose text contains the name in the new version. */
  const modulesWith = new Map([...removed.values()].map(({ name }) => [name, new Set<string>()]));
  for (const [path, source] of sources) {
    for (const text of new Set(source.match(/[\w$]+/g))) modulesWith.get(text)?.add(modulePath(path));
  }
  const candidates = new Map<string, Map<string, string[]>>();
  const result = [...removed.values()].map(({ name, file, module }) => {
    const references: string[] = [];
    const isDynamic = filesOf.get(module)?.some((path) => languageOf(path)?.dynamic.test(sources.get(path) ?? ""));
    // It may also be a submodule now, or the module became a directory that has the name.
    const isKept =
      filesOf.has(posix.join(module, name)) ||
      [...(modulesWith.get(name) ?? [])].some(
        (path) => path === module || (modulePath(file) === stem(file) && path.startsWith(`${module}/`)),
      );
    if (!isDynamic && !isKept) candidates.set(module, (candidates.get(module) ?? new Map()).set(name, references));
    return { name, file, references };
  });

  const packageHas = (module: string, name: string) =>
    filesOf.get(posix.dirname(module))?.some((path) => word(name).test(sources.get(path) ?? ""));
  for (const [path, source] of candidates.size > 0 ? sources : []) {
    const code = withoutText(source);
    const report = (module: string, name: string, offset: number) => {
      const references = candidates.get(module)?.get(name);
      if (!references || references.length >= MAX_REFERENCES) return;
      const reference = `${path}:${source.slice(0, offset).split("\n").length}`;
      if (!references.includes(reference)) references.push(reference);
    };
    for (const statement of languageOf(path)?.imports(source, path) ?? []) {
      const module = [...candidates.keys()].find((candidate) => means(statement, candidate, path));
      if (module === undefined || code[statement.start] === " ") continue; // the latter is inside a string
      // The import can also mean another module, such as one of another app in the repository, or the new place.
      if ([...filesOf.keys()].some((other) => other !== module && endsWithModule(statement, other))) continue;
      for (const { name, offset } of statement.names) report(module, name, offset);

      const { namespace, submodule, start, end } = statement;
      if (!namespace || (submodule && packageHas(module, submodule))) continue;
      // If the file mentions it without a member, it may be a parameter or variable of the same name.
      const rest = code.slice(0, start) + " ".repeat(end - start) + code.slice(end);
      if (word(namespace, "\\s*\\.").test(rest)) continue;
      for (const match of rest.matchAll(word(namespace, "", "\\.([\\w$]+)")))
        report(module, match[1] ?? "", match.index);
    }
  }
  return result.filter(({ references }) => references.length > 0);
}

/** Matches the text as a whole word that is no member itself: not before `not`, and with `then` after it. */
const word = (text: string, not = "", then = "") =>
  new RegExp(`(?<![\\w$.])${text.replace(/\W/g, "\\$&")}(?![\\w$]${not && `|${not}`})${then}`, "g");

const stem = (file: string) => file.replace(/\.\w+$/, "");

/** The source with strings and comments blanked out, so that offsets stay the same. */
function withoutText(source: string): string {
  // No alternation per character: a literal of some megabytes would overflow the stack of the regex engine.
  const text =
    /("""|''')[\s\S]*?\1|"[^"\\\n]*(?:\\.[^"\\\n]*)*"|'[^'\\\n]*(?:\\.[^'\\\n]*)*'|`[^\\`]*(?:\\[\s\S][^\\`]*)*`|\/\*[\s\S]*?\*\/|(?:#|\/\/)[^\n]*/g;
  return source.replace(text, (match) => match.replace(/[^\n]/g, " "));
}
