import { asset } from "./assets.js";
import { readObjects } from "./git.js";
import { type Bundle, CliError, type Story } from "./types.js";

/** The subset of JSON Schema that story.schema.json uses. */
interface Schema {
  type: "object" | "array" | "string";
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  minLength?: number;
  enum?: string[];
}

function schemaProblems(value: unknown, schema: Schema, path: string): string[] {
  const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (type !== schema.type) return [`${path}: expected ${schema.type}, got ${type}`];
  if (typeof value === "string") {
    if (schema.enum && !schema.enum.includes(value)) return [`${path}: must be one of ${schema.enum.join(", ")}`];
    return value.trim().length < (schema.minLength ?? 0) ? [`${path}: must not be empty`] : [];
  }
  if (Array.isArray(value)) {
    const { items } = schema;
    return items ? value.flatMap((item, i) => schemaProblems(item, items, `${path}[${i}]`)) : [];
  }
  const object = value as Record<string, unknown>;
  const properties = new Map(Object.entries(schema.properties ?? {}));
  return [
    ...(schema.required ?? []).filter((key) => !Object.hasOwn(object, key)).map((key) => `${path}.${key}: missing`),
    ...Object.entries(object).flatMap(([key, item]) => {
      const property = properties.get(key);
      return property ? schemaProblems(item, property, `${path}.${key}`) : [`${path}.${key}: unknown field`];
    }),
  ];
}

/** Tests the story names must exist in the version under review: a made-up name is worse than none. */
function testProblems(story: Story, bundle: Bundle): string[] {
  const claims = story.chapters.flatMap((chapter, i) =>
    chapter.hunks.flatMap(({ coveredBy = [] }, j) =>
      coveredBy.map((claim, k) => ({ ...claim, path: `story.chapters[${i}].hunks[${j}].coveredBy[${k}]` })),
    ),
  );
  if (claims.length === 0) return [];
  const objectName = (file: string) => `${bundle.head.tree}:${file}`;
  const files = readObjects([...new Set(claims.map(({ file }) => objectName(file)))], bundle.repo);
  return claims.flatMap(({ file, test, path }) => {
    const content = files.get(objectName(file));
    if (content === undefined) return [`${path}: cannot read ${file} in the reviewed version`];
    return content.includes(test) ? [] : [`${path}: ${file} does not contain "${test}"`];
  });
}

/** Check a parsed story against the schema and the bundle. Hunks the story does not mention are returned, not rejected. */
export function checkStory(value: unknown, bundle: Bundle): { story: Story; unassigned: string[] } {
  const problems = schemaProblems(value, JSON.parse(asset("story.schema.json")), "story");
  if (problems.length > 0) throw invalid(problems);
  const story = value as Story;
  if (story.bundle !== bundle.id) {
    throw invalid([`story.bundle: "${story.bundle}" does not match the bundle's id "${bundle.id}"`]);
  }

  const known = new Set(bundle.hunks.map((hunk) => hunk.id));
  const placed = new Map<string, string>();
  const place = (id: string, path: string) => {
    const earlier = placed.get(id);
    if (!known.has(id)) problems.push(`${path}: unknown hunk ${id}`);
    else if (earlier) problems.push(`${path}: ${id} is already in ${earlier}`);
    else placed.set(id, path);
  };
  for (const [i, chapter] of story.chapters.entries()) {
    const path = `story.chapters[${i}]`;
    for (const { id } of chapter.hunks) place(id, `${path}.hunks`);
    for (const { id } of chapter.tests ?? []) place(id, `${path}.tests`);
    for (const side of ["before", "after"] as const) {
      for (const [j, { hunk }] of (chapter.flow?.[side] ?? []).entries()) {
        if (hunk !== undefined && !known.has(hunk))
          problems.push(`${path}.flow.${side}[${j}].hunk: unknown hunk ${hunk}`);
      }
    }
    if (chapter.hunks.length + (chapter.tests?.length ?? 0) === 0) problems.push(`${path}: has no hunks`);
  }
  for (const id of story.mechanical) place(id, "story.mechanical");
  for (const [i, { hunk }] of story.checks.entries()) {
    if (hunk !== undefined && !known.has(hunk)) problems.push(`story.checks[${i}].hunk: unknown hunk ${hunk}`);
  }
  problems.push(...testProblems(story, bundle));
  if (problems.length > 0) throw invalid(problems);
  return { story, unassigned: [...known].filter((id) => !placed.has(id)) };
}

export function invalid(problems: string[]): CliError {
  return new CliError(`The story is invalid:\n${problems.map((problem) => `- ${problem}`).join("\n")}`, 3);
}
