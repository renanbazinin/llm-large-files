// Two tables with the same columns, one right under the other, in one run of `| cell |` rows of a
// PDF (decision 39, new in 0.99.15). The layout pass writes two such tables of one PDF page as one
// run, the heading between them as a row ("| Debits |  |  |"); read as one table, they were summed
// together, the second header dropped as a header repeated on a page. Now a new table starts where
// a label row or a gap is followed by a repeated header:
// - a label row: exactly one filled cell, in any column ("| Debits |  |  |", or centered
//   "|  | Debits |  |"), its text no number, or a year from 1900 to 2100 (decisions 50 and 52),
//   gap or no gap. The new table starts at that row, which `aggregate_table` then takes for its
//   title;
// - a gap: a row the PDF extractor lists in `DocumentMeta.tableGaps`, a table row below a gap on its
//   page (src/pdf-layout.ts: a step from the row above at least twice the table's usual one, so one
//   blank row is a gap, or the first row of a table the layout pass found right under another one).
//   The repeated header itself may be the row below the gap, or the row right after it. A row of two
//   or more filled cells never starts a table (decision 52): below a gap (a Total row, a data row, a
//   heading with a year in another cell), it stays a row of the table above, and the new table
//   starts at the repeated header right under it;
// - a repeated header: a row equal (ignoring case and spaces) to a row of the header of the table
//   above, as its header is decided by default (`headerSplit`'s rule; `header_rows` changes no
//   table's number).
// A row held with no repeated header after it stays a row of its table (the sections of a P&L:
// Operating, Marketing), and a header repeated with neither before it is dropped as before (a
// header repeated at a page break). The header right after the lines between two parts of a table
// joined across pages (TOOLS-7) never starts one: the join decided that the table goes on.
// PDF only (decision 46): HTML, DOCX, Markdown and PPTX tables keep the boundaries their markup
// gives, so a report in sections (a "Region North" row, the header again, its rows) stays one table.
// `aggregate_table` (src/table-rows.ts) and `get_document_overview` (src/table-profile.ts) read the
// rows through this one class, made by `tableSplitterFor`, so that they number the tables the same.
import { parseNumber, valueKey } from "./table-numbers.js";
import { filledCells, hasNumber } from "./table-rows.js";
import type { DocumentMeta } from "./types.js";

/** The rows held to decide a table's header, as `aggregate_table` holds them. */
const HEADER_ROWS_HELD = 20;

/** What starts a new table: a label row followed by a repeated header, or a repeated header below a gap. */
export type SplitBy = "label_row" | "gap";

/** Where a new table starts in a run of rows: the stored line of its first row, and why. */
export type TableSplit = { line: number; by: SplitBy };

/** A `| cell |` row as the readers of tables give it: its cells, its stored line, and its text, trimmed. */
export type SplitRow = { cells: string[]; line: number; text: string };

/** Gets each row, in order, with the split when a new table starts at it. */
export type SplitEmit = (row: SplitRow, split?: TableSplit) => void;

const rowKey = (cells: readonly string[]) => cells.map(valueKey).join("\u0000");

/** A year a label row may hold (decision 50): four digits, from 1900 to 2100. */
const YEAR = /^(?:19\d\d|20\d\d|2100)$/;

/** A row with exactly one filled cell, in any column, which is no number or is a year: a heading or a section's name (decision 52). */
export function isLabelRow(cells: readonly string[]): boolean {
  if (cells.length < 2) return false;
  const filled = cells.map((cell) => cell.trim()).filter((cell) => cell !== "");
  if (filled.length !== 1) return false;
  const only = filled[0]!;
  return parseNumber(only) === undefined || YEAR.test(only);
}

/** The splitter of a document's `| cell |` tables: a PDF's only (decision 46). */
export const tableSplitterFor = (meta: Pick<DocumentMeta, "format" | "tableGaps"> | undefined): TableSplitter | undefined =>
  meta?.format === "pdf" ? new TableSplitter(meta) : undefined;

/**
 * Reads the rows of the `| cell |` tables of a document one run at a time (the rows between two
 * lines that are no row), and says at which row a new table starts (see the head of this file).
 * A label row is held until the row after it says whether it starts a table. A gap goes on to the
 * row right under the row below it, so a repeated header there starts a table too.
 */
export class TableSplitter {
  private readonly gaps: ReadonlySet<number> | undefined;
  /** The first rows of the table read, held until its header is decided. */
  private held: string[][] = [];
  /** The keys of the rows of the table's header, once decided (empty: it has none). */
  private keys: Set<string> | undefined;
  /** A label row held until the next row, and what it splits by. */
  private label: { row: SplitRow; by: SplitBy } | undefined;
  /** The row before was below a gap and started no table: a repeated header right under it starts one. */
  private belowGap = false;
  /** The rows before were the lines between two parts of a table joined across pages. */
  private bridged = false;

