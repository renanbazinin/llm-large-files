// The tables of a document at a glance, new in 0.99.15:
// - `get_document_overview` lists each table with its header and its number of rows, the tables of
//   DOCX, PDF and other documents too (TOOLS-10), read from the stored text when it is called;
// - the card of a CSV file or a workbook gives a profile of each table (S10): its rows, and for
//   each column its type, how many values it has, its smallest and largest, and its commonest
//   values. The profile is made once, at upload, and kept in `DocumentMeta.tableProfile`.
// Both read the tables with the reader `aggregate_table` reads its one with (`TableLines`,
// src/table-rows.ts), and decide each header by its rule (`headerRowsOf`). Both hold text of the
// document (column names, values): they reach the model and, like the outline, an event only with
// `eventResults: true` (principle 9). A card skips `onToolResult` (decision 14).
import type { TimeSlicer } from "./pause.js";
import { scanSource, type DocumentSource } from "./search.js";
import { headerSplit, type HeaderRow } from "./search-sections.js";
import { columnLetter } from "./table-columns.js";
import { ISO_DATE } from "./table-dates.js";
import { parseNumber, tidy } from "./table-numbers.js";
import { cellLookup } from "./meta-fields.js";
import { tableJoinsFor } from "./table-joins.js";
import { createTotalsClassifier, type TotalsClassifier } from "./table-totals.js";
import { valueKey } from "./table-numbers.js";
import { joinHeaderRows, TableLines, tableKindOf, type TableKind } from "./table-rows.js";
import { sliceWhole } from "./text.js";
import type { DocumentFormat, DocumentMeta, TableProfile } from "./types.js";

/** The rows held to decide a table's header, as `aggregate_table` holds them. */
const HEADER_ROWS_HELD = 20;
/** Tables and columns a profile describes, at most; the others are counted. */
export const MAX_PROFILE_TABLES = 10;
export const MAX_PROFILE_COLUMNS = 12;
/** Columns of a table whose cells are read for a profile, at most: those past it are counted only. */
const MAX_TRACKED_COLUMNS = 32;
/** Distinct values told apart in a column: past it, the column has "more than" this many, and no commonest values. */
const MAX_DISTINCT = 1_000;
/** Commonest values kept for a column: all of them when it has at most `ALL_VALUES`, else `TOP_VALUES`. */
const TOP_VALUES = 3;
const ALL_VALUES = 5;
/** A value or a column name of a profile is cut to this many characters, and a table name to twice as many. */
export const MAX_PROFILE_TEXT = 32;
export const MAX_PROFILE_TABLE_NAME = MAX_PROFILE_TEXT * 2;
/** Tables an overview lists, at most. */
const MAX_OVERVIEW_TABLES = 50;
/** A header an overview gives is cut to this many characters. */
const MAX_OVERVIEW_HEADER = 300;

/** A table met while the text is read: where it is, its first rows (for its header), and its rows. */
type WalkedTable = { index: number; title: string; first: number; last: number; held: HeaderRow[]; rows: number; header?: HeaderRow[]; headerKeys?: Set<string>; leftOut?: number };

/**
 * The tables of a document's stored text, each with its bounds, its header and its rows below it.
 * The lines are read by `TableLines` (src/table-rows.ts), the reader `aggregate_table` reads its
 * one table with, so a table starts and ends and a row is cut into cells in one place for all
 * three: lines split at 2,000 characters are joined first (`meta`), a PDF table joined across
 * pages goes on over the lines between its parts, and a table of a PDF is split where its header
 * is written again after a label row or a gap. Here every table is taken, and its header is
 * decided by `aggregate_table`'s rule (`headerSplit`): `onRow` gets each row below the header,
 * once the header is decided, and a header repeated inside a table is no row.
 */
class TableWalker {
  readonly tables: WalkedTable[] = [];
  private current?: WalkedTable;
  private readonly lines: TableLines;

