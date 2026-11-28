// PDF tables joined across pages (TOOLS-7, decisions 8 and 37). Two halves, both here:
// - at extraction (src/extract.ts calls `decidePageJoins` after its page loop): which table at the
//   bottom of a page goes on at the top of the next one, from the text of the pages and the table
//   boxes the layout pass (src/pdf-layout.ts) already returns. The join is stored out of band, in
//   `DocumentMeta.tableJoins`, so the PDF text stays as it was, byte for byte;
// - as `aggregate_table` reads the rows (src/table-rows.ts): the lines between two parts of a joined
//   table are skipped, so the table goes on, and the result says which pages it read and which of
//   them were joined on their column types alone (`continued_without_header`).
// New in 0.99.15.
import type { LayoutBox } from "./pdf-layout.js";
import type { RunningLines } from "./running-lines.js";
import { isTableRow } from "./running-lines.js";
import { parseNumber, valueKey } from "./table-numbers.js";
import { hasNumber, pipeCells } from "./table-rows.js";
import type { DocumentMeta, TableJoin } from "./types.js";

// ---------- At extraction: which tables go on on the next page ----------

/**
 * How far apart, as a share of the page's width, the columns of two parts of a table may be: each
 * column's left edge or right edge (the closer of the two, so a column of amounts aligned to the
 * right still matches), or else both edges of the table's box. docling's proposed join uses 0.02.
 */
export const COLUMN_SHIFT = 0.02;
/** The first part of a table must end in the lower quarter of its page: one that ends mid-page ended there. */
export const LOWER_PART = 0.75;
/** The rows at the top of the next page that must each fit the columns, when no header is repeated there. */
const ROWS_CHECKED = 3;
/** A caption longer than this is a paragraph, not a "continued" caption. */
const LONGEST_CAPTION = 80;

/**
 * A caption that says a table goes on, which may stand between its two parts besides the running
 * lines: "(continued)", "continued on next page", "Balance carried forward", "Brought forward",
 * "המשך", "יתרה להעברה", "יתרה מהעברה".
 */
