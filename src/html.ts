/** Markup that is already safe to insert. Only `html` and `raw` create it. */
export class Html {
  constructor(readonly value: string) {}
}

type Value = Html | string | number | false | undefined | Value[];

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "\r": "&#13;",
};

function toMarkup(value: Value): string {
  if (value instanceof Html) return value.value;
  if (Array.isArray(value)) return value.map(toMarkup).join("");
  if (value === false || value === undefined) return "";
  return String(value).replace(/[&<>"'\r]/g, (char) => ENTITIES[char] ?? char);
}

/** Template tag that escapes every interpolated value unless it is Html. */
export function html(strings: TemplateStringsArray, ...values: Value[]): Html {
  return new Html(strings.reduce((out, part, i) => out + toMarkup(values[i - 1]) + part));
}

/** Insert our own CSS, JS or markup verbatim. Never pass text from a diff or a story. */
export function raw(value: string): Html {
  return new Html(value);
}

/** Text from the story, with `backticks` rendered as code. */
export function prose(value: string): Html {
  return html`${value.split(/(`[^`]+`)/).map((part, i) => (i % 2 ? html`<code>${part.slice(1, -1)}</code>` : part))}`;
}
