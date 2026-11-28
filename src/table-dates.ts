// The dates of a table, as `aggregate_table` reads them: the order day and month are read in, the
// part of a date a group is keyed by, and the dates of filters, minimums and maximums. Split out of
// src/aggregate.ts in 0.99.15 with no change of behavior: today only ISO dates (2026-03-14) are
// dates, and they compare as text. The dates area (TOOLS-2) fills in `TableDates`.
import type { DateOrder, DocumentMeta } from "./types.js";
import type { TableRow } from "./table-rows.js";

export type { DateOrder } from "./types.js";
export const DATE_ORDERS: readonly DateOrder[] = ["day-first", "month-first"];

/** The order a date column is read in when nothing proves one: the default of `LargeFilesOptions.dateOrder`. */
export const DEFAULT_DATE_ORDER: DateOrder = "day-first";

/** A date column grouped by a part of its dates: `"Date:month"` groups 2026-03-14 under 2026-03. */
export type DatePart = "year" | "month" | "day";

/** An ISO date at the start of a value: what `Date:month` and comparisons of dates read. */
export const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;

/**
 * Where the order of a table's dates may come from, strongest first (decisions 34 and 35):
 * - `asked`: the `date_order` argument of the call, given on an explicit clue in the document or
 *   the question;
 * - `forced`: the file's own, given at ingest (`IngestInput.dateOrder`, kept as `DocumentMeta.dateOrder`),
 *   which turns inference off;
 * - `fallback`: the library's (`LargeFilesOptions.dateOrder`, day-first by default), for a column
 *   with no proof of its own, when no other date column of the table or the file lends one.
 */
export type DateSettings = { asked?: DateOrder; forced?: DateOrder; fallback: DateOrder };

/** A date order given from outside (an argument, an option, stored metadata), or undefined when it is not one. */
export function dateOrderOf(value: unknown): DateOrder | undefined {
  return typeof value === "string" && (DATE_ORDERS as readonly string[]).includes(value) ? value as DateOrder : undefined;
}

/** The settings of one `aggregate_table` call: its argument, the document's order, and the library's fallback. */
export function dateSettingsOf(meta: DocumentMeta, asked: DateOrder | undefined, fallback: DateOrder | undefined): DateSettings {
  const forced = dateOrderOf(meta.dateOrder);
  return { ...(asked ? { asked } : {}), ...(forced ? { forced } : {}), fallback: fallback ?? DEFAULT_DATE_ORDER };
}

/**
 * What the dates of a table say: the order used per column, its basis and proof, conflicts (R2 +
 * R4, decision 38). Empty today; `datesResultFields` turns it into fields of the tool's result.
 */
export interface DatesReport {}

/**
 * The dates of one table, for one pass over its rows. The hook of the dates area:
 * - `observe` sees every row of the table, before filters, to count the proof of each column's order;
 * - `groupKey` gives the key a row is grouped under by a part of a date;
 * - `compare` orders a cell against a filter's value as dates, or says it does not;
 * - `extreme` gives the text a `min` or `max` of dates compares;
 * - `rescan` asks for one more pass, once, when the orders found differ from those the pass used;
 * - `report` says what the result tells.
 * Today it does what 0.99.14 did: ISO dates only, compared as text, and never a second pass.
 * New in 0.99.15.
 */
export class TableDates {
  constructor(readonly settings: DateSettings, readonly previous?: TableDates) {}

  /** Sees a row of the table before its filters (and its total rows too). */
  observe(_row: TableRow): void {}

  /** The value a cell is grouped under for a part of its date: the cell itself when it is not an ISO date. */
  groupKey(cell: string, part: DatePart, _column: number): string {
    const date = ISO_DATE.exec(cell.trim());
    if (!date) return cell;
    return part === "year" ? date[1]! : part === "month" ? `${date[1]}-${date[2]}` : `${date[1]}-${date[2]}-${date[3]}`;
  }

  /**
   * The order of a cell against a filter's value as dates (-1, 0 or 1), or undefined to compare
   * them as numbers or text. Today undefined: ISO dates compare as text, which orders them.
   */
  compare(_cell: string, _value: string, _column: number): number | undefined {
    return undefined;
  }

  /** The text a `min` or `max` of dates compares for a cell that is not a number, or undefined when it is no date. */
  extreme(raw: string, _column: number): string | undefined {
    const text = raw.trim();
    return ISO_DATE.test(text) ? text : undefined;
  }

  /** True when the rows must be read once more, with the orders this pass found. Never today. */
  rescan(): boolean {
    return false;
  }

  /** What the result says of the dates, or undefined when there is nothing to say. */
  report(): DatesReport | undefined {
    return undefined;
  }
}

/** The fields of the tool's result that say how the dates of the table were read (`TableDates.report`). None today. */
export function datesResultFields(_report: DatesReport | undefined): Record<string, unknown> {
  return {};
}