const CONTINUED = /\bcontinued\b|\bcont(?:'d|\.)|\b(?:carried|brought) (?:forward|over)\b|\b[bc]\/f\b|המשך|יתרה (?:להעברה|מהעברה)|מועבר(?:ת)? מעמוד/i;

/** A table's place on its page, in the page's viewport coordinates (y grows down): its box, and its columns' left and right edges, left to right, when they were found. */
export type TableShape = { box: LayoutBox; columns?: Array<[left: number, right: number]> };

/** What the join decision needs of one page. */
export type JoinPage = {
  /** The lines of the page's text, as the layout pass wrote them. */
  lines: readonly string[];
  /** The page's size in its viewport, and its turn (the rotation part of the viewport transform). Absent when the tables were not laid out. */
  size?: { width: number; height: number; turn: string };
  /** The highest table box on the page, and the lowest: the tables at the top and the bottom of its text. */
  top?: TableShape;
  bottom?: TableShape;
};

/**
 * A table joined across pages: the table at the bottom of page `page - 1` goes on at the top of page
 * `page`. `after` is the index of its last row in the lines of page `page - 1`, `before` the index
 * of the first row on page `page`, and `flagged` says the second part repeats no header, so the
 * join rests on its rows fitting the columns' types.
 */
export type PageJoin = { page: number; after: number; before: number; flagged: boolean };

/** What a cell holds, for the columns' types: a date, a number, text, or nothing. */
type CellType = "date" | "number" | "text" | "empty";

const DATE_CELL = /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/;

function cellType(cell: string): CellType {
  const trimmed = cell.trim();
  if (!trimmed) return "empty";
  if (DATE_CELL.test(trimmed)) return "date";
  return parseNumber(trimmed) !== undefined ? "number" : "text";
}

const rowKey = (cells: readonly string[]) => cells.map(valueKey).join("\u0000");

/** A run of table rows in a page's lines: the index of its first row and of its last. */
type Run = { start: number; end: number };

function runsOf(lines: readonly string[]): Run[] {
  const runs: Run[] = [];
  lines.forEach((line, index) => {
    if (!isTableRow(line)) return;
    const last = runs.at(-1);
    if (last && last.end === index - 1) last.end = index;
    else runs.push({ start: index, end: index });
  });
  return runs;
}

/** The number of cells most rows of a run have. */
function widthOf(rows: ReadonlyArray<readonly string[]>): number {
  const counts = new Map<number, number>();
  let best = 0;
  for (const row of rows) {
    const count = (counts.get(row.length) ?? 0) + 1;
    counts.set(row.length, count);
    if (count > (counts.get(best) ?? 0)) best = row.length;
  }
  return best;
}

/** Whether the parts' columns line up (`COLUMN_SHIFT`): each column by its closer edge, or, when the columns were not found, both edges of the boxes. */
function aligned(above: TableShape, below: TableShape, width: number, cells: number): boolean {
  const most = COLUMN_SHIFT * width;
  const upper = above.columns;
  const lower = below.columns;
  if (upper?.length === cells && lower?.length === cells) {
    return upper.every(([left, right], index) => Math.min(Math.abs(left - lower[index]![0]), Math.abs(right - lower[index]![1])) <= most);
  }
  return Math.abs(above.box[0] - below.box[0]) <= most && Math.abs(above.box[2] - below.box[2]) <= most;
}

/**
 * A table's header and what its columns hold, carried over a join to the next page: for each
 * column, how many of its data cells were dates, numbers and text, and whether one was empty.
 */
type TableSoFar = { header?: string[]; headerRows?: string[][]; types: Array<Map<CellType, number>>; empty: boolean[]; run: Run; page: number };

/**
 * The header of a run of rows and what its data rows hold in each column. The header is the last
 * row that holds no number and starts the rows below it: the run's first row, or a later one with
 * every cell filled (the header of a second table the layout pass wrote on, under the first). A
 * row with empty cells and no number further down is a line of a cell that wraps, not a header.
 * A run with no number at all (names, roles) has its first row for header. Rows equal to a row of
 * the header (repeated on a page) are no data. `headerRows` are the rows above the data: a header
 * of two rows ("Amount" over "USD") is repeated as two.
 */
function tableOf(rows: string[][], run: Run, page: number, carried: TableSoFar | undefined): TableSoFar {
  let header = carried?.header;
  let headerRows = carried?.headerRows;
  let first = 0;
  if (!carried) {
    if (rows.length > 1 && !rows.some((row, index) => hasNumber(row, index === 0))) {
      header = rows[0];
      first = 1;
    } else {
      rows.forEach((row, index) => {
        if (hasNumber(row, index === 0) || (index === rows.length - 1 && index > 0)) return;
        if (index === 0 || row.every((cell) => cell.trim() !== "")) {
          header = row;
          first = index + 1;
        }
      });
    }
    if (first > 0) headerRows = rows.slice(0, Math.min(first, 3));
  }
  const headerKeys = new Set((headerRows ?? (header ? [header] : [])).map(rowKey));
  const types = carried ? carried.types.map((counts) => new Map(counts)) : [];
  const empty = carried ? [...carried.empty] : [];
  for (const row of rows.slice(first)) {
    if (headerKeys.has(rowKey(row))) continue;
    row.forEach((cell, column) => {
      const type = cellType(cell);
      if (type === "empty") {
        empty[column] = true;
        return;
      }
      const counts = (types[column] ??= new Map());
      counts.set(type, (counts.get(type) ?? 0) + 1);
    });
  }
  return { ...(header ? { header } : {}), ...(headerRows ? { headerRows } : {}), types, empty, run, page };
}

/**
 * Whether a row of the next page fits the columns of the table above: each cell holds what most
 * cells of that column held above (a date, a number or text). An empty cell fits a column that had
 * empty cells, or any column but the first: a row whose first cell is empty is the tail of a record
 * cut by the page, not a row of its own.
 */
function fits(row: readonly string[], table: TableSoFar): boolean {
  return row.every((cell, column) => {
    const type = cellType(cell);
    if (type === "empty") return column > 0 || table.empty[column] === true;
    const counts = table.types[column];
    if (!counts) return false;
    const most = Math.max(...counts.values());
    return counts.get(type) === most;
  });
}

/**
 * The tables that go on from one page to the next. The table at the bottom of page N (the last run
 * of rows in its text, and its lowest box) is joined with the one at the top of page N+1 (the first
 * run, and its highest box) when every one of these holds:
 * - the lines between them are running lines found at the edge of another page, digits aside
 *   ("Page 1 of 2" is "Page 2 of 2"), or a caption that says the table goes on ("continued",
 *   "carried forward"); the page markers and the picture note the extractor writes are not page text;
 * - the two parts have the same number of columns, on pages of one size and turn;
 * - their columns line up within `COLUMN_SHIFT` of the page's width (each column by its closer
 *   edge; the boxes' two edges when the columns were not found);
 * - the first part ends in the lower quarter of its page (`LOWER_PART`);
 * - the second part starts with the first part's header, repeated (a plain join), or its first rows
 *   (up to 3) each fit the columns' types (a join `flagged` as `continued_without_header`).
 * A join carries on to a third page and more. Anything else is two tables, as before 0.99.15.
 */
export function decidePageJoins(pages: readonly JoinPage[], running: RunningLines): PageJoin[] {
  const joins: PageJoin[] = [];
  /** The table joined onto the top of the page last looked at, carried on when it is also its last table. */
  let carried: TableSoFar | undefined;
  for (let index = 0; index + 1 < pages.length; index++) {
    const above = pages[index]!;
    const below = pages[index + 1]!;
    const before = carried;
    carried = undefined;
    const upper = above.bottom;
    const lower = below.top;
    const size = above.size;
    if (!upper || !lower || !size || !below.size) continue;
    const runA = runsOf(above.lines).at(-1);
    const runB = runsOf(below.lines)[0];
    if (!runA || !runB) continue;
    // Only running lines, or a "continued" caption, between the two parts.
    const between = [
      ...above.lines.slice(runA.end + 1).map((line) => [line, index] as const),
      ...below.lines.slice(0, runB.start).map((line) => [line, index + 1] as const),
    ];
    if (!between.every(([line, page]) => !line.trim() || running.foundElsewhere(line, page) || (line.trim().length <= LONGEST_CAPTION && CONTINUED.test(line)))) continue;
    // Pages of one size and turn, the same columns, lined up, and the first part at the page's bottom.
    if (Math.abs(size.width - below.size.width) > 1 || Math.abs(size.height - below.size.height) > 1 || size.turn !== below.size.turn) continue;
    const rowsA = above.lines.slice(runA.start, runA.end + 1).map(pipeCells);
    const rowsB = below.lines.slice(runB.start, runB.end + 1).map(pipeCells);
    const cells = widthOf(rowsA);
    if (cells < 2 || widthOf(rowsB) !== cells) continue;
    if (!aligned(upper, lower, size.width, cells)) continue;
    if (upper.box[3] < LOWER_PART * size.height) continue;
    // A repeated header, or rows that fit the columns.
    const table = tableOf(rowsA, runA, index, before && before.run.start === runA.start && before.page === index ? before : undefined);
    const first = rowsB[0]!;
    let flagged: boolean;
    // The header repeated: its last row, or all its rows in order (a header of two rows).
    const repeated = table.headerRows && table.headerRows.length > 1 && rowsB.length >= table.headerRows.length && table.headerRows.every((row, at) => rowKey(rowsB[at]!) === rowKey(row));
    if ((table.header && rowKey(first) === rowKey(table.header)) || repeated) {
      flagged = false;
    } else {
      const checked = rowsB.slice(0, ROWS_CHECKED);
      if (table.types.length === 0 || !checked.every((row) => fits(row, table))) continue;
      flagged = true;
    }
    joins.push({ page: index + 2, after: runA.end, before: runB.start, flagged });
    // The table goes on: its header and types hold on the next page, for a join past it.
    carried = tableOf(rowsB, runB, index + 1, table);
  }
  return joins;
}

// ---------- As aggregate_table reads: one table across the pages ----------

/**
 * The joins of one `aggregate_table` call, for the reader of rows (src/table-rows.ts): a line that
 * is not a row of a `| cell |` table, between two parts of one table joined across pages (a page
 * marker, a running header or footer), is skipped, and the table goes on past it.
 */
export type TableJoins = {
  /**
   * Whether the stored line `line` lies between two parts of one joined table. `reading` is true
   * when the table that goes on is the one the call reads: its joins are the ones reported.
   */
  bridges(line: number, reading?: boolean): boolean;
  /** A row of the table read was counted in `rows_read`, at stored line `line`: for `rows_by_page`. */
  counted(line: number): void;
  /** What the result says of the joins, or undefined when the table read crossed none. */
  report(): JoinsReport | undefined;
};

/**
 * What the result says of a table joined across pages: the pages it was read from, those joined on
 * their column types alone (`flagged`), the rows read on each page, and, for an ungrouped result,
 * the result without the pages so joined (`without`, filled by `withoutContinuation`).
 */
export interface JoinsReport {
  pages: number[];
  flagged: number[];
  rowsByPage: Record<string, number>;
  without?: { pages: number[]; rowsRead: number; rowsMatched: number; values: Record<string, number | string | null> };
}

class StoredJoins implements TableJoins {
  /** The joins the table read crossed, by their index in `joins`, in order. */
  private readonly crossed: number[] = [];
  /** Rows counted, by the number of crossed joins before them (0: the table's first page). */
  private readonly rows: number[] = [];

  constructor(private readonly joins: readonly TableJoin[]) {}

  bridges(line: number, reading = false): boolean {
    // The joins are in the order of the text: the last one that starts at or before the line.
    let low = 0;
    let high = this.joins.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.joins[middle]!.lines[0] <= line) low = middle + 1;
      else high = middle;
    }
    const index = low - 1;
    const join = this.joins[index];
    if (!join || line > join.lines[1]) return false;
    if (reading && this.crossed.at(-1) !== index) this.crossed.push(index);
    return true;
  }

  counted(line: number): void {
    let part = 0;
    while (part < this.crossed.length && this.joins[this.crossed[part]!]!.lines[1] < line) part++;
    this.rows[part] = (this.rows[part] ?? 0) + 1;
  }

  report(): JoinsReport | undefined {
    if (this.crossed.length === 0) return undefined;
    const crossed = this.crossed.map((index) => this.joins[index]!);
    const pages = [crossed[0]!.page - 1, ...crossed.map((join) => join.page)];
    return {
      pages,
      flagged: crossed.flatMap((join) => (join.flagged ? [join.page] : [])),
      rowsByPage: Object.fromEntries(pages.map((page, part) => [String(page), this.rows[part] ?? 0])),
    };
  }
}

