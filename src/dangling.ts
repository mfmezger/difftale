import { posix } from "node:path";
import { git, readObjects, tryGit } from "./git.js";
import type { Facts, Hunk } from "./types.js";

const MAX_REFERENCES = 3;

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

const absolute = (module: string) => (module.includes("/") ? "end" : "near");

function pythonImports(source: string, file: string): Import[] {
  const result: Import[] = [];
  const statement =
    /^[ \t]*(?:from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]*(?:\(([^)]*)\)|([^\n#(]+))|import[ \t]+([^\n#]+))/gm;
  for (const match of source.matchAll(statement)) {
    const [text, dots = "", path = "", inParentheses, inLine, modules] = match;
    if (modules !== undefined) {
      for (const { name, alias } of entries(modules, 0)) {
        const module = name.replaceAll(".", "/");
        result.push({ module, from: absolute(module), names: [], namespace: alias });
      }
      continue;
    }
    const up = dots ? posix.join(posix.dirname(file), "../".repeat(dots.length - 1)) : "";
    const module = posix.join(up, path.replaceAll(".", "/"));
    const from = dots ? "root" : absolute(module);
    const list = (inParentheses ?? inLine ?? "").replace(/#.*/g, (comment) => " ".repeat(comment.length));
    const names = entries(list, match.index + text.lastIndexOf(inParentheses ?? inLine ?? ""));
    result.push({ module, from, names });
    // Each name can also be a module of the package.
    for (const { name, alias } of names) {
      result.push({ module: posix.join(module, name), from: dots ? "root" : "end", names: [], namespace: alias });
    }
  }
  return result;
}

function scriptImports(source: string, file: string): Import[] {
  const result: Import[] = [];
  const add = (clause: string, offset: number, path: string) => {
    const isRelative = path.startsWith(".");
    // "@/app/util" and "~/app/util" are common aliases of a source directory. Anything else is a package.
    if (!isRelative && !/^[@~]\//.test(path)) return;
    const module = modulePath(isRelative ? posix.join(posix.dirname(file), path) : path.slice(2));
    const braces = /\{([^}]*)\}/.exec(clause);
    const names = braces ? entries(braces[1] ?? "", offset + braces.index + 1) : [];
    const namespace = /^(?:\*\s*as\s+)?([\w$]+)$/.exec(clause.trim())?.[1];
    result.push({ module, from: isRelative ? "root" : "end", names, namespace });
  };
  const statement = /^[ \t]*(import|export)\b([\w$\s,*{}]{0,5000}?)\bfrom\s*["']([^"'\n]+)["']/gm;
  for (const { 0: text, 1: keyword = "", 2: clause = "", 3: path = "", index } of source.matchAll(statement)) {
    // The default import of "./util" is a value of its own, not the module.
    if (/[{*]/.test(clause))
      add(
        clause.replace(/^\s*type\b/, (type) => " ".repeat(type.length)),
        index + text.indexOf(keyword) + keyword.length,
        path,
      );
  }
  const required =
    /^[ \t]*(?:const|let|var)\s+(\{[^}=]{0,5000}\}|[\w$]+)\s*=\s*(?:await\s+import|require)\(\s*["']([^"'\n]+)["']\s*\)/gm;
  for (const { 0: text, 1: clause = "", 2: path = "", index } of source.matchAll(required)) {
    add(clause, index + text.indexOf(clause), path);
  }
  return result;
}

const LANGUAGES: Language[] = [
  {
    extension: /\.pyi?$/,
    definitions: [/^(?:async\s+)?(?:def|class)\s+(\w+)/, /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/],
    dynamic: /\bimport[ \t]*\(?\s*\*|\b__getattr__\b|\bglobals\(/,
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

/** Whether an import in the file `importer` can mean the module at `path`. */
function means({ module, from }: Import, path: string, importer: string): boolean {
  if (module === path) return true;
  if (from === "root" || !module || !path.endsWith(`/${module}`)) return false;
  return from === "end" || posix.dirname(path) === posix.dirname(importer);
}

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
      if (name) removed.set(`${file}\0${name}`, { name, file, module: modulePath(file) });
    }
  }
  if (removed.size === 0) return [];

  // Without lazy fetching: in a partial clone this would download every file.
  const env = { GIT_NO_LAZY_FETCH: "1" };
  const split = (output: string) => output.split("\0").filter((path) => languageOf(path));
  const input = [...removed.values()].map(({ name }) => `${name}\n`).join("");
  const found = tryGit(["grep", "-l", "-z", "-w", "-I", "-F", "-f", "-", tree, "--"], { cwd, env, input }) ?? "";
  const paths = split(git(["ls-tree", "-r", "-z", "--name-only", tree], { cwd }));
  const filesOf = new Map<string, string[]>();
  for (const path of paths) filesOf.set(modulePath(path), [...(filesOf.get(modulePath(path)) ?? []), path]);

  const modules = new Set([...removed.values()].map(({ module }) => module));
  const own = [...modules].flatMap((module) => filesOf.get(module) ?? []).map((path) => `${tree}:${path}`);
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

  for (const [path, source] of candidates.size > 0 ? sources : []) {
    let code: string | undefined;
    for (const statement of languageOf(path)?.imports(source, path) ?? []) {
      for (const [module, names] of candidates) {
        if (!means(statement, module, path)) continue;
        const refer = (name: string, offset: number) => {
          const references = names.get(name);
          if (!references || references.length >= MAX_REFERENCES) return;
          // The import can also mean another module whose path ends the same.
          const others = [...(modulesWith.get(name) ?? [])].filter((other) => other !== modulePath(path));
          if (others.some((other) => means(statement, other, path))) return;
          const reference = `${path}:${source.slice(0, offset).split("\n").length}`;
          if (!references.includes(reference)) references.push(reference);
        };
        for (const { name, offset } of statement.names) refer(name, offset);
        if (!statement.namespace) continue;
        code ??= withoutText(source);
        const namespace = statement.namespace.replace(/\W/g, "\\$&");
        const use = new RegExp(`(?<![\\w$.])${namespace}\\.([\\w$]+)`, "g");
        for (const match of code.matchAll(use)) refer(match[1] ?? "", match.index);
      }
    }
  }
  return result.filter(({ references }) => references.length > 0);
}

const stem = (file: string) => file.replace(/\.\w+$/, "");

/** The source with strings and comments blanked out, so that offsets stay the same. */
function withoutText(source: string): string {
  const text =
    /("""|''')[\s\S]*?\1|(["'])(?:\\.|(?!\2)[^\\\n])*\2|`(?:\\[\s\S]|[^\\`])*`|\/\*[\s\S]*?\*\/|(?:#|\/\/)[^\n]*/g;
  return source.replace(text, (match) => match.replace(/[^\n]/g, " "));
}
