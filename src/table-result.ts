// The result of an `aggregate_table` call as the model gets it, from what `aggregateTable` read.
// Moved here from src/tools.ts in 0.99.15 with no change of a byte: the fields of 0.99.14 come
// first, in their order, then the fields of each area, each only when it has something to say, in
// a fixed order, then the note, the groups and how to cite them. Each area writes its fields in its
// own file (`totalsResultFields` in src/table-totals.ts and so on), and none edits this one.
import type { AggregateRequest, AggregateResult } from "./aggregate.js";
import { MAX_GROUP_KEYS } from "./groups.js";
import { datesResultFields } from "./table-dates.js";
import { joinsResultFields } from "./table-joins.js";
import { numbersResultFields } from "./table-numbers.js";
import { rowsResultFields } from "./table-rows.js";
import { topRowsResultFields } from "./table-top-rows.js";
import { totalsResultFields } from "./table-totals.js";
import { olderTextNote } from "./text-versions.js";
import type { DocumentMeta, ToolResult } from "./types.js";
import { ALL_UNITS_ON, type Units } from "./units.js";

/** The most columns a result names; past them, "… N more". */
const SHOWN_COLUMNS = 60;

/** A workbook's table as `aggregateTable` names it: "Sheet 2: Sales", " (hidden sheet)" after a hidden one. */
const SHEET_TABLE = /^Sheet \d+: (.*?)(?: \(hidden sheet\))?$/;

/** The rows of `lines`, in their order, when every one is known; undefined otherwise. */
function allRows(lines: readonly number[], rows: ReadonlyMap<number, number>): number[] | undefined {
  const found = lines.map((line) => rows.get(line));
  return found.length > 0 && found.every((row) => row !== undefined) ? (found as number[]) : undefined;
}