  constructor(meta?: Pick<DocumentMeta, "tableGaps">) {
    const listed = Array.isArray(meta?.tableGaps) ? meta.tableGaps.filter((line) => Number.isSafeInteger(line)) : [];
    this.gaps = listed.length > 0 ? new Set(listed) : undefined;
  }

  /** A row of the run. */
  push(row: SplitRow, emit: SplitEmit): void {
    const keys = this.keys;
    if (!keys) {
      this.held.push(row.cells);
      this.decide();
      emit(row);
      return;
    }
    const key = rowKey(row.cells);
    const label = this.label;
    if (label) {
      this.label = undefined;
      if (keys.has(key)) {
        this.restart([label.row.cells, row.cells]);
        emit(label.row, { line: label.row.line, by: label.by });
        emit(row);
        return;
      }
      emit(label.row);
    }
    const bridged = this.bridged;
    this.bridged = false;
    const belowGap = this.belowGap;
    this.belowGap = false;
    const gap = !bridged && this.gaps?.has(row.line) === true;
    if ((gap || belowGap) && keys.has(key)) {
      this.restart([row.cells]);
      emit(row, { line: row.line, by: "gap" });
      return;
    }
    if (!keys.has(key) && isLabelRow(row.cells)) {
      // A heading in its first cell splits by its own shape; one in another cell below a gap, by the gap (as before decision 52).
      this.label = { row, by: gap && row.cells[0]!.trim() === "" ? "gap" : "label_row" };
      return;
    }
    this.belowGap = gap;
    emit(row);
  }

  /** The lines between two parts of a table joined across pages were skipped: the table goes on. */
  bridge(emit: SplitEmit): void {
    this.flush(emit);
    this.bridged = true;
    this.belowGap = false;
  }

  /** The run ended (a line that is no row): a row held is given to the table it is in, and the next row starts a new run. */
  reset(emit: SplitEmit): void {
    this.flush(emit);
    this.held = [];
    this.keys = undefined;
    this.bridged = false;
    this.belowGap = false;
  }

  /** Gives a row held to the table it is in (at the end of a run or of the text). */
  flush(emit: SplitEmit): void {
    const label = this.label;
    this.label = undefined;
    if (label) emit(label.row);
  }

  private restart(rows: string[][]): void {
    this.held = rows;
    this.keys = undefined;
    this.decide();
  }

  /**
   * The header of the table, once its first row of data is held (or 20 rows), by the rule of
   * `headerSplit` (src/search-sections.ts): a title row left out, then the rows above the first row
   * with a number, up to 3.
   */
  private decide(): void {
    const rows = this.held;
    const start = rows.length > 1 && filledCells(rows[0]!) === 1 && filledCells(rows[1]!) > 1 ? 1 : 0;
    const firstData = rows.findIndex((cells, index) => index >= start && hasNumber(cells, index === start));
    if (firstData === -1 && rows.length < HEADER_ROWS_HELD) return;
    const count = firstData === -1 ? 1 : Math.min(3, firstData - start);
    this.keys = new Set(rows.slice(start, start + Math.max(0, count)).map(rowKey));
    this.held = [];
  }
}

/** The splits next to the table read: the one it starts at (`before`, with the table above), and the one it ends at (`after`, with the table below). */
export type SplitReport = { before?: TableSplit & { table: number }; after?: TableSplit & { table: number } };

const WHY: Record<SplitBy, (whose: string) => string> = {
  label_row: (whose) => `a row with text in one cell only, then ${whose} header again`,
  gap: (whose) => `${whose} header again, below a gap on the page`,
};

/**
 * The field of `aggregate_table`'s result that says the table read was split from the one above or
 * below it (decision 39): where, why, and the other table's number. It holds line and table numbers
 * and the library's words, never text of the file. None when the table read was not split.
 */
export function splitResultFields(report: SplitReport | undefined): Record<string, unknown> {
  const before = report?.before;
  const after = report?.after;
  if (!before && !after) return {};
  const notes: string[] = [];
  if (before) notes.push(`This table starts at line ${before.line} (${WHY[before.by](`table ${before.table}'s`)}), so it was read apart from table ${before.table} above it, whose rows are not in these numbers.`);
  if (after) notes.push(`Line ${after.line} starts table ${after.table} (${WHY[after.by]("this table's")}), so its rows were read as another table and are not in these numbers. Call again with table: ${after.table} for them.`);
  const entry = (split: TableSplit & { table: number }) => ({ table: split.table, line: split.line, by: split.by });
  return { tables_split: { ...(before ? { before: entry(before) } : {}), ...(after ? { after: entry(after) } : {}), note: notes.join(" ") } };
}
