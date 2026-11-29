// The mixed-form scanner of 0.99.16 (CIT-11, OLD-ROUNDS gate): counts the workbook lines a request
// holds with "N|" ("34| Row 32: | … |") and without ("Row 32: | … |"). A request that holds both
// shows one workbook in two forms, which the gate forbids. The `{ line, text }` matches of an exact
// search never had "N|" (their line is a field): they are not counted.

/** A numbered line of a workbook's text, of a kind no other file writes. */
const NUMBERED = /^\s*\d{1,9}\| (?:Row \d+(?: \(hidden\))?: \||## Sheet \d+: |Columns: \|)/;
/** The same lines without "N|", and the mark of a piece of a split row. */
const PLAIN = /^\s*(?:Row \d+(?: \((?:hidden|continued)\))?: |## Sheet \d+: |Columns: \|)/;

export type Forms = { numbered: number; plain: number };

/** The workbook lines of every string of `value` (a request body, or a `ModelRequest`), by form. */
export function workbookForms(value: unknown): Forms {
  const forms: Forms = { numbered: 0, plain: 0 };
  const walk = (item: unknown, key?: string): void => {
    if (typeof item === "string") {
      // A tool result an exporter wrote as JSON text (OpenAI, Claude).
      if (/^\s*[{[]/.test(item)) {
        try {
          return walk(JSON.parse(item));
        } catch {
          // Not JSON: read as text.
        }
      }
      for (const line of item.split("\n")) {
        if (NUMBERED.test(line)) forms.numbered++;
        else if (PLAIN.test(line)) forms.plain++;
      }
    } else if (Array.isArray(item)) {
      if (key === "before" || key === "after") return;
      for (const one of item) walk(one);
    } else if (item !== null && typeof item === "object") {
      const record = item as Record<string, unknown>;
      // A match of an exact or regex search: its line is a field, its text never had "N|".
      if (typeof record.line === "number" && typeof record.text === "string") return;
      for (const [name, one] of Object.entries(record)) walk(one, name);
    }
  };
  walk(value);
  return forms;
}

/** Whether a request shows a workbook both with and without "N|". */
export const mixed = (value: unknown): boolean => {
  const forms = workbookForms(value);
  return forms.numbered > 0 && forms.plain > 0;
};
