// The filters of an `aggregate_table` call: resolved against the header, then matched against the
// cells of each row. Split out of src/aggregate.ts in 0.99.15 with no change of behavior. Two areas
// work in `matchesFilter`, each in its own marked part: the dates area (a cell and a value read as
// dates, through `TableDates.compare`) and the numbers area (`=` and `!=` as text when a value has a
// leading zero, TOOLS-8).
import { DocumentTextError } from "./errors.js";
import { sliceWhole } from "./text.js";
import { columnOf, letterNumber, noSuchColumn, type ColumnRef } from "./table-columns.js";
import type { TableDates } from "./table-dates.js";
import { comparesAsText, parseNumber, valueKey } from "./table-numbers.js";

export type FilterOp = "=" | "!=" | ">" | ">=" | "<" | "<=" | "contains" | "not_contains" | "starts_with" | "empty" | "not_empty";
export const FILTER_OPS: readonly FilterOp[] = ["=", "!=", ">", ">=", "<", "<=", "contains", "not_contains", "starts_with", "empty", "not_empty"];

/** A filter as a request gives it. */
export type FilterRequest = { column: string; op: FilterOp; value?: string | number };

/** A filter, resolved; `against` is the column its value names, whose cell of each row it is compared with (since 0.10.0). */
export type Filter = { column: ColumnRef; op: FilterOp; value: string; number: number | undefined; key: string; against?: ColumnRef };

/** The filters that order a column against a value: when the value names a column, against that column. */
const ORDER_OPS: ReadonlySet<FilterOp> = new Set(["<", "<=", ">", ">="]);

/**
 * The columns the value of a filter names, when the filter orders its column against it (`>`,
 * `>=`, `<`, `<=`) and the value is not a number: the column of that full name, else the columns
 * whose lower name (of a joined header) it is, else the column of that letter when the filter's own
 * column was named by its letter ("C" > "B"). Such a value compared as text matched no row, with no
 * word of why: "Q1 / Actual" > "Q1 / Budget" is meant cell against cell. Empty for any other
 * filter: `=`, `!=` and the text filters may well look for a value that is also a column's name
 * ("Department" != "Total").
 */
function columnsNamedBy(header: string[], filter: { op: FilterOp; value: string; number: number | undefined }, column: ColumnRef): number[] {
  if (!ORDER_OPS.has(filter.op) || filter.number !== undefined) return [];
  const wanted = valueKey(filter.value);
  if (!wanted) return [];
  const full = header.flatMap((name, at) => (valueKey(name) === wanted ? [at] : []));
  if (full.length) return full;
  const lower = header.flatMap((name, at) => (valueKey(name.split(" / ").at(-1) ?? "") === wanted ? [at] : []));
  if (lower.length) return lower;
  const number = column.byLetter ? letterNumber(filter.value.trim()) : undefined;
  return number !== undefined && number <= header.length ? [number - 1] : [];
}

/** The filters of a request, resolved against the header: an op it does not know, a missing value or column, is an error. */
export function resolveFilters(columns: string[], given: readonly FilterRequest[]): Filter[] {
  return given.map((filter) => {
    if (!FILTER_OPS.includes(filter.op)) throw new Error(`A filter's op must be one of ${FILTER_OPS.map((op) => `"${op}"`).join(", ")}.`);
    const value = filter.value === undefined || filter.value === null ? "" : String(filter.value);
    if (value === "" && filter.op !== "empty" && filter.op !== "not_empty" && filter.op !== "=" && filter.op !== "!=") throw new Error(`The filter on ${JSON.stringify(filter.column)} needs a value.`);
    const resolved: Filter = { column: columnOf(columns, String(filter.column ?? "")), op: filter.op, value, number: parseNumber(value), key: valueKey(value) };
    // A value that names a column: each row's cell is compared with that column's (since 0.10.0).
    const named = columnsNamedBy(columns, resolved, resolved.column);
    if (named.length > 1) {
      const names = named.slice(0, 10).map((at) => JSON.stringify(columns[at])).join(", ");
      throw new DocumentTextError(`${JSON.stringify(sliceWhole(value.trim(), 80))} names ${named.length} columns of this table: ${names}${named.length > 10 ? ", …" : ""}. Name one of them in full, to compare ${JSON.stringify(resolved.column.name)} with it in each row.`, noSuchColumn(columns.length, `the value of a filter matches ${named.length}`));
    }
    if (named.length === 1) resolved.against = { index: named[0]!, name: columns[named[0]!]! };
    return resolved;
  });
}

