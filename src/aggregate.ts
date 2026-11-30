import type { DocumentSource } from "./search.js";
import { columnLetter, columnOf, type ColumnRef } from "./table-columns.js";
import { dateSettingsOf, TableDates, type DateOrder, type DatesReport } from "./table-dates.js";
import { matchesFilter, resolveFilters, type Filter, type FilterOp, type FilterRequest } from "./table-filters.js";
import { continuationCut, tableJoinsFor, withoutContinuation, type JoinsReport } from "./table-joins.js";
import { MetricNumbers, NumberSum, parseNumber, tidy, valueKey, type NumbersReport } from "./table-numbers.js";
import { filledCells, hasNumber, joinHeaderRows, readTableRows, tableKindOf, unreadSheetError, VisibleRows, withVisibleRows, type RowsReport, type TableRow } from "./table-rows.js";
import { ExtremeLines, TopRows, type TopRowsReport } from "./table-top-rows.js";
import { createTotalsClassifier, type TotalsClassifier, type TotalsReport } from "./table-totals.js";

/**
 * `aggregate_table`: counts, sums, averages, minimums and maximums over the rows of one table of a
 * document, with filters and groups, exactly, without code and without the model reading the rows.
 * A model that adds up 50,000 rows by reading them needs hundreds of calls and gets it wrong; this
 * reads them once. Every group says the lines of its first rows, so an answer can cite them.
 *
 * The tables it reads:
 * - a CSV or TSV file (format "csv"): the whole file, its first line the header; the separator is
 *   found from the first lines (comma, semicolon, tab or "|"), and quoted fields may hold separators,
 *   quotes and line breaks;
 * - a sheet of an Excel workbook (format "xlsx"), as the XLSX extractor writes it: `## Sheet 2:
 *   name`, `Columns: …`, then `Row 7: | a | b |` lines; its first row is the header unless every
 *   value of it is a number, and then the columns are named by their letters;
 * - any run of `| cell | cell |` lines in another document: the tables of DOCX, PPTX, PDF, HTML and
 *   Markdown files, numbered in the order of the file. A Markdown separator row (`|---|`) is skipped.
 *
 * Since 0.99.15 this file is the orchestrator, and the parts are files of their own, each the hook
 * of one area of 0.99.15: the rows (src/table-rows.ts), the numbers (src/table-numbers.ts), the
 * dates (src/table-dates.ts), total rows (src/table-totals.ts), PDF tables joined across pages
 * (src/table-joins.ts), the filters (src/table-filters.ts) and the columns (src/table-columns.ts).
 * The fields of the tool's result are built in src/table-result.ts.
 */

// Kept here for the importers of 0.99.14.
export { parseNumber } from "./table-numbers.js";
export { csvSeparator, pipeCells } from "./table-rows.js";
export { FILTER_OPS, type FilterOp } from "./table-filters.js";
export type { DatePart, DateOrder } from "./table-dates.js";

/** The most groups counted one by one; rows of further groups are counted together. */
export const MAX_AGGREGATE_GROUPS = 10_000;
/** The most groups shown in a result. */
export const MAX_SHOWN_GROUPS = 200;
/** Distinct values `count_distinct` holds, across all groups: past it, values are no longer told apart. */
export const MAX_DISTINCT_VALUES = 1_000_000;
/** The most rows `show_rows` may list (TOOLS-5). New in 0.99.15. */
export const MAX_SHOW_ROWS = 50;
/** Lines of the first rows kept for each group, to cite. */
const CITED_LINES = 3;

export type AggregateOp = "count" | "sum" | "avg" | "min" | "max" | "count_distinct";
export const AGGREGATE_OPS: readonly AggregateOp[] = ["count", "sum", "avg", "min", "max", "count_distinct"];