/**
 * The joins a call reads: none when the document has none or the call gives `join_pages: false`.
 * `until`: a page whose join, and every join after it, is not read, for the result without a
 * continuation (`continuationCut`).
 */
export function tableJoinsFor(meta: DocumentMeta, joinPages: boolean | undefined, until?: number): TableJoins | undefined {
  if (joinPages === false || !Array.isArray(meta.tableJoins) || meta.tableJoins.length === 0) return undefined;
  // In the order of the text, as the extractor lists them; a store of your own may give anything.
  const joins = meta.tableJoins
    .filter((join) => Number.isSafeInteger(join?.page) && Array.isArray(join.lines) && Number.isSafeInteger(join.lines[0]) && Number.isSafeInteger(join.lines[1]) && (until === undefined || join.page < until))
    .sort((left, right) => left.lines[0] - right.lines[0]);
  return joins.length > 0 ? new StoredJoins(joins) : undefined;
}

/**
 * The page before which a table must be read again, for the result without its continuation: the
 * first page joined on column types alone, for a result without groups. Undefined when there is
 * none, or the result has groups (`join_pages: false` then reads each page apart).
 */
export function continuationCut(report: JoinsReport | undefined, groupBy: readonly unknown[] | undefined): number | undefined {
  return report && report.flagged.length > 0 && (groupBy?.length ?? 0) === 0 ? report.flagged[0] : undefined;
}

