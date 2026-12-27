import { readFileSync } from "node:fs";

/** Read a file from the package's assets directory. */
export function asset(name: string): string {
  return readFileSync(new URL(`../assets/${name}`, import.meta.url), "utf8");
}

/** The font for headings and code as CSS, embedded so that the page stays one file. */
export function fontFace(): string {
  const data = readFileSync(new URL("../assets/fonts/jetbrains-mono.woff2", import.meta.url)).toString("base64");
  return `@font-face{font-family:"JetBrains Mono";font-weight:400 700;src:url(data:font/woff2;base64,${data}) format("woff2")}`;
}