export type AggregateRequest = {
  /** Which table: a sheet's name or number for a workbook, a table's number for other documents. Defaults to the first. */
  table?: string | number;
  filters?: FilterRequest[];
  /** Up to 3 columns; each may end in ":year", ":month" or ":day" for a column of dates. */
  groupBy?: string[];
  /** "count", or an op and a column: "sum:Revenue", "avg:Price", "count_distinct:Customer". Defaults to ["count"]. */
  metrics?: string[];
  /** "metric" (the default): the largest value of the first metric first; "key": by the groups' values, in order. */
  orderBy?: "metric" | "key";
  /**
   * How many rows at the top of the table are its header: 0 when it has none (columns are named by
   * their letters in a workbook, "Column 1"… elsewhere), up to 5. Unset: one for a CSV file; for a
   * sheet or a `| cell |` table it is found (see `aggregateTable`).
   */
  headerRows?: number;
  /** Groups shown, at most. Defaults to 50. */
  limit?: number;
  /** `include_total_rows`: keep total rows in the metrics (TOOLS-1). Accepted since 0.99.15; read by the totals area. */
  includeTotalRows?: boolean;
  /** `show_rows`: list the top rows of the first metric, 1 to `MAX_SHOW_ROWS` (TOOLS-5); 0 lists none. New in 0.99.15. */
  showRows?: number;
  /** `join_pages`: false reads a PDF table page by page, not joined across pages (TOOLS-7). Accepted since 0.99.15. */
  joinPages?: boolean;
  /** `date_order`: the order of day and month, given on an explicit clue (TOOLS-2, decision 35). Accepted since 0.99.15. */
  dateOrder?: DateOrder;
};

/**
 * What a call of `aggregate_table` knows besides its request: the library's fallback order of a
 * date column with no proof (`LargeFilesOptions.dateOrder`). New in 0.99.15.
 */
export type AggregateContext = { dateOrder?: DateOrder };

export type AggregateGroup = {
  /** The value of each group-by column, as the first row of the group writes it. */
  key: Record<string, string>;
  count: number;
  /** Each metric by its name ("sum:Revenue"). Null when no row of the group had a number in its column. */
  values: Record<string, number | string | null>;
  /** The lines of the group's first rows. */
  lines: number[];
  /** For a workbook, the Excel rows of those lines, in the same order ("Row 7:" is 7). New in 0.99.17. */
  sheetRows?: number[];
  /** For each `min` and `max` metric, the lines of the rows that hold its value, every tied row up to 5 (TOOLS-5). New in 0.99.15. */
  extremes?: Record<string, number[]>;
};

export type AggregateResult = {
  /** Which table was read: "Sheet 2: Sales", "table 3 of 5", "the CSV file". */
  table: string;
  /** How many tables the document has: sheets, or `| cell |` tables. */
  tables: number;
  columns: string[];
  headerLine: number;
  rowsRead: number;
  rowsMatched: number;
  groups: AggregateGroup[];
  totalGroups: number;
  /** Rows of groups past `MAX_AGGREGATE_GROUPS`. */
  otherRows: number;
  /** The rows taken for the header, and a title row above them that was left out. */
  headerRows: number;
  title?: string;
  /** Rows the same as the header, found again inside the table (a header a PDF repeats on each page): left out. */
  repeatedHeaders: number;
  /** Rows with another number of cells than the header: read, and counted here, as a sign of a table read wrong. */
  irregularRows: number;
  /** True when `count_distinct` reached `MAX_DISTINCT_VALUES`: its counts are lower bounds. */
  distinctCapped: boolean;
  /** For each numeric metric, how many matched rows had a value in its column that is not a number (left out). */
  notNumbers: Record<string, number>;
  /** The filters whose value named a column: each row's cell of `column` was compared with its cell of `with` (since 0.10.0). */
  compared?: Array<{ column: string; op: FilterOp; with: string }>;
  /** What the areas of 0.99.15 report, each only when it has something to say (src/table-*.ts). */
  totals?: TotalsReport;
  /** `show_rows`: the top rows by the first metric (TOOLS-5). */
  top?: TopRowsReport;
  dates?: DatesReport;
  numbers?: NumbersReport;
  joins?: JoinsReport;
  rows?: RowsReport;
};

type Metric = { name: string; op: AggregateOp; column?: ColumnRef };
type GroupState = { key: Record<string, string>; count: number; sums: NumberSum[]; minimums: Array<number | string | undefined>; maximums: Array<number | string | undefined>; extremes: Array<ExtremeLines | undefined>; distinct: Array<Set<string> | undefined>; lines: number[]; sheetRows: number[] };

