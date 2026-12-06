// What a finished tool call found, as numbers and flags (0.99.18): the data its step is written
// from. No text of a document is in it: counts, ranges of lines and pages, and how complete the
// result is. A leaf module: it loads only the tools' names, so the browser entry can read its types.
import { TOOL_NAMES } from "./tool-names.js";
import type { JsonSchema, ToolName, ToolResult, ToolSummary } from "./types.js";

/** The end of the step label of a read by rows (`describe`): "rows 2-5" (its last row), "rows 2", "rows up to 5", "a sheet". */
const ROW_READ_LABEL = /^Read .* (?:rows \d+(?:-(\d+))?|rows up to (\d+)|a sheet)$/s;

/** "12-40" or "12" as a range. */
function rangeOf(value: string): [number, number] | undefined {
  const match = /^(\d+)(?:-(\d+))?$/.exec(value);
  if (!match) return undefined;
  const from = Number(match[1]);
  return [from, match[2] === undefined ? from : Number(match[2])];
}

/**
 * The summary of a tool result. `label` is the call's label in English (`ToolSet.describe`): a read
 * and a look at pages say whether they got the range the label names. It reads the result by its
 * fields, not by the tool's name, so the result of a tool set of your own that has the same fields
 * is summed up the same way. A field that is not a number is passed over: a summary never carries
 * text, whatever a hook put in the result. It never throws. New in 0.99.18.
 */
export function toolSummaryOf(label: string, result: ToolResult): ToolSummary {
  if (typeof result.error === "string") return { failed: true };
  // A count over a workbook read in part says so (TXT-6, since 0.99.15).
  const partial = typeof result.partial_note === "string" || (typeof result.coverage === "object" && result.coverage !== null && (result.coverage as { complete?: unknown }).complete === false);
  const groups = typeof result.total_groups === "number" ? { groups: result.total_groups } : {};
  if (typeof result.total_matching_lines === "number") return { matchingLines: result.total_matching_lines, ...groups, ...(partial ? { coverage: "partial" } : {}) };
  // A keyword search of a file read in part says so too (decision 45).
  if (Array.isArray(result.passages)) return { passages: result.passages.length, ...(partial ? { coverage: "partial" } : {}) };
  if (typeof result.rows_matched === "number") return { rows: result.rows_matched, ...groups, ...(partial ? { coverage: "partial" } : {}) };
  if (typeof result.total_items === "number" && typeof result.parts_read === "number") {
    const notCounted = typeof result.unverified_items === "number" && result.unverified_items > 0 ? { itemsNotCounted: result.unverified_items } : {};
    const coverage = result.parts_failed || result.parts_cut_short || result.parts_not_read ? { coverage: "incomplete" as const } : result.file_read_in_part === true ? { coverage: "partial" as const } : {};
    return { items: result.total_items, parts: result.parts_read, ...notCounted, ...coverage };
  }
  if (typeof result.parts_read === "number") {
    // A read that lost parts is incomplete too, since 0.99.13 (LOOP-5).
    const coverage = result.notes_only ? { coverage: "notes_only" as const }
      : result.parts_that_failed || result.parts_not_read || result.notes_cut_short || result.notes_left_out || result.answer_cut_short ? { coverage: "incomplete" as const }
      : result.file_read_in_part === true ? { coverage: "partial" as const } : {};
    return { parts: result.parts_read, relevantParts: typeof result.parts_with_relevant_content === "number" ? result.parts_with_relevant_content : 0, ...coverage };
  }
  if (typeof result.lines === "string" && typeof result.total_lines === "number") {
    const lines = rangeOf(result.lines);
    const read = { ...(lines ? { lines } : {}), totalLines: result.total_lines };
    // A read by sheet and rows (since 0.99.17): its label names rows, and its `lines` are stored
    // lines, never its rows. It says only that it was cut short of the rows asked (review F50), or
    // stopped inside a row that does not fit one read (`row_note`, review R2-workbook-3).
    const rowRead = ROW_READ_LABEL.exec(label);
    if (rowRead) {
      const last = rowRead[1] ?? rowRead[2];
      const cut = result.text_cut === true || typeof result.row_note === "string" || (last !== undefined && typeof result.next_start_row === "number" && result.next_start_row <= Number(last));
      return { ...read, ...(cut ? { coverage: "cut" } : {}) };
    }
    // A read reports its range only when it is not the one the label names.
    return { ...read, ...(lines && !label.endsWith(result.lines) ? { rangeDiffers: true } : {}) };
  }
  // So does a look at pages.
  if (typeof result.pages === "string" && typeof result.total_pages === "number") {
    const pages = rangeOf(result.pages);
    return { ...(pages ? { pages } : {}), totalPages: result.total_pages, ...(pages && !label.endsWith(` ${result.pages}`) ? { rangeDiffers: true } : {}) };
  }
  return {};
}

