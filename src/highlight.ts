import { basename } from "node:path";
import { type BundledLanguage, bundledLanguages, codeToTokens } from "shiki";

/** Highlighting a file costs time and page size; beyond these limits its lines stay plain. */
const MAX_CHARS = 500_000;
const MAX_LINE = 2_000;
const LANGUAGES: Record<string, string> = { h: "c", hpp: "cpp", cc: "cpp", htm: "html", svg: "xml", pyi: "python" };

/** The language to highlight a file with, or undefined if it stays plain. */
export function language(file: string): BundledLanguage | undefined {
  const name = basename(file).toLowerCase();
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name;
  const id = LANGUAGES[extension] ?? extension;
  return Object.hasOwn(bundledLanguages, id) ? (id as BundledLanguage) : undefined;
}

export interface Token {
  text: string;
  /** CSS class; plain text has none. */
  className?: string;
}

/** Turns source files into highlighted lines and collects the CSS classes they use. */
export class Highlighter {
  readonly #classes = new Map<string, string>();

  /** Return the tokens of the file's lines, or an empty list if it cannot be highlighted. */
  async lines(file: string, source: string): Promise<Token[][]> {
    const lang = language(file);
    if (!lang || source.length > MAX_CHARS) return [];
    const { tokens } = await codeToTokens(source, {
      lang,
      themes: { light: "github-light", dark: "github-dark" },
      defaultColor: false,
      tokenizeMaxLineLength: MAX_LINE,
    });
    return tokens.map((line) =>
      line.map((token) => ({ text: token.content, className: this.#class(token.htmlStyle) })),
    );
  }

  #class(style: string | Record<string, string> | undefined): string {
    const css =
      typeof style === "string"
        ? style
        : Object.entries(style ?? {})
            .map(([key, value]) => `${key}:${value}`)
            .join(";");
    const name = this.#classes.get(css) ?? `t${this.#classes.size}`;
    this.#classes.set(css, name);
    return name;
  }

  css(): string {
    return [...this.#classes].map(([css, name]) => `.${name}{${css}}`).join("\n");
  }
}