/**
 * Reads the rows of one table and aggregates them. Throws an error the model can act on: no table,
 * a table that does not exist, an unknown column or operation. The rows are read once, or twice
 * when the dates of the first pass ask for it (`TableDates.rescan`, at most once).
 */
export async function aggregateTable(source: DocumentSource, request: AggregateRequest, signal?: AbortSignal, context: AggregateContext = {}): Promise<AggregateResult> {
  if ((request.groupBy?.length ?? 0) > 3) throw new Error("group_by takes at most 3 columns.");
  const result = await aggregateRead(source, request, signal, context);
  // A PDF table joined to the next page on its column types alone, read without groups: read again
  // up to that page, so the result can say both (TOOLS-7, decision 8).
  const until = continuationCut(result.joins, request.groupBy);
  if (until === undefined) return result;
  const alone = await aggregateRead(source, request, signal, context, until);
  return { ...result, joins: withoutContinuation(result.joins!, alone, until) };
}

/** The rows read once, or twice when the dates of the first pass ask for it. `until`: see `tableJoinsFor`. */
async function aggregateRead(source: DocumentSource, request: AggregateRequest, signal: AbortSignal | undefined, context: AggregateContext, until?: number): Promise<AggregateResult> {
  const settings = dateSettingsOf(source.meta, request.dateOrder, context.dateOrder);
  const first = new TableDates(settings);
  const result = await aggregatePass(source, request, first, signal, until);
  if (!first.rescan()) return result;
  return aggregatePass(source, request, new TableDates(settings, first), signal, until);
}

