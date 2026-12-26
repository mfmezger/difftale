import { readFileSync } from "node:fs";

/** Read a file from the package's assets directory. */
export function asset(name: string): string {
  return readFileSync(new URL(`../assets/${name}`, import.meta.url), "utf8");
}

/** The heading fonts as CSS, embedded so that the page stays one file. */
export function fontFaces(): string {
  const face = (family: string, file: string) => {
    const data = readFileSync(new URL(`../assets/fonts/${file}`, import.meta.url)).toString("base64");
    return `@font-face{font-family:"${family}";font-weight:600;src:url(data:font/woff2;base64,${data}) format("woff2")}`;
  };
  return face("Grenze", "grenze.woff2") + face("Grenze Gotisch", "grenze-gotisch.woff2");
}