  /** `onRow` gets each row with its line, and returns false for a row it leaves out (a total row): not counted in `rows`. */
  constructor(private readonly kind: TableKind, private readonly onRow?: (table: WalkedTable, cells: string[], line: number) => boolean, meta?: DocumentMeta) {
    this.lines = new TableLines(kind, meta, {
      start: (table) => {
        this.close();
        this.current = { index: this.tables.length, title: table.title, first: table.line, last: table.line, held: [], rows: 0 };
        this.tables.push(this.current);
        return true;
      },
      row: (row, to) => this.row(row.cells, row.line, to),
      end: () => this.close(),
    }, { joins: meta && kind === "pipes" ? tableJoinsFor(meta, undefined) : undefined });
  }

  line(text: string, line: number): void {
    this.lines.push(text, line);
  }

  end(): void {
    this.lines.end();
    this.close();
  }

  /** The header of the table read, decided from the rows held, and those rows below it given as rows. */
  private decide(table: WalkedTable): void {
    const { header, dataFrom } = headerSplit(table.held, this.kind);
    table.header = header;
    // Every row of the header: a header of two rows or three is repeated in order, and none of them is a row.
    if (header.length > 0) table.headerKeys = new Set(header.map((row) => row.cells.map(valueKey).join("\u0000")));
    for (const row of table.held.slice(dataFrom)) this.data(table, row.cells, row.line);
    table.held = [];
  }

  private close(): void {
    const table = this.current;
    if (table && !table.header) this.decide(table);
    this.current = undefined;
  }

  /** A row of the table read, at `line`; `to`, the last line of a CSV record written on several. */
  private row(cells: string[], line: number, to = line): void {
    const table = this.current;
    if (!table) return;
    table.last = to;
    if (table.header) {
      this.data(table, cells, line);
      return;
    }
    table.held.push({ cells, line });
    if (table.held.length >= HEADER_ROWS_HELD) this.decide(table);
  }

  private data(table: WalkedTable, cells: string[], line: number): void {
    // A header repeated inside the table (on each page of a PDF) is not a row, as aggregate_table reads it.
    if (table.headerKeys?.has(cells.map(valueKey).join("\u0000"))) return;
    if (this.onRow && !this.onRow(table, cells, line)) {
      table.leftOut = (table.leftOut ?? 0) + 1;
      return;
    }
    table.rows++;
  }
}

/** The names of a table's columns, as `aggregate_table` names them: its header's, else a letter (a sheet) or "Column N". */
function columnNames(table: WalkedTable, kind: TableKind, width: number): string[] {
  const header = table.header && table.header.length > 0 ? joinHeaderRows(table.header.map((row) => row.cells)) : undefined;
  return Array.from({ length: width }, (_, index) => header?.[index] || (!header && kind === "sheets" ? columnLetter(index + 1) : `Column ${index + 1}`));
}

/** What one column's cells tell, as they are read. */
type ColumnStats = { filled: number; numbers: number; dates: number; storedAsText: number; maybeText: number; min?: number; max?: number; minDate?: string; maxDate?: string; values: Map<string, { shown: string; count: number }>; capped: boolean };

const newStats = (): ColumnStats => ({ filled: 0, numbers: 0, dates: 0, storedAsText: 0, maybeText: 0, values: new Map(), capped: false });

