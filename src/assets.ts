import { readFileSync } from "node:fs";

/** Read a file from the package's assets directory. */
export function asset(name: string): string {
  return readFileSync(new URL(`../assets/${name}`, import.meta.url), "utf8");
}
