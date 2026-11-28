// Total and subtotal rows of a table (TOOLS-1, decision 38's classifier D″), as `aggregate_table`
// reads them: a row of סה"כ, "Total" or "Grand Total" that sums the rows above it is left out of
// the metrics by default, with `include_total_rows` to keep it. This file is the hook the totals
// area fills; it is inert in 0.99.15's foundation, and every row is kept. New in 0.99.15.
import type { DocumentMeta } from "./types.js";
import type { TableKind, TableRow } from "./table-rows.js";

/** What the totals classifier of one table is given once its header is known. */
export type TotalsInput = {
  meta: DocumentMeta;
  kind: TableKind;
  /** The names of the table's columns. */
  header: readonly string[];
  /** The columns of the numeric metrics asked for (`sum`, `avg`, `min`, `max`), by index from 0. */
  metricColumns: readonly number[];
  /** The columns grouped by, by index from 0. */
  groupColumns: readonly number[];
  /** `include_total_rows`: true keeps total rows in the metrics, and still reports them. */
  includeTotalRows: boolean;
};

/** What the result says of total rows: those left out, possible ones, the printed total check. Empty today. */
export interface TotalsReport {}

/**
 * The classifier of one table's total rows. `leavesOut` is called on every row after the header,
 * in order, before the filters (a total row is a total of the table, not of the rows a filter
 * keeps), and after the row is counted in `rows_read`, whose meaning does not change. True leaves
 * the row out of the metrics and of `rows_matched`.
 */
export type TotalsClassifier = {
  leavesOut(row: TableRow): boolean;
  report(): TotalsReport | undefined;
};

/** The classifier of a table's total rows. Today it keeps every row and reports nothing, as 0.99.14 did. */
export function createTotalsClassifier(_input: TotalsInput): TotalsClassifier {
  return { leavesOut: () => false, report: () => undefined };
}

/** The fields of the tool's result that say which rows were taken for totals. None today. */
export function totalsResultFields(_report: TotalsReport | undefined): Record<string, unknown> {
  return {};
}