/** The currency a number may start with (as `parseNumber` reads it). */
const CURRENCY_START = /^(?:[$€£¥₪₹]|USD|EUR|GBP|ILS|NIS|ש"ח|ש״ח|שקל)/iu;

/** A cell of a column of dates: ISO (2026-03-14), or day, month and year with / . or - (14/03/2026). */
const DATE_CELL = /^(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?|\d{1,2}[./-]\d{1,2}[./-]\d{2,4})$/;

/** A cell that may be a number or a date: it starts with a digit, a sign, a bracket, a point, or a currency. */
function mayBeNumber(cell: string): boolean {
  const first = cell.charCodeAt(0);
  if ((first >= 48 && first <= 57) || first === 43 || first === 45 || first === 40 || first === 46 || first === 0x2212) return true;
  return "$€£¥₪₹UuEeGgIiNnש".includes(cell[0]!) && CURRENCY_START.test(cell);
}

/**
 * A cell, trimmed and not empty, of a column. Its distinct values are told apart as written.
 * `maybeText`: the cell may be a number the workbook stores as text that its list does not name
 * (past the 4,096-entry cap, `CellLookup.mayBeUnlisted` for its line and column): a number is
 * counted as one, and as one that may be stored as text.
 */
function addCell(stats: ColumnStats, cell: string, maybeText = false): void {
  stats.filled++;
  if (!mayBeNumber(cell)) {
    // Text: no number or date to read.
  } else if (cell.length >= 6 && cell.length <= 19 && DATE_CELL.test(cell)) {
    stats.dates++;
    // Only ISO dates have an order as text; day-first and month-first ones are not compared here.
    if (ISO_DATE.test(cell)) {
      const day = cell.slice(0, 10);
      if (stats.minDate === undefined || day < stats.minDate) stats.minDate = day;
      if (stats.maxDate === undefined || day > stats.maxDate) stats.maxDate = day;
    }
  } else {
    const number = parseNumber(cell);
    if (number !== undefined) {
      stats.numbers++;
      if (maybeText) stats.maybeText++;
      if (stats.min === undefined || number < stats.min) stats.min = number;
      if (stats.max === undefined || number > stats.max) stats.max = number;
    }
  }
  addValue(stats, cell);
}

function addValue(stats: ColumnStats, cell: string): void {
  if (stats.capped) return;
  const known = stats.values.get(cell);
  if (known) known.count++;
  else if (stats.values.size >= MAX_DISTINCT) stats.capped = true;
  else stats.values.set(cell, { shown: sliceWhole(cell, MAX_PROFILE_TEXT), count: 1 });
}

/**
 * A cell of a number the workbook stores as text (`DocumentMeta.textNumberCells`): filled, a value,
 * and a number for the column's type, but out of its smallest and largest, as Excel's SUM leaves it
 * out. Counted apart, so the card says so (since 0.99.15's verification fixes).
 */
function addStoredAsText(stats: ColumnStats, cell: string): void {
  stats.filled++;
  stats.storedAsText++;
  addValue(stats, cell);
}

/** A column's profile from its cells: its type is that of 4 in 5 of its values, else "mixed". */
function columnProfile(name: string, stats: ColumnStats): TableProfile["tables"][number]["columns"][number] {
  const most = stats.filled * 0.8;
  const numbers = stats.numbers + stats.storedAsText;
  const type = numbers >= most ? "number" : stats.dates >= most ? "date" : numbers + stats.dates < stats.filled * 0.2 ? "text" : "mixed";
  const top = type === "text" && !stats.capped
    ? [...stats.values.values()].filter((value) => value.count > 1).sort((left, right) => right.count - left.count).slice(0, stats.values.size <= ALL_VALUES ? ALL_VALUES : TOP_VALUES).map((value): [string, number] => [value.shown, value.count])
    : [];
  return {
    name: sliceWhole(name, MAX_PROFILE_TEXT),
    type,
    filled: stats.filled,
    distinct: stats.values.size,
    ...(stats.capped ? { distinctCapped: true } : {}),
    // A column whose numbers may be stored as text unlisted has no range: it may hold them (verification fixes).
    ...(type === "number" && stats.min !== undefined && stats.maybeText === 0 ? { min: tidy(stats.min), max: tidy(stats.max!) } : {}),
    ...(type === "date" && stats.minDate !== undefined ? { min: stats.minDate, max: stats.maxDate! } : {}),
    ...(top.length > 0 ? { top } : {}),
    ...(stats.storedAsText > 0 ? { storedAsText: stats.storedAsText } : {}),
    ...(stats.maybeText > 0 ? { storedAsTextUnlisted: true as const } : {}),
  };
}

/**
 * The profile of the tables of a CSV file or a workbook, from its stored lines, for its card (S10):
 * each table's rows below its header, and for each of its first `MAX_PROFILE_COLUMNS` columns with
 * values, its type, filled cells, distinct values (told apart up to 1,000), smallest and largest
 * (numbers, ISO dates) and commonest values (text with fewer than 1,000 values). Undefined for
 * another format, or a file with no table. New in 0.99.15.
 */
export async function profileTables(lines: readonly string[], format: DocumentFormat, slicer?: TimeSlicer, meta?: DocumentMeta): Promise<TableProfile | undefined> {
  if (format !== "csv" && format !== "xlsx") return undefined;
  const kind = tableKindOf(format);
  const stats = new Map<WalkedTable, ColumnStats[]>();
  /** Columns past `MAX_TRACKED_COLUMNS` with a value, by table: counted, not profiled. */
  const further = new Map<WalkedTable, Set<number>>();
  // Read as aggregate_table reads them (since 0.99.15's review): total rows left out, and the cells
  // Excel's SUM leaves out (numbers stored as text, cached zeros of formulas never calculated).
  const textNumbers = meta ? cellLookup(meta.textNumberCells) : undefined;
  const formulaZeros = meta ? cellLookup(meta.formulaZeros) : undefined;
  const totals = new Map<WalkedTable, TotalsClassifier>();
  const walker = new TableWalker(kind, (table, cells, line) => {
    if (table.index >= MAX_PROFILE_TABLES) return true;
    if (meta) {
      let classifier = totals.get(table);
      if (!classifier) {
        const width = Math.max(cells.length, table.header?.length ? joinHeaderRows(table.header.map((row) => row.cells)).length : 0);
        classifier = createTotalsClassifier({ meta, kind, header: columnNames(table, kind, width), metricColumns: [], groupColumns: [], includeTotalRows: false });
        totals.set(table, classifier);
      }
      if (classifier.leavesOut({ cells, line })) return false;
    }
    let columns = stats.get(table);
    if (!columns) stats.set(table, (columns = []));
    for (let index = 0; index < cells.length; index++) {
      const cell = cells[index]!.trim();
      if (!cell) continue;
      if (index >= MAX_TRACKED_COLUMNS) {
        let wide = further.get(table);
        if (!wide) further.set(table, (wide = new Set()));
        wide.add(index);
        continue;
      }
      while (columns.length <= index) columns.push(newStats());
      if (formulaZeros?.has(line, index)) continue;
      // A number stored as text is a filled cell and a value, out of the range (Excel's SUM leaves it out).
      if (textNumbers?.has(line, index)) addStoredAsText(columns[index]!, cell);
      else addCell(columns[index]!, cell, textNumbers?.mayBeUnlisted(line, index) === true);
    }
    return true;
  }, meta);
  for (let index = 0; index < lines.length; index++) {
    walker.line(lines[index]!, index + 1);
    if (slicer && (index & 4095) === 4095) await slicer.maybePause();
  }
  walker.end();
  if (walker.tables.length === 0) return undefined;
  const tables = walker.tables.slice(0, MAX_PROFILE_TABLES).map((table) => {
    const columns = stats.get(table) ?? [];
    const width = Math.max(columns.length, table.header?.length ? joinHeaderRows(table.header.map((row) => row.cells)).length : 0);
    const names = columnNames(table, kind, width);
    const described = columns.flatMap((column, index) => (column.filled > 0 ? [{ index, column }] : []));
    return {
      table: sliceWhole(table.title, MAX_PROFILE_TABLE_NAME),
      rows: table.rows,
      columns: described.slice(0, MAX_PROFILE_COLUMNS).map(({ index, column }) => columnProfile(names[index]!, column)),
      ...(described.length + (further.get(table)?.size ?? 0) > MAX_PROFILE_COLUMNS ? { columnsNotProfiled: described.length + (further.get(table)?.size ?? 0) - MAX_PROFILE_COLUMNS } : {}),
      ...(table.leftOut ? { totalRowsLeftOut: table.leftOut } : {}),
    };
  });
  return { tables, ...(walker.tables.length > MAX_PROFILE_TABLES ? { tablesNotProfiled: walker.tables.length - MAX_PROFILE_TABLES } : {}) };
}

/** A count as the card writes it: 1,240. */
const formatCount = (count: number): string => count.toLocaleString("en-US");

/** A number of a profile as the card writes it: as the cells write it, without thousands separators. */
const shownNumber = (value: number | string): string => (typeof value === "number" ? String(value) : value);

/**
 * The lines of a card that give a profile (S10): a line for each table, its rows and its columns,
 * as in "Sales: 1,240 rows; Date (date, 2026-01-01 to 2026-03-31), Region (text, 4 values: North
 * ×412, South ×398), Amount (number, 12 to 48000)". A profile that is not of this shape gives none.
 */
export function profileLines(profile: TableProfile | undefined): string[] {
  if (!profile || !Array.isArray(profile.tables) || profile.tables.length === 0) return [];
  const out = ["Tables (each column: its type, how many different values, smallest to largest, commonest values):"];
  for (const table of profile.tables) {
    if (!table || !Array.isArray(table.columns)) return [];
    const columns = table.columns.map((column) => {
      const values = `${column.distinctCapped ? "over " : ""}${formatCount(column.distinct)} ${column.distinct === 1 && !column.distinctCapped ? "value" : "values"}`;
      const range = column.min !== undefined && column.max !== undefined ? `, ${shownNumber(column.min)} to ${shownNumber(column.max)}` : "";
      const top = column.top && column.top.length > 0 ? `: ${column.top.map(([value, count]) => `${value} ×${formatCount(count)}`).join(", ")}` : "";
      // Past the cap of the list, a count of numbers stored as text is a lower bound (verification fixes).
      const listed = typeof column.storedAsText === "number" && column.storedAsText > 0 ? column.storedAsText : 0;
      const text = column.storedAsTextUnlisted === true
        ? listed > 0 ? `, at least ${formatCount(listed)} ${listed === 1 ? "number" : "numbers"} stored as text` : ", some may be numbers stored as text"
        : listed > 0 ? `, ${formatCount(listed)} ${listed === 1 ? "number" : "numbers"} stored as text` : "";
      return `${column.name} (${column.type}, ${values}${range}${top}${text})`;
    });
    const more = table.columnsNotProfiled ? `, and ${table.columnsNotProfiled} more ${table.columnsNotProfiled === 1 ? "column" : "columns"}` : "";
    const leftOut = typeof table.totalRowsLeftOut === "number" && table.totalRowsLeftOut > 0 ? ` (and ${formatCount(table.totalRowsLeftOut)} total ${table.totalRowsLeftOut === 1 ? "row" : "rows"}, left out)` : "";
    out.push(`  ${table.table}: ${formatCount(table.rows)} ${table.rows === 1 ? "row" : "rows"}${leftOut}${columns.length > 0 ? `; ${columns.join(", ")}` : ""}${more}`);
  }
  if (profile.tablesNotProfiled) out.push(`  and ${profile.tablesNotProfiled} more ${profile.tablesNotProfiled === 1 ? "table" : "tables"}`);
  return out;
}

/** A table as `get_document_overview` lists it (TOOLS-10). */
export type OverviewTable = { table: string; lines: string; header?: string; rows: number };

/**
 * The tables of a document as `get_document_overview` lists them (TOOLS-10): the CSV file, each
 * sheet of a workbook, each `| cell |` table of another document (DOCX, PDF, PPTX, HTML, Markdown),
 * with its lines, its header's column names (left out when it has none) and its rows below the
 * header. Read from the stored text, once, when the overview is asked for. Undefined for a format
 * with no tables, or a document with none; `total` counts them all, past the 50 listed.
 */
export async function overviewTables(document: DocumentSource, signal?: AbortSignal): Promise<{ tables: OverviewTable[]; total: number } | undefined> {
  const format = document.meta.format;
  if (!["csv", "xlsx", "docx", "pptx", "pdf", "html", "markdown"].includes(format)) return undefined;
  const kind = tableKindOf(format);
  const walker = new TableWalker(kind, undefined, document.meta);
  await scanSource(document, (chunk) => {
    const count = chunk.lines.lineCount;
    for (let local = 1; local <= count; local++) walker.line(chunk.lines.line(local), chunk.firstLine + local - 1);
  }, signal);
  walker.end();
  if (walker.tables.length === 0) return undefined;
  const tables = walker.tables.slice(0, MAX_OVERVIEW_TABLES).map((table): OverviewTable => {
    const header = table.header && table.header.length > 0 ? joinHeaderRows(table.header.map((row) => row.cells)).join(" | ") : undefined;
    return {
      table: kind === "pipes" ? `${table.title} of ${walker.tables.length}` : table.title,
      lines: `${table.first}-${table.last}`,
      ...(header ? { header: header.length > MAX_OVERVIEW_HEADER ? `${sliceWhole(header, MAX_OVERVIEW_HEADER)}…` : header } : {}),
      rows: table.rows,
    };
  });
  return { tables, total: walker.tables.length };
}