/** The report, with the result read again without the pages joined on column types (`continuationCut`). */
export function withoutContinuation(report: JoinsReport, alone: { rowsRead: number; rowsMatched: number; groups: ReadonlyArray<{ values: Record<string, number | string | null> }>; joins?: JoinsReport }, until: number): JoinsReport {
  const pages = alone.joins?.pages ?? [report.pages[0]!];
  return { ...report, without: { pages: pages.filter((page) => page < until), rowsRead: alone.rowsRead, rowsMatched: alone.rowsMatched, values: alone.groups[0]?.values ?? {} } };
}

/** "page 2", "pages 2 and 3", "pages 2, 3 and 4". */
function pagesText(pages: readonly number[]): string {
  if (pages.length === 1) return `page ${pages[0]}`;
  return `pages ${pages.slice(0, -1).join(", ")} and ${pages.at(-1)}`;
}

/**
 * The fields of the tool's result that say which pages a table joined across pages was read from
 * (`pages`), and which of them repeat no header, so their rows were joined on the columns' types
 * alone (`continued_without_header`). For a result without groups, that also gives the rows read
 * on each page and the result without those pages (`without_continuation`), so both can be said.
 * None for a table read from one page.
 */
export function joinsResultFields(report: JoinsReport | undefined): Record<string, unknown> {
  if (!report) return {};
  if (report.flagged.length === 0) return { pages: report.pages };
  const where = pagesText(report.flagged);
  const start = `The rows of ${where} have no header of their own: they were read as part of this table because their columns match the rows above.`;
  const without = report.without;
  return {
    pages: report.pages,
    continued_without_header: without
      ? {
        pages: report.flagged,
        rows_by_page: report.rowsByPage,
        without_continuation: { pages: without.pages, rows_read: without.rowsRead, rows_matched: without.rowsMatched, values: without.values },
        note: `${start} If they are another table, without_continuation is the result without them.`,
      }
      : {
        pages: report.flagged,
        note: `${start} If they are another table, call again with join_pages: false to read each page's table apart.`,
      },
  };
}