/**
 * Whether the cell `left` stands in `op` (`>`, `>=`, `<`, `<=`) to the cell `right` of the same
 * row, for a filter whose value names a column (`columnsNamedBy`): two dates in time order
 * (`dated`, their order as `TableDates.compareCells` gives it, since 0.99.15), two numbers as
 * numbers, two texts as text, ignoring case. A number and a text, or an empty cell,
 * never match: "n/a" is neither more nor less than 900.
 */
function compareCells(left: string, right: string, op: FilterOp, dated?: number): boolean {
  // Two dates (the dates area, TOOLS-2): in time order, each as its column reads it.
  if (dated !== undefined) return op === ">" ? dated > 0 : op === ">=" ? dated >= 0 : op === "<" ? dated < 0 : dated <= 0;
  const leftKey = valueKey(left);
  const rightKey = valueKey(right);
  const leftNumber = parseNumber(left);
  const rightNumber = parseNumber(right);
  if (!leftKey || !rightKey || (leftNumber === undefined) !== (rightNumber === undefined)) return false;
  const order = leftNumber !== undefined && rightNumber !== undefined
    ? Math.sign(leftNumber - rightNumber)
    : leftKey === rightKey ? 0 : leftKey < rightKey ? -1 : 1;
  return op === ">" ? order > 0 : op === ">=" ? order >= 0 : op === "<" ? order < 0 : order <= 0;
}

/** Whether an order (-1, 0 or 1) of a cell against a value meets the filter's op. */
function meets(order: number, op: FilterOp): boolean {
  switch (op) {
    case "=": return order === 0;
    case "!=": return order !== 0;
    case ">": return order > 0;
    case ">=": return order >= 0;
    case "<": return order < 0;
    case "<=": return order <= 0;
  }
  return false;
}

/**
 * Told of a cell that a filter of order (`>`, `>=`, `<`, `<=`) with a number could not compare,
 * because the cell is not a number ("n/a" > 8): for `values_not_compared` (since 0.99.15). With
 * `kind` "date": a cell that a filter with a date could not read as one (any op but `!=`), for
 * `dates_not_compared`.
 */
export type NotComparable = (filter: Filter, cell: string, kind?: "date") => void;

/** Whether a cell meets a filter: a number when it is one, a date as `dates` reads it, or folded text. */
function compare(cell: string, filter: Filter, dates: TableDates | undefined, notComparable: NotComparable | undefined): boolean {
  const key = valueKey(cell);
  switch (filter.op) {
    case "empty": return key === "";
    case "not_empty": return key !== "";
    case "contains": return key.includes(filter.key);
    case "not_contains": return !key.includes(filter.key);
    case "starts_with": return key.startsWith(filter.key);
  }
  // Dates (the dates area, TOOLS-2): a value that is a date compares with the cell as dates, a date
  // alone being the whole day; a cell that is no date then matches only "!=".
  const dated = dates?.compare(cell, filter.value, filter.column.index);
  if (dated === null) {
    // A cell the reader takes for no date is counted, never dropped silently (since 0.99.15).
    if (key !== "" && filter.op !== "!=") notComparable?.(filter, cell, "date");
    return filter.op === "!=";
  }
  if (dated !== undefined) return meets(dated, filter.op);
  // Numbers (the numbers area, TOOLS-8).
  const number = parseNumber(cell);
  // A cell that is not a number is neither more nor less than a number: "n/a" is not >= 900. Since
  // 0.99.15 such cells are counted, as `values_not_compared`.
  if (filter.number !== undefined && number === undefined && filter.op !== "=" && filter.op !== "!=") {
    notComparable?.(filter, cell);
    return false;
  }
  // Since 0.99.15, = and != compare an identifier written with a leading zero as text: 012345678 is
  // not 12345678, and 000123 is not 123.
  const textual = (filter.op === "=" || filter.op === "!=") && comparesAsText(cell, filter.value);
  // Two numbers compare as numbers; two ISO dates, and anything else, as text.
  const order = number !== undefined && filter.number !== undefined && !textual
    ? Math.sign(number - filter.number)
    : key === filter.key ? 0 : key < filter.key ? -1 : 1;
  return meets(order, filter.op);
}

/** Whether a row meets a filter: its cell against the value, or against its cell of the column the value names. */
export function matchesFilter(row: readonly string[], filter: Filter, dates?: TableDates, notComparable?: NotComparable): boolean {
  const cell = (column: ColumnRef) => row[column.index] ?? "";
  if (!filter.against) return compare(cell(filter.column), filter, dates, notComparable);
  const left = cell(filter.column);
  const right = cell(filter.against);
  return compareCells(left, right, filter.op, dates?.compareCells(left, filter.column.index, right, filter.against.index));
}