/** One pass over the rows of the table a request names. */
async function aggregatePass(source: DocumentSource, request: AggregateRequest, dates: TableDates, signal: AbortSignal | undefined, until?: number): Promise<AggregateResult> {
  const kind = tableKindOf(source.meta.format);
  const wantedTable = request.table;
  const metricsGiven = request.metrics && request.metrics.length > 0 ? request.metrics : ["count"];
  const limit = Math.min(MAX_SHOWN_GROUPS, Math.max(1, Math.trunc(request.limit ?? 50)));
  /** `header_rows` as given, from 0 to 5; a value that is not a number counts as 0. */
  const givenHeaderRows = request.headerRows === undefined ? undefined : Math.min(5, Math.max(0, Math.trunc(request.headerRows) || 0));
  const numbers = new MetricNumbers(source.meta);
  const joins = tableJoinsFor(source.meta, request.joinPages, until);

  // The table being read: its header, and what the request resolved against it.
  let header: string[] | undefined;
  let headerLine = 0;
  let letters = false;
  let filters: Filter[] = [];
  let groupColumns: ColumnRef[] = [];
  let metrics: Metric[] = [];
  let totals: TotalsClassifier | undefined;
  /** The metrics of the rows matched that Excel shows (TXT-5). */
  let visible: VisibleRows | undefined;
  let top: TopRows | undefined;
  let topInOrder = false;
  const groups = new Map<string, GroupState>();
  let rowsRead = 0;
  let rowsMatched = 0;
  let otherRows = 0;
  // The first rows of the chosen table, held until its header is known.
  const pending: TableRow[] = [];
  let headerCount = 0;
  let title: string | undefined;
  let lastHeaderKey: string | undefined;
  /** Every row of a header of two rows or three: repeated in order on each page of a PDF, none of them is a row (since 0.99.15's review). */
  let headerKeys: Set<string> | undefined;
  let repeatedHeaders = 0;
  let irregularRows = 0;
  let distinctValues = 0;
  let distinctCapped = false;
  let notNumbers: number[] = [];

  const resolve = (row: string[]) => {
    header = row.map((cell, index) => cell || (letters ? columnLetter(index + 1) : `Column ${index + 1}`));
    const columns = header;
    filters = resolveFilters(columns, request.filters ?? []);
    groupColumns = (request.groupBy ?? []).map((name) => columnOf(columns, String(name)));
    metrics = metricsGiven.map((given) => {
      const text = String(given).trim();
      const [rawOp, ...rest] = text.split(":");
      const op = (rawOp ?? "").trim().toLowerCase() as AggregateOp;
      if (!AGGREGATE_OPS.includes(op)) throw new Error(`A metric must be "count", or one of ${AGGREGATE_OPS.filter((name) => name !== "count").map((name) => `"${name}:<column>"`).join(", ")}.`);
      const columnName = rest.join(":").trim();
      if (op === "count") return { name: "count", op };
      if (!columnName) throw new Error(`The metric "${op}" needs a column: "${op}:<column>".`);
      const column = columnOf(columns, columnName);
      return { name: `${op}:${column.name}`, op, column };
    });
    notNumbers = metrics.map(() => 0);
    visible = new VisibleRows(metrics);
    // What the request does with columns that may hold dates (TOOLS-2).
    dates.start({
      header: columns,
      filters: filters.map((filter) => ({ column: filter.column.index, op: filter.op, value: filter.value, ...(filter.against ? { against: filter.against.index } : {}) })),
      parts: groupColumns.flatMap((column) => (column.datePart ? [column.index] : [])),
      extremes: metrics.flatMap((metric) => ((metric.op === "min" || metric.op === "max") && metric.column ? [metric.column.index] : [])),
      keyed: request.orderBy === "key" ? groupColumns.flatMap((column) => (column.datePart ? [] : [column.index])) : [],
    });
    if (request.showRows) {
      const first = metrics[0]!;
      const ranked = first.column && (first.op === "sum" || first.op === "avg" || first.op === "min" || first.op === "max");
      top = new TopRows(request.showRows, ranked ? first.name : "the order of the table", ranked ? (first.op === "min" ? "min" : "max") : "table", columns);
      topInOrder = !ranked;
    }
    totals = createTotalsClassifier({
      meta: source.meta,
      kind,
      header: columns,
      metricColumns: metrics.flatMap((metric) => (metric.column ? [metric.column.index] : [])),
      sumColumns: metrics.flatMap((metric) => (metric.column && metric.op === "sum" ? [metric.column.index] : [])),
      groupColumns: groupColumns.map((column) => column.index),
      includeTotalRows: request.includeTotalRows === true,
      passes: (entry) => filters.every((filter) => matchesFilter(entry.cells, filter, dates)),
      filtered: filters.length > 0,
    });
  };

  // The line of the row being filtered, for the cells a filter could not compare (the numbers area).
  let filteredLine = 0;
  const notComparable = (filter: Filter, value: string, kind?: "date") => numbers.notComparable(filter.column.name, value, filteredLine, kind);

  const groupValue = (cell: string, column: ColumnRef): string => (column.datePart ? dates.groupKey(cell, column.datePart, column.index) : cell);

  /**
   * Decides the header from the first rows of the table, and reads the rest as data:
   * - a first row with one value over a table of more (a title, "Sales 2026") is left out;
   * - a CSV file has one header row;
   * - a sheet or a `| cell |` table has as header the rows above its first row with a number, up
   *   to 3 (a header of two rows: "Q1" over "January | February"); a first row with numbers means
   *   no header. The header rows are joined column by column with " / ", a header cell left empty
   *   by a merged cell taking the one to its left.
   * `header_rows` says how many rows the header has, below a title row if there is one.
   */
  const decideHeader = () => {
    let start = 0;
    if (pending.length > 1 && filledCells(pending[0]!.cells) === 1 && filledCells(pending[1]!.cells) > 1) {
      title = pending[0]!.cells.find((cell) => cell.trim() !== "")!.trim();
      start = 1;
    }
    if (givenHeaderRows !== undefined) {
      headerCount = givenHeaderRows;
    } else if (kind === "csv") {
      headerCount = 1;
    } else {
      const firstData = pending.findIndex((entry, index) => index >= start && hasNumber(entry.cells, index === start));
      headerCount = firstData === -1 ? 1 : Math.min(3, firstData - start);
    }
    headerCount = Math.min(headerCount, pending.length - start);
    const rows = pending.slice(start, start + headerCount).map((entry) => entry.cells);
    if (rows.length === 0) {
      letters = kind === "sheets";
      resolve((pending[start]?.cells ?? []).map(() => ""));
    } else {
      headerLine = pending[start + headerCount - 1]!.line;
      lastHeaderKey = rows.at(-1)!.map(valueKey).join("\u0000");
      if (rows.length > 1) headerKeys = new Set(rows.map((cells) => cells.map(valueKey).join("\u0000")));
      resolve(joinHeaderRows(rows));
    }
    const rest = pending.splice(0).slice(start + headerCount);
    for (const entry of rest) addRow(entry);
  };

  const addRow = (entry: TableRow) => {
    const row = entry.cells;
    const line = entry.line;
    if (!header) {
      pending.push(entry);
      if (givenHeaderRows !== undefined) {
        // header_rows given: its rows are held, and one more, as a title row may be above them (it is
        // told by the row after it, so at least two rows are held). Decided at the first row of data,
        // or at the second row of a CSV file, a header of 3 rows was cut to the 2 rows held, and a
        // header of 2 rows below a title to 1.
        if (pending.length >= Math.max(2, givenHeaderRows + 1)) decideHeader();
        return;
      }
      // The header is known once a row of data is seen, or enough rows are held to say there is none.
      // A title row is told by the row after it, so at least two rows of a CSV file are held, and a
      // first row with one value is held until the next row, also when that value is a number. The
      // row below a title is the first row of the header, where a year is a name (`decideHeader`).
      const belowTitle = pending.length === 2 && filledCells(pending[0]!.cells) === 1 && filledCells(row) > 1;
      if ((kind !== "csv" && hasNumber(row, pending.length === 1 || belowTitle)) || kind === "csv" || pending.length >= 20) {
        if (pending.length < 2 && (kind === "csv" || filledCells(row) === 1)) return;
        decideHeader();
      }
      return;
    }
    // A header repeated inside the table (on each page of a PDF) is not a row.
    if (lastHeaderKey !== undefined && (row.map(valueKey).join("\u0000") === lastHeaderKey || headerKeys?.has(row.map(valueKey).join("\u0000")))) {
      repeatedHeaders++;
      return;
    }
    // A value past the header's columns, or a CSV record of another length: the table is not as its header says.
    if (row.slice(header.length).some((cell) => cell !== "") || (kind === "csv" && row.length !== header.length)) irregularRows++;
    rowsRead++;
    joins?.counted(line);
    // Every row, before the filters: the proof of each date column's order, and total rows (TOOLS-2, TOOLS-1).
    dates.observe(entry);
    if (totals?.leavesOut(entry)) return;
    filteredLine = line;
    for (const filter of filters) {
      if (!matchesFilter(row, filter, dates, notComparable)) return;
    }
    rowsMatched++;
    visible?.matched(entry.hidden === true);
    const cell = (column: ColumnRef) => row[column.index] ?? "";
    const values = groupColumns.map((column) => groupValue(cell(column), column));
    const key = values.map(valueKey).join("\u0000");
    let group = groups.get(key);
    if (!group) {
      if (groups.size >= MAX_AGGREGATE_GROUPS) {
        otherRows++;
        return;
      }
      group = {
        key: Object.fromEntries(groupColumns.map((column, index) => [column.datePart ? `${column.name}:${column.datePart}` : column.name, values[index]!])),
        count: 0,
        sums: metrics.map(() => new NumberSum()),
        minimums: metrics.map(() => undefined),
        maximums: metrics.map(() => undefined),
        extremes: metrics.map((metric) => (metric.op === "min" || metric.op === "max" ? new ExtremeLines() : undefined)),
        distinct: metrics.map((metric) => (metric.op === "count_distinct" ? new Set<string>() : undefined)),
        lines: [],
        sheetRows: [],
      };
      groups.set(key, group);
    }
    group.count++;
    if (group.lines.length < CITED_LINES) {
      group.lines.push(line);
      if (entry.sheetRow !== undefined) group.sheetRows.push(entry.sheetRow);
    }
    if (topInOrder) top!.offer(row, line, undefined);
    metrics.forEach((metric, index) => {
      if (!metric.column) return;
      const raw = cell(metric.column);
      if (metric.op === "count_distinct") {
        const distinct = group!.distinct[index]!;
        if (!raw.trim()) return;
        const value = valueKey(raw);
        if (distinct.has(value)) return;
        // Bounded across every group: 10,000 groups of 10,000 values each would be 100 million strings.
        if (distinctValues >= MAX_DISTINCT_VALUES) {
          distinctCapped = true;
          return;
        }
        distinct.add(value);
        distinctValues++;
        return;
      }
      if (!raw.trim()) return;
      const number = numbers.read(raw, line, metric.column.index, metric.name, metric.op, key);
      // Left out and reported by the numbers area: a number stored as text, a cached zero.
      if (number === null) return;
      if (number === undefined) {
        // min and max of dates (or of any text) compare as text; sums and averages need numbers.
        const text = metric.op === "min" || metric.op === "max" ? dates.extreme(raw, metric.column.index) : undefined;
        if (text !== undefined) {
          const current = metric.op === "min" ? group!.minimums[index] : group!.maximums[index];
          const replaced = current === undefined || (typeof current === "string" && (metric.op === "min" ? text < current : text > current));
          if (replaced) {
            if (metric.op === "min") group!.minimums[index] = text;
            else group!.maximums[index] = text;
          }
          if (!entry.hidden) visible?.text(index, text);
          // The row that holds the extreme is kept, to cite (TOOLS-5).
          group!.extremes[index]?.note(line, replaced, text === current);
          if (index === 0) top?.offer(row, line, text);
          return;
        }
        notNumbers[index]!++;
        numbers.notNumber(metric.name, raw, line, metric.column.index);
        return;
      }
      group!.sums[index]!.add(number, raw);
      if (!entry.hidden) visible?.number(index, number, raw);
      const minimum = group!.minimums[index];
      const maximum = group!.maximums[index];
      const lower = minimum === undefined || (typeof minimum === "number" && number < minimum);
      const higher = maximum === undefined || (typeof maximum === "number" && number > maximum);
      if (lower) group!.minimums[index] = number;
      if (higher) group!.maximums[index] = number;
      // The row that holds the extreme is kept, to cite (TOOLS-5).
      if (metric.op === "min") group!.extremes[index]!.note(line, lower, number === minimum);
      else if (metric.op === "max") group!.extremes[index]!.note(line, higher, number === maximum);
      if (index === 0) top?.offer(row, line, number);
    });
  };

  // Every table is gone through, to count them; only the one asked for is read. The table chosen
  // that ended before its header was decided (it has fewer rows than are held for it) is decided
  // from the rows it has, so that no row of a later table is taken for one of its own.
  const read = await readTableRows(source, wantedTable, {
    open: () => !header,
    row: addRow,
    end: () => {
      if (!header && pending.length > 0) decideHeader();
    },
  }, { joins, elsewhere: dates.fileHook(request, kind) }, signal);
  const tableNumber = read.tables;
  // A table that ended before its header was decided (no row of data, fewer than 20 rows).
  if (!header && pending.length > 0) decideHeader();
  if (!header) {
    // A sheet the file was cut before (TXT-6) says so.
    const unread = unreadSheetError(read, source.meta);
    if (unread) throw unread;
    if (tableNumber === 0) throw new Error("This file has no table to aggregate: aggregate_table reads CSV and TSV files, Excel sheets, and tables written as | cell | cell | rows. Use search_document instead.");
    throw new Error(wantedTable !== undefined
      ? `No table ${JSON.stringify(String(wantedTable))} in this file: it has ${tableNumber} ${kind === "sheets" ? (tableNumber === 1 ? "sheet" : "sheets") : tableNumber === 1 ? "table" : "tables"}. Name a sheet or give a number from 1 to ${tableNumber}.`
      : "The table is empty.");
  }
  /** The lines of each `min` and `max` metric's rows (TOOLS-5), when any. */
  const extremesOf = (group: GroupState): Pick<AggregateGroup, "extremes"> => {
    const extremes = metrics.flatMap((metric, index) => (group.extremes[index]?.lines.length ? [[metric.name, group.extremes[index]!.lines] as const] : []));
    return extremes.length > 0 ? { extremes: Object.fromEntries(extremes) } : {};
  };
  const results: AggregateGroup[] = [...groups.values()].map((group) => ({
    key: group.key,
    count: group.count,
    values: Object.fromEntries(metrics.map((metric, index) => {
      if (metric.op === "count") return [metric.name, group.count];
      if (metric.op === "count_distinct") return [metric.name, group.distinct[index]!.size];
      if (metric.op === "sum") return [metric.name, group.sums[index]!.sum()];
      if (metric.op === "avg") return [metric.name, group.sums[index]!.average()];
      const extreme = metric.op === "min" ? group.minimums[index] : group.maximums[index];
      return [metric.name, extreme === undefined ? null : typeof extreme === "number" ? tidy(extreme) : extreme];
    })),
    lines: group.lines,
    ...(group.sheetRows.length === group.lines.length && group.lines.length > 0 ? { sheetRows: group.sheetRows } : {}),
    ...extremesOf(group),
  }));
  const firstMetric = metrics[0]!;
  const valueOf = (group: AggregateGroup) => {
    const value = group.values[firstMetric.name];
    return typeof value === "number" ? value : Number.NEGATIVE_INFINITY;
  };
  if (request.orderBy === "key") {
    results.sort((left, right) => compareKeys(Object.values(left.key), Object.values(right.key), (value, index) => {
      const column = groupColumns[index];
      return column && !column.datePart ? dates.sortKey(value, column.index) : undefined;
    }));
  } else {
    results.sort((left, right) => valueOf(right) - valueOf(left) || (left.lines[0] ?? 0) - (right.lines[0] ?? 0));
  }
  // What the areas report, each only when it has something to say.
  const totalsReport = totals?.report();
  const datesReport = dates.report();
  const numbersReport = numbers.report();
  const joinsReport = joins?.report();
  const rowsReport = withVisibleRows(read.report, visible);
  return {
    table: kind === "pipes" ? `${read.title} of ${tableNumber}` : read.title,
    tables: tableNumber,
    columns: header,
    headerLine,
    rowsRead,
    rowsMatched,
    groups: results.slice(0, limit),
    totalGroups: groups.size,
    otherRows,
    headerRows: headerCount,
    ...(title !== undefined ? { title } : {}),
    repeatedHeaders,
    irregularRows,
    distinctCapped,
    notNumbers: Object.fromEntries(metrics.flatMap((metric, index) => (notNumbers[index]! > 0 && (metric.op === "sum" || metric.op === "avg" || metric.op === "min" || metric.op === "max") ? [[metric.name, notNumbers[index]!]] : []))),
    ...(filters.some((filter) => filter.against) ? { compared: filters.flatMap((filter) => (filter.against ? [{ column: filter.column.name, op: filter.op, with: filter.against.name }] : [])) } : {}),
    ...(totalsReport ? { totals: totalsReport } : {}),
    ...(top ? { top: top.report() } : {}),
    ...(datesReport ? { dates: datesReport } : {}),
    ...(numbersReport ? { numbers: numbersReport } : {}),
    ...(joinsReport ? { joins: joinsReport } : {}),
    ...(rowsReport ? { rows: rowsReport } : {}),
  };
}

/**
 * Group keys in order: dates in time order (`dateKey`, the ISO text of a key that is a date, since
 * 0.99.15), numbers as numbers, the rest as text.
 */
function compareKeys(left: string[], right: string[], dateKey?: (value: string, index: number) => string | undefined): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const a = left[index] ?? "";
    const b = right[index] ?? "";
    const dateA = dateKey?.(a, index);
    const dateB = dateA === undefined ? undefined : dateKey?.(b, index);
    if (dateA !== undefined && dateB !== undefined) {
      if (dateA !== dateB) return dateA < dateB ? -1 : 1;
      continue;
    }
    const x = parseNumber(a);
    const y = parseNumber(b);
    const order = x !== undefined && y !== undefined ? x - y : valueKey(a) < valueKey(b) ? -1 : valueKey(a) > valueKey(b) ? 1 : 0;
    if (order !== 0) return order;
  }
  return 0;
}