const plural = (count: number, word: string) => (count === 1 ? word : `${word}s`);
const counted = (count: number, word: string) => `${count.toLocaleString("en-US")} ${plural(count, word)}`;

/**
 * A summary in English, as the suffix of its call's label in a list of steps: " — 12 matching
 * lines", "" when there is nothing to add. `error` is what to say of a call that failed.
 */
export function summaryInEnglish(summary: ToolSummary, error?: string): string {
  if (summary.failed) return ` — failed: ${error ?? ""}`;
  const partial = summary.coverage === "partial" ? ", partial" : "";
  if (summary.matchingLines !== undefined) return ` — ${counted(summary.matchingLines, "matching line")}${summary.groups !== undefined ? ` in ${counted(summary.groups, "group")}` : ""}${partial}`;
  if (summary.passages !== undefined) return ` — ${summary.passages} ${plural(summary.passages, "passage")}${partial}`;
  if (summary.rows !== undefined) return ` — ${counted(summary.rows, "row")}${summary.groups !== undefined ? `, ${counted(summary.groups, "group")}` : ""}${partial}`;
  const ending = summary.coverage === "notes_only" ? ", notes only" : summary.coverage === "incomplete" ? ", incomplete" : partial;
  if (summary.items !== undefined && summary.parts !== undefined) {
    const notCounted = summary.itemsNotCounted !== undefined ? `, ${summary.itemsNotCounted.toLocaleString("en-US")} not counted` : "";
    return ` — ${counted(summary.items, "item")} in ${summary.parts} ${plural(summary.parts, "part")}${notCounted}${ending}`;
  }
  if (summary.parts !== undefined) return ` — ${summary.parts} ${plural(summary.parts, "part")}, ${summary.relevantParts ?? 0} relevant${ending}`;
  if (summary.coverage === "cut") return " — cut short";
  if (summary.lines && summary.rangeDiffers) return ` — got ${summary.lines[0]}-${summary.lines[1]}`;
  if (summary.pages && summary.rangeDiffers) {
    const [from, to] = summary.pages;
    return ` — got ${to > from ? `pages ${from}-${to}` : `page ${from}`}`;
  }
  return "";
}

const count: JsonSchema = { type: "integer" };
const range = (what: string): JsonSchema => ({ type: "array", items: { type: "integer" }, description: `The first and the last ${what}, 1-based.` });
const failed: JsonSchema = { type: "boolean", description: "True when the result is an error: no other field is set then." };
const coverage = (...values: string[]): JsonSchema => ({ type: "string", enum: values, description: "Absent when the result covers all it was asked about." });
const object = (properties: Record<string, JsonSchema>): JsonSchema & { type: "object" } => ({ type: "object", properties: { failed, ...properties } });

/** The fields of `ToolSummary` each tool sets, as a JSON Schema. */
const SUMMARY_SCHEMAS: Record<ToolName, JsonSchema & { type: "object" }> = {
  [TOOL_NAMES.search]: object({ matchingLines: count, groups: count, passages: count, coverage: coverage("partial") }),
  [TOOL_NAMES.read]: object({ lines: range("line returned"), totalLines: count, rangeDiffers: { type: "boolean" }, coverage: coverage("cut") }),
  [TOOL_NAMES.overview]: object({}),
  [TOOL_NAMES.aggregate]: object({ rows: count, groups: count, coverage: coverage("partial") }),
  [TOOL_NAMES.analyze]: object({ parts: count, relevantParts: count, items: count, itemsNotCounted: count, coverage: coverage("partial", "incomplete", "notes_only") }),
  [TOOL_NAMES.view]: object({ pages: range("page shown"), totalPages: count, rangeDiffers: { type: "boolean" } }),
};

/**
 * The JSON Schema of the summary a tool's calls give (`ToolSummary`, in `ToolOutput.structured`
 * and `tool.end`'s `summary`): the fields that tool sets, all optional. For an application that
 * hands the tools on with a declared output (an MCP server's `outputSchema`). It is not part of the
 * tool's declaration, and is never sent to a model. Undefined for a name that is not a tool's.
 * New in 0.99.18.
 */
export function outputSchemaFor(name: string): (JsonSchema & { type: "object" }) | undefined {
  return Object.hasOwn(SUMMARY_SCHEMAS, name) ? structuredClone(SUMMARY_SCHEMAS[name as ToolName]) : undefined;
}