/** `extreme_lines` in rows: each metric whose lines all have a row. Undefined when none has. */
function extremesInRows(extremes: Record<string, number[]>, rows: ReadonlyMap<number, number>): Record<string, number[]> | undefined {
  const entries = Object.entries(extremes).flatMap(([metric, lines]) => {
    const found = allRows(lines, rows);
    return found ? [[metric, found] as const] : [];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** The fields of the result that list rows by their line, each entry given its `row` after its `line` (U3). */
const LISTED_ROW_FIELDS = ["total_rows_left_out", "total_rows_counted", "possible_total_rows", "printed_total_check", "top_rows"] as const;

/** The areas' fields, with `row` after `line` in each entry of the lists of rows, where the row is known. */
function withRows(fields: Record<string, unknown>, rows: ReadonlyMap<number, number>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...fields };
  for (const name of LISTED_ROW_FIELDS) {
    const list = fields[name];
    if (!Array.isArray(list)) continue;
    out[name] = list.map((entry) => {
      if (!entry || typeof entry !== "object" || typeof (entry as { line?: unknown }).line !== "number") return entry;
      const row = rows.get((entry as { line: number }).line);
      if (row === undefined) return entry;
      const { line, ...rest } = entry as { line: number };
      return { line, row, ...rest };
    });
  }
  return out;
}

/**
 * The fields of the result that the areas of 0.99.15 add, in this order: total rows, top rows, numbers,
 * dates, rows (split, hidden, a file read in part), PDF tables joined across pages, then the note
 * that the file was read by an older version of the library (decision 10). Empty when none has
 * anything to say, as for every table 0.99.14 read.
 */
export function areaFields(result: AggregateResult, meta: DocumentMeta): Record<string, unknown> {
  const older = olderTextNote(meta);
  return {
    ...totalsResultFields(result.totals),
    ...topRowsResultFields(result.top),
    ...numbersResultFields(result.numbers),
    ...datesResultFields(result.dates),
    ...rowsResultFields(result.rows, meta),
    ...joinsResultFields(result.joins),
    ...(older ? { older_version_note: older } : {}),
  };
}

/**
 * The result of an `aggregate_table` call, before it is fitted to the room it has (`fit`, on its
 * "groups"). `inline` is true for a document sent whole, whose result says how to cite its lines.
 * `units` are the question's prompt units (src/units.ts, 0.99.16): with u1 the `cite` field is given
 * for a searched document too, and for a workbook names its sheet and Excel rows (`citeField`); u3
 * owns the groups' sheet and rows. `rowsOfLines` gives the row of each line listed, where it is
 * certain (u3).
 */
export function aggregateToolResult(result: AggregateResult, request: AggregateRequest, meta: DocumentMeta, inline: boolean, units: Units = ALL_UNITS_ON, rowsOfLines?: ReadonlyMap<number, number>): ToolResult {
  // U3 (CIT-12): the rows of the lines the result lists, where each is certain (src/result-places.ts).
  const rowsOf = units.u3 && rowsOfLines && rowsOfLines.size > 0 ? rowsOfLines : undefined;
  const groups = result.groups.map((group) => {
    const rowNumbers = rowsOf ? allRows(group.lines, rowsOf) : undefined;
    const extremeRows = rowsOf && group.extremes ? extremesInRows(group.extremes, rowsOf) : undefined;
    return {
      ...(Object.keys(group.key).length > 0 ? { group: group.key } : {}),
      ...group.values,
      ...(group.values.count === undefined ? { rows: group.count } : {}),
      // The rows that hold each minimum and maximum, to cite (TOOLS-5, since 0.99.15).
      ...(group.extremes ? { extreme_lines: group.extremes } : {}),
      ...(extremeRows ? { extreme_rows: extremeRows } : {}),
      lines: group.lines,
      ...(rowNumbers ? { row_numbers: rowNumbers } : {}),
    };
  });
  // U3: a workbook's sheet by its name, and the row of the header.
  const sheet = units.u3 && meta.format === "xlsx" ? SHEET_TABLE.exec(result.table)?.[1] : undefined;
  const headerRow = rowsOf?.get(result.headerLine);
  const shownColumns = result.columns.slice(0, SHOWN_COLUMNS);
  const base = {
    document: meta.name,
    table: result.table,
    ...(sheet !== undefined ? { sheet } : {}),
    ...(result.tables > 1 ? { tables_in_file: result.tables } : {}),
    header_line: result.headerLine,
    ...(headerRow !== undefined ? { header_row: headerRow } : {}),
    ...(result.headerRows !== 1 ? { header_rows: result.headerRows } : {}),
    ...(result.title !== undefined ? { title: result.title } : {}),
    columns: result.columns.length > shownColumns.length ? [...shownColumns, `… ${result.columns.length - shownColumns.length} more`] : shownColumns,
    rows_read: result.rowsRead,
    rows_matched: result.rowsMatched,
    ...(result.totalGroups > 1 || (request.groupBy?.length ?? 0) > 0 ? { total_groups: result.totalGroups } : {}),
    ...(result.otherRows > 0 ? { other_rows: result.otherRows, other_note: `Rows of groups past the first ${MAX_GROUP_KEYS.toLocaleString("en-US")} found.` } : {}),
    ...(Object.keys(result.notNumbers).length > 0 ? { values_not_numbers: result.notNumbers, values_note: "Cells of these columns that are not numbers were left out of the metric." } : {}),
    ...(result.repeatedHeaders > 0 ? { repeated_header_rows: result.repeatedHeaders } : {}),
    ...(result.distinctCapped ? { distinct_note: "count_distinct stopped telling values apart after 1,000,000 in all: its counts are lower bounds. Filter, or group by fewer values." } : {}),
    ...(result.irregularRows > 0 ? { irregular_rows: result.irregularRows, irregular_note: "Rows with values past the header's columns: check columns and header_rows." } : {}),
    // A filter whose value named a column compared two cells of each row (since 0.10.0): said, so that no one takes it for a value.
    ...(result.compared ? { filter_note: result.compared.map((one) => `Each row's ${JSON.stringify(one.column)} was compared with its own ${JSON.stringify(one.with)} (${one.op}), as the filter's value names that column.`).join(" ") } : {}),
    ...(rowsOf ? withRows(areaFields(result, meta), rowsOf) : areaFields(result, meta)),
  };
  const note = groups.length < result.totalGroups
    ? { note: `${groups.length} of the ${result.totalGroups} groups are shown, ${request.orderBy === "key" ? "in the order of their values" : "the largest first"}. Raise limit, or filter, for the others.` }
    : {};
  // Over a table shown in full, Flash-Lite answered with the count alone, citing no line: the
  // result says how to cite the lines it lists, with the file's name (since 0.10.0).
  const cite = citeField(result, meta, inline, units);
  return { ...base, ...note, groups, ...cite };
}

/**
 * How the result says to cite it, from its first group. With u1 off, 0.99.15's: the lines, for a
 * document sent whole only. With u1 (0.99.16, D14), for a searched document too, and for a
 * workbook its sheet and Excel rows ("(budget.xlsx, Sales, Row 5, Row 9)"), as the system text asks.
 */
function citeField(result: AggregateResult, meta: DocumentMeta, inline: boolean, units: Units): { cite?: string } {
  const first = result.groups[0];
  const lines = first?.lines ?? [];
  if (lines.length === 0 || !(inline || units.u1)) return {};
  const rows = first?.sheetRows;
  const sheet = units.u1 && meta.format === "xlsx" ? sheetOfTable(result.table) : undefined;
  if (sheet !== undefined && rows && rows.length === lines.length) return { cite: `Cite the rows in your answer by sheet and Row number, like (${meta.name}, ${sheet}, ${rows.map((row) => `Row ${row}`).join(", ")}).` };
  return { cite: `Cite the lines listed in your answer, like (${meta.name} ${lines.map((line) => `L${line}`).join(", ")}).` };
}

/** The sheet a workbook's result names ("Sheet 2: Sales" gives "Sales"), or "Sheet 2" for a name a citation could not hold. */
function sheetOfTable(table: string): string | undefined {
  const sheet = /^Sheet (\d+): (.*?)(?: \(hidden sheet\))?$/.exec(table);
  if (!sheet) return undefined;
  const name = sheet[2]!.trim();
  return name && name.length <= 60 && !/[()[\]\n]/.test(name) ? name : `Sheet ${sheet[1]}`;
}
