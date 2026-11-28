// The columns of a table, as `aggregate_table` resolves the names a request gives: by header name,
// by the lower name of a joined header, by letter or by number. Split out of src/aggregate.ts in
// 0.99.15 with no change of behavior.
import { DocumentTextError } from "./errors.js";
import { sliceWhole } from "./text.js";
import type { DatePart } from "./table-dates.js";
import { valueKey } from "./table-numbers.js";

/**
 * A column a request names, resolved against the header: its index, the part of a date to group
 * by, and whether it was named by its letter ("C").
 */
export type ColumnRef = { index: number; name: string; datePart?: DatePart; byLetter?: boolean };

/**
 * The number of a column named by its letters ("C" is 3, "AA" is 27), or undefined when `name` is
 * not one to three letters A to Z.
 */
export function letterNumber(name: string): number | undefined {
  if (!/^[A-Z]{1,3}$/i.test(name)) return undefined;
  let number = 0;
  for (const letter of name.toUpperCase()) number = number * 26 + letter.charCodeAt(0) - 64;
  return number;
}

/** The letters of a column number: 1 is A, 27 is AA. */
export function columnLetter(column: number): string {
  let name = "";
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  return name;
}

/**
 * What events, steps and SSE say of a column error, whose message for the model lists the table's
 * column names (`DocumentTextError`): a count, and neither the names nor the name the model gave.
 * `which`, when given, says that a name matches several columns ("the name given matches 2"), and
 * the error is then an ambiguous column, not a missing one. New in 0.99.13.
 */
export function noSuchColumn(columns: number, which?: string): string {
  const count = `${columns.toLocaleString("en-US")} ${columns === 1 ? "column" : "columns"}`;
  return which ? `Ambiguous column: ${which} of the ${count} of this table.` : `No such column in this table, which has ${count}.`;
}

/**
 * Finds a column by its header name (ignoring case and spaces), the lower name of a joined header
 * when only one column has it, its letter ("C"), or its number ("3"). A letter or a number names a
 * column only when no column has that name. Until 0.10.0 a letter named a column only in a sheet
 * with no header, though the tool's description says it works in every table.
 */
export function columnOf(header: string[], given: string): ColumnRef {
  let name = given.trim();
  let datePart: DatePart | undefined;
  const part = /:(year|month|day)$/i.exec(name);
  if (part) {
    datePart = part[1]!.toLowerCase() as DatePart;
    name = name.slice(0, part.index).trim();
  }
  const wanted = valueKey(name);
  let index = header.findIndex((column) => valueKey(column) === wanted);
  // A header of two rows joins its names ("Q2 / מאי"): the lower name alone finds the column when only one has it.
  if (index === -1) {
    const lower = header.flatMap((column, at) => (valueKey(column.split(" / ").at(-1) ?? "") === wanted ? [at] : []));
    if (lower.length === 1) index = lower[0]!;
    else if (lower.length > 1) {
      throw new DocumentTextError(`${JSON.stringify(sliceWhole(name, 80))} names ${lower.length} columns of this table: ${lower.map((at) => JSON.stringify(header[at])).join(", ")}. Name one of them in full.`, noSuchColumn(header.length, `the name given matches ${lower.length}`));
    }
  }
  let byLetter = false;
  if (index === -1) {
    const number = letterNumber(name);
    if (number !== undefined && number <= header.length) {
      index = number - 1;
      byLetter = true;
    }
  }
  if (index === -1 && /^\d+$/.test(name) && Number(name) >= 1 && Number(name) <= header.length) index = Number(name) - 1;
  if (index === -1) {
    const listed = header.slice(0, 40).map((column) => JSON.stringify(column)).join(", ");
    throw new DocumentTextError(`No column ${JSON.stringify(sliceWhole(name, 80))} in this table. Its columns are: ${listed}${header.length > 40 ? ", …" : ""}.`, noSuchColumn(header.length));
  }
  return { index, name: header[index]!, ...(datePart ? { datePart } : {}), ...(byLetter ? { byLetter } : {}) };
}
