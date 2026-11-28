// Total and subtotal rows of a table (TOOLS-1, decision 38's classifier D″), as `aggregate_table`
// reads them: a row of סה"כ, "Total" or "Grand total" that sums the rows above it is left out of
// the metrics by default, with `include_total_rows` to keep it, and the result lists what it left
// out. New in 0.99.15.
//
// A row is told by its label and by the table's structure, never by a label alone: "Total
// Energies" and "סה״כ הובלות בע"מ" are real suppliers. The signals, strongest first:
// - the file itself marks the row (`DocumentMeta.totalHints`, from a workbook): a cell holds a SUM,
//   SUBTOTAL or AGGREGATE of the cells above it in its column, or the row is the totals row of an
//   Excel table;
// - the label: the row's first cell with a value, as the file wrote it (a cell filled from a merged
//   cell above it is empty here, `DocumentMeta.filledCells`), starts with סה"כ, סך הכל, סיכום,
//   Total, Subtotal or Grand total, or is "All" (a pandas margin), or ends in "Total" (Excel's
//   Subtotal command writes "Kansas Total");
// - the key columns: columns of text that the data rows above fill (90% or more), empty on a total;
// - a sum match: a number of the row equals, to the decimals it is written with, the rows since the
//   previous total, all the rows above, or the subtotals above.
// An average row (ממוצע, Average, Avg) is only listed as possible, and stays in the metrics.
//
// Every row after the header goes through here once, in order, before the filters: a total row is
// a total of the table, not of the rows a filter keeps. What is held is bounded by the table's
// columns, and two rows: the first data row since the last total and the one just above.
import { cellLookup, type CellLookup } from "./meta-fields.js";
import { NumberSum, parseNumber, tidy, valueKey } from "./table-numbers.js";
import type { TableKind, TableRow } from "./table-rows.js";
import type { DocumentMeta } from "./types.js";

/** The most total rows (and the most possible ones) a result lists; past them, a count. */
export const MAX_LISTED_TOTAL_ROWS = 20;
/** After this many data rows a column's type (numbers or text) is settled, and only its number columns are read as numbers. */
const TYPED_ROWS = 1_000;
/** The share of the data rows above that a key column fills. */
const KEY_FILL = 0.9;
/** A value of a listed row, and its label, are cut to this many characters. */
const MAX_LISTED_VALUE = 80;
/** The cells a listed row shows when the request names no column of a metric. */
const MAX_LISTED_CELLS = 8;

/** What the totals classifier of one table is given once its header is known. */
export type TotalsInput = {
  meta: DocumentMeta;
  kind: TableKind;
  /** The names of the table's columns. */
  header: readonly string[];
  /** The columns of the metrics asked for, `count_distinct` too, by index from 0: a listed row shows these cells. */
  metricColumns: readonly number[];
  /** The columns of the `sum` metrics, by index from 0: each gets a printed total check. */
  sumColumns?: readonly number[];
  /** The columns grouped by, by index from 0. */
  groupColumns: readonly number[];
  /** `include_total_rows`: true keeps total rows in the metrics, and still reports them. */
  includeTotalRows: boolean;
  /** Whether a row passes the request's filters: total rows are listed only when they do. Unset: every row passes. */
  passes?: (row: TableRow) => boolean;
  /** True when the request has filters: the printed total check then says it is over all rows. */
  filtered?: boolean;
};

/** A total row as the result lists it: its line, its label, and the cells of the request's columns as written. */
export type ListedTotalRow = { line: number; label?: string; values: Record<string, string>; why: string };

/** A printed total, against what the rows of the table add up to. */
export type PrintedTotalCheck = { column: string; line: number; printed: number; rows_add_to: number | null; match: boolean; over?: string };

/** What the result says of total rows: those left out (or counted), possible ones, the printed total check. */
export interface TotalsReport {
  /** The total rows that passed the filters, the first `MAX_LISTED_TOTAL_ROWS`, and how many there were. */
  totals?: { rows: ListedTotalRow[]; count: number };
  /** True when `include_total_rows` kept them in the metrics. */
  counted?: boolean;
  /** Rows that look like totals but were kept in the metrics. */
  possible?: { rows: ListedTotalRow[]; count: number };
  printed?: PrintedTotalCheck[];
}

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

/** Direction marks and isolates, which a Hebrew export puts around a label or a minus. */
const MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]/g;
/** What may follow a total word: the end, a space, a colon, a dash or a bracket. "Totally Spies" is a name. */
const END = String.raw`(?=$|[\s:\-–—(])`;
/**
 * The Hebrew total words: סה"כ in its spellings (״, '', ׳׳, ', ׳, the typographic quotes Word's
 * autocorrect writes, ” “ „ ’’ ‘’ ’ ‘, or no mark), סך הכל, סיכום.
 */
const HEBREW_TOTAL = new RegExp(String.raw`^(?:סה(?:["״”“„]|''|׳׳|’’|‘’|['׳’‘])?כ|סך[\s\-־]*ה?כו?ל|סיכום)${END}`);
/** The English total words, at the start of a label. */
const ENGLISH_TOTAL = new RegExp(String.raw`^(?:grand[\s-]+totals?|sub[\s-]?totals?|totals?)${END}`, "i");
/**
 * The English total words at the end of a label: "Kansas Total", as Excel's Subtotal command writes
 * it, and "Kansas Average", "Kansas Count", "Kansas Max", "Kansas Min" for its other functions.
 */
const ENGLISH_SUFFIX = /^(.+?)[\s-]+(grand[\s-]+totals?|sub[\s-]?totals?|totals?|average|count|max|min)$/i;
/** An average row: listed as possible, never left out. */
const AVERAGE = new RegExp(String.raw`^(?:ממוצע|average|avg\.?)${END}`, "i");
/** The words after a total word that leave the label a total of everything: סה"כ כללי, Total due, סה"כ לשנת 2025. */
const QUALIFIER = /^(?:כללי|לתשלום|הכל|הכול|כולל(?: מע["״'”“’]?מ)?|general|overall|due|amount(?: due)?|to pay|payable|sum|ש["״'”“’]?ח|₪|nis|ils|usd|eur|\$|(?:לשנת |for |year )?\d{4})$/i;
/**
 * A row derived from the rows above that is no part of them: VAT (מע"מ) between a total and the
 * total to pay, and a balance carried from the page before. Listed as possible, never left out, and
 * kept out of what the rows add up to, as an average row is.
 */
const DERIVED = new RegExp(String.raw`^(?:מע["״'”“’]?מ|vat|מועבר(?:ת|ים)?|יתרה מועברת|יתרת פתיחה|carried forward|brought forward|balance (?:b/f|c/f|brought forward|carried forward))${END}`, "i");

/** The first letters of the words: ס, מ, י, T, S, G, A, V, C, B (and a label may start with direction marks). */
const MAY_BE_LABEL = /^[\s\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]*[סמיtsgavcb]/i;

/**
 * A label read as a total word, with what follows it (or, for a suffix, what comes before it).
 * `derived`: a VAT or carried-forward row, listed as possible like an average. `notSum`: a count,
 * max or min row of Excel's Subtotal command, a total but no printed sum. `weak`: a word that is
 * also a name ("All", "סיכום"), a total only with more evidence.
 */
type Label = { hebrew: boolean; average: boolean; rest: string; suffix: boolean; derived?: boolean; notSum?: boolean; weak?: boolean };

/** The label of a row's first cell with a value, or undefined when it holds no total or average word. */
export function totalLabelOf(text: string): Label | undefined {
  // Most first cells of a row (a number, a date, a name) start with none of the words: told at once.
  if (!MAY_BE_LABEL.test(text) && !/(?:totals?|average|count|max|min)[\s\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]*$/i.test(text)) return undefined;
  const label = text.replace(MARKS, "").trim();
  if (!label) return undefined;
  const rest = (match: string) => label.slice(match.length).replace(/^[\s:\-–—(]+/, "").replace(/[\s:)]+$/, "");
  const average = AVERAGE.exec(label);
  if (average) return { hebrew: /^ממוצע/.test(label), average: true, rest: rest(average[0]), suffix: false };
  const derived = DERIVED.exec(label);
  if (derived) return { hebrew: /^[\u0590-\u05ff]/.test(label), average: true, derived: true, rest: rest(derived[0]), suffix: false };
  const hebrew = HEBREW_TOTAL.exec(label);
  if (hebrew) return { hebrew: true, average: false, rest: rest(hebrew[0]), suffix: false, ...(/^סיכום/.test(label) ? { weak: true } : {}) };
  const english = ENGLISH_TOTAL.exec(label);
  if (english) return { hebrew: false, average: false, rest: rest(english[0]), suffix: false };
  // "All" alone, as pandas writes the margin of a pivot table; never inside a longer label.
  if (/^all$/i.test(label)) return { hebrew: false, average: false, rest: "", suffix: false, weak: true };
  const suffix = ENGLISH_SUFFIX.exec(label);
  if (suffix) {
    const word = suffix[2]!.toLowerCase();
    if (word === "average") return { hebrew: false, average: true, rest: suffix[1]!.trim(), suffix: true };
    return { hebrew: false, average: false, rest: suffix[1]!.trim(), suffix: true, ...(/^(?:count|max|min)$/.test(word) ? { notSum: true } : {}) };
  }
  return undefined;
}

/** A cell as a number, direction marks and the minus sign U+2212 read as `parseNumber` will read them (TOOLS-8). */
function numberOf(raw: string): number | undefined {
  if (raw === "") return undefined;
  // Most cells are digits alone (with a minus and a dot), read without a pattern; or have no digit.
  if (raw.length <= 15 && plainDigits(raw)) return Number(raw);
  if (!/\d/.test(raw)) return undefined;
  return parseNumber(raw.replace(MARKS, "").replace(/\u2212/g, "-"));
}

/** Whether a cell is digits with at most one dot inside them and a minus before them: "-12.5", not "12." or ".5". */
function plainDigits(raw: string): boolean {
  let at = raw.charCodeAt(0) === 45 ? 1 : 0;
  if (at >= raw.length) return false;
  let dot = false;
  for (let digits = 0; at < raw.length; at++) {
    const code = raw.charCodeAt(at);
    if (code >= 48 && code <= 57) digits++;
    else if (code === 46 && !dot && digits > 0 && at < raw.length - 1) dot = true;
    else return false;
  }
  return true;
}

/** Half a unit of the last decimal a number is written with: 7,300 matches 7,299.6, and 30.01 matches 30.008. */
function toleranceOf(raw: string, value: number): number {
  const digits = raw.replace(MARKS, "").replace(/[^\d.,eE]/g, "");
  const decimals = /e/i.test(digits) ? 0 : (/[.,](\d{1,2})$/.exec(digits)?.[1]?.length ?? (/\.(\d+)$/.exec(digits)?.[1]?.length ?? 0));
  return 0.5 * 10 ** -decimals + Math.abs(value) * 1e-12;
}

/** Whether a cell starts with a digit, after white space and direction marks. */
const startsWithDigit = (cell: string): boolean => {
  const code = cell.charCodeAt(0);
  if (code >= 48 && code <= 57) return true;
  return (code === 32 || code === 9 || code === 0x200e || code === 0x200f || code === 0x061c || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) && /^[\s\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]*\d/.test(cell);
};
/** A date as a cell writes it, which a total row may repeat before its label: 31/01/2026, 2026-01-31. */
const DATE_LIKE = /^\d{1,4}[./-]\d{1,2}[./-]\d{1,4}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/;
/** A column header that names row numbers or identifiers: its numbers are never sums. */
const ID_HEADER = /^(?:id|#|no\.?|num(?:ber)?|sku|code|מס['׳"״]?|מספר|מזהה|קוד)$/i;

/** The sums of the rows of one number column: since the last total, all rows above, and the subtotals above. */
type ColumnSums = { segment: number; segmentCount: number; all: number; allCount: number; subtotals: number; subtotalCount: number };

/** The last total row seen with a number in a column: the candidate for that column's printed total. */
type LastTotal = { line: number; printed: number; raw: string; subtotal: boolean };

/** Whether `column` is inside a hint's columns (a hint with none covers the row). */
const inSpan = (hint: { columns?: [number, number] }, column: number) => !hint.columns || (column >= hint.columns[0] && column <= hint.columns[1]);

/**
 * The classifier of a table's total rows (classifier D″ of decision 38): the file's own marks, the
 * label, the key columns and the sums of the rows above, in one pass. See the head of this file.
 */
export function createTotalsClassifier(input: TotalsInput): TotalsClassifier {
  const width = input.header.length;
  const hints = new Map((input.meta.totalHints ?? []).map((hint) => [hint.line, hint]));
  const filled = cellLookup(input.meta.filledCells);
  // Cells Excel's SUM leaves out, so a printed total does too: numbers stored as text, and cached zeros never calculated.
  const textNumbers = cellLookup(input.meta.textNumberCells);
  const formulaZeros = cellLookup(input.meta.formulaZeros);
  const sumColumns = [...new Set(input.sumColumns ?? [])].filter((column) => column < width);
  const shownColumns = [...new Set(input.metricColumns)].filter((column) => column < width);
  // Columns of row numbers or identifiers: by their header, or whole numbers rising by 1 down the
  // data rows. Their numbers are never taken for sums (row 3's id is 1 + 2).
  const idHeader = input.header.map((name) => ID_HEADER.test(name.trim()));
  const rising = new Array<boolean>(width).fill(true);
  const lastWhole = new Array<number | undefined>(width).fill(undefined);
  const isId = (column: number) => idHeader[column]! || (dataRows >= 2 && rising[column]! && lastWhole[column] !== undefined);

  // What the data rows above say of each column.
  let dataRows = 0;
  let segmentRows = 0;
  const fills = new Array<number>(width).fill(0);
  const numbers = new Array<number>(width).fill(0);
  const texts = new Array<number>(width).fill(0);
  const sums: ColumnSums[] = Array.from({ length: width }, () => ({ segment: 0, segmentCount: 0, all: 0, allCount: 0, subtotals: 0, subtotalCount: 0 }));
  // What the rows of the table add up to, in the columns summed, for the printed total check.
  const rowsAddTo = new Map(sumColumns.map((column) => [column, new NumberSum()]));
  // What the hidden rows add to: SUBTOTAL 101-111 (an Excel table's totals row) adds only the rows
  // Excel shows, all of them less these. Most tables have no hidden row, and add nothing here.
  const hiddenAddTo = new Map(sumColumns.map((column) => [column, new NumberSum()]));
  let hiddenRows = 0;
  /** The cells of the row above as the table gives them, for a list of filled cells cut short. */
  let above: readonly string[] | undefined;
  const lastTotals = new Map<number, LastTotal>();
  // The rows of the segment where a label's group is looked for ("צפון" before "סה"כ צפון"): its
  // first data row, which holds the value of a merged block, and the data row just above.
  let segmentFirst: readonly string[] | undefined;
  let previous: readonly string[] | undefined;

  const totals: ListedTotalRow[] = [];
  let totalCount = 0;
  const possible: ListedTotalRow[] = [];
  let possibleCount = 0;

  const numeric = (column: number) => numbers[column]! > texts[column]!;
  const skipped = (lists: CellLookup | undefined, line: number, column: number) => lists?.has(line, column) === true;

  /**
   * Whether a value is a cell of the segment's first data row or of the row just above, as written:
   * "צפון" before "סה"כ צפון", "Kansas" before "Kansas Total". Two rows, so a long table holds no
   * more than them.
   */
  const wasSeen = (value: string): boolean => {
    if (!value) return false;
    const key = valueKey(value);
    return [segmentFirst, previous].some((cells) => cells?.some((cell) => cell !== "" && (cell === value || valueKey(cell) === key)) === true);
  };

  const listed = (row: TableRow, cells: readonly string[], label: string | undefined, why: string): ListedTotalRow => {
    const columns = shownColumns.length > 0 ? shownColumns : cells.flatMap((cell, column) => (column < width && cell.trim() !== "" && numberOf(cell.trim()) !== undefined ? [column] : [])).slice(0, MAX_LISTED_CELLS);
    const values = Object.fromEntries(columns.flatMap((column) => {
      const cell = (row.cells[column] ?? "").trim();
      return cell ? [[input.header[column]!, cut(cell)]] : [];
    }));
    return { line: row.line, ...(label ? { label: cut(label) } : {}), values, why };
  };

  /** A data row: counted in what the rows above say. An average row is not (it is no part of a sum), nor a VAT row. */
  const addData = (row: TableRow, cells: readonly string[], average: boolean) => {
    if (!average) {
      dataRows++;
      segmentRows++;
      segmentFirst ??= cells;
      previous = cells;
      if (row.hidden) hiddenRows++;
      for (let column = 0; column < width; column++) {
        if (!rising[column]) continue;
        const cell = (cells[column] ?? "").trim();
        const value = cell === "" ? undefined : numberOf(cell);
        if (value === undefined || !Number.isInteger(value) || (lastWhole[column] !== undefined && value !== lastWhole[column]! + 1)) rising[column] = false;
        else lastWhole[column] = value;
      }
    }
    const typed = dataRows > TYPED_ROWS;
    for (let column = 0; column < width; column++) {
      const summed = rowsAddTo.get(column);
      const cell = cells[column] ?? "";
      if (cell === "" && !summed) continue;
      if (!average && cell !== "") fills[column]!++;
      // Past the first rows, a column of text is not read as numbers.
      if (typed && !summed && !numeric(column)) continue;
      // What the rows add to is read from the cell as stored (a number is never filled from a merged cell).
      const raw = summed ? (row.cells[column] ?? "").trim() : cell;
      const value = numberOf(raw);
      if (value === undefined) {
        if (!typed && !average && cell !== "") texts[column]!++;
        continue;
      }
      if (!typed && !average && cell !== "") numbers[column]!++;
      if (skipped(textNumbers, row.line, column) || skipped(formulaZeros, row.line, column)) continue;
      if (!average) {
        summed?.add(value, raw);
        if (summed && row.hidden) hiddenAddTo.get(column)!.add(value, raw);
      }
      if (average || cell === "") continue;
      const sum = sums[column]!;
      sum.segment += value;
      sum.segmentCount++;
      sum.all += value;
      sum.allCount++;
    }
  };

  /**
   * A total row: the rows since it start a new segment, and a subtotal (it matched its segment)
   * joins the subtotals. A total that is no sum (a MAX or COUNT row) is no printed total.
   */
  const addTotal = (row: TableRow, cells: readonly string[], matches: Map<number, { segment: boolean; all: boolean }>, notSum = false) => {
    for (let column = 0; column < width; column++) {
      const raw = (cells[column] ?? "").trim();
      const value = numberOf(raw);
      if (value === undefined) continue;
      const match = matches.get(column);
      if (match?.segment) {
        sums[column]!.subtotals += value;
        sums[column]!.subtotalCount++;
      }
      if (rowsAddTo.has(column) && !notSum && !skipped(formulaZeros, row.line, column)) {
        lastTotals.set(column, { line: row.line, printed: value, raw, subtotal: match?.segment === true && !match.all });
      }
    }
    for (const sum of sums) {
      sum.segment = 0;
      sum.segmentCount = 0;
    }
    segmentRows = 0;
    segmentFirst = undefined;
    previous = undefined;
  };

  /** The sum match of each number of a row, against the rows since the last total, all rows above, and the subtotals above. */
  const sumMatches = (cells: readonly string[]) => {
    const matches = new Map<number, { segment: boolean; all: boolean }>();
    let numberCells = 0;
    let segment = false;
    let all = false;
    let subtotals = false;
    for (let column = 0; column < width; column++) {
      const raw = (cells[column] ?? "").trim();
      if (raw === "" || !numeric(column) || isId(column)) continue;
      const value = numberOf(raw);
      if (value === undefined) continue;
      numberCells++;
      const sum = sums[column]!;
      const tolerance = toleranceOf(raw, value);
      const inSegment = sum.segmentCount >= 2 && Math.abs(value - sum.segment) <= tolerance;
      const inAll = sum.allCount >= 2 && Math.abs(value - sum.all) <= tolerance;
      const inSubtotals = sum.subtotalCount >= 2 && Math.abs(value - sum.subtotals) <= tolerance;
      if (inSegment || inAll || inSubtotals) matches.set(column, { segment: inSegment, all: inAll });
      segment ||= inSegment;
      all ||= inAll;
      subtotals ||= inSubtotals;
    }
    return { matches, numberCells, segment, all, subtotals };
  };

  type Verdict = { verdict: "total" | "possible" | "data"; why?: string; label?: string; average?: boolean; notSum?: boolean; matches?: Map<number, { segment: boolean; all: boolean }> };

  /**
   * Whether the file's mark of the row covers the table read: a mark of a table beside it on the
   * same rows (its SUM, its totals row) does not. With metrics, a metric's column must be inside
   * the cells that mark the row; with none, every number of the row must be.
   */
  const hintCovers = (hint: { columns?: [number, number] }, cells: readonly string[]) => {
    if (!hint.columns) return true;
    const metrics = [...new Set([...sumColumns, ...shownColumns])];
    if (metrics.length > 0) return metrics.some((column) => inSpan(hint, column));
    return cells.every((cell, column) => inSpan(hint, column) || cell.trim() === "" || numberOf(cell.trim()) === undefined);
  };

  /**
   * Whether the row is a total ("total"), looks like one ("possible", kept in the metrics), or is
   * data. The sums are looked at only for a row with a total word, empty key cells or a mark of the
   * file: most rows of a long table are none of these.
   */
  const classify = (row: TableRow, cells: readonly string[]): Verdict => {
    const hint = hints.get(row.line);
    if (hint && hintCovers(hint, cells)) return { verdict: "total", why: hint.kind === "table" ? "the totals row of an Excel table" : "a SUM or SUBTOTAL formula", label: firstText(cells), matches: sumMatches(cells).matches, ...(hint.notSum ? { notSum: true } : {}) };
    let labelColumn = cells.findIndex((cell) => cell.trim() !== "");
    if (labelColumn === -1) return { verdict: "data" };
    let label = totalLabelOf(cells[labelColumn]!.trim());
    // A total row may repeat a year or a date before its label (2024 | סה"כ | 300): the label is
    // then the first cell after them that is neither, and needs an exact label or a sum match.
    let shifted = false;
    if (!label && startsWithDigit(cells[labelColumn]!)) {
      // The first cell after the lead that does not start with a digit: the label, if any. Told
      // cheaply first (most rows hold no total word), and checked further only when it is one.
      let at = labelColumn + 1;
      while (at < cells.length && (cells[at]!.trim() === "" || startsWithDigit(cells[at]!))) at++;
      const found = at < cells.length ? totalLabelOf(cells[at]!.trim()) : undefined;
      const leads = found ? cells.slice(labelColumn, at).filter((cell) => cell.trim() !== "") : [];
      // Numbers or dates before it, and not a row number or an id: a data row "1001 | Total Energies" is a supplier.
      const plain = leads.every((cell) => numberOf(cell.trim()) !== undefined || DATE_LIKE.test(cell.trim()));
      const afterId = cells.slice(labelColumn, at).some((cell, offset) => cell.trim() !== "" && isId(labelColumn + offset));
      if (found && plain && !afterId) {
        labelColumn = at;
        label = found;
        shifted = true;
      }
    }
    const labelText = cells[labelColumn]!.trim();
    if (label?.average) return { verdict: "possible", why: label.derived ? "a VAT or carried-forward row: kept in the metrics" : "an average row: kept in the metrics", label: labelText, average: true };
    // Key columns: text columns other than the label's (and those before a label after a year or
    // a date), that the data rows above fill.
    let keys = 0;
    let keyEmpty = false;
    if (dataRows >= 2) {
      for (let column = 0; column < width; column++) {
        if (column === labelColumn || (shifted && column < labelColumn) || numeric(column) || fills[column]! < KEY_FILL * dataRows) continue;
        keys++;
        if ((cells[column] ?? "").trim() === "") keyEmpty = true;
      }
    }
    if (!label && !(keys > 0 && keyEmpty)) return { verdict: "data" };
    const sums = sumMatches(cells);
    const matches = sums.matches;
    // A sum match over enough rows: 2 under a Hebrew total word, 3 under an English one (a supplier
    // "Total Energies" whose amount equals the two rows above it is not taken for a total).
    const least = label?.hebrew ? 2 : 3;
    const sumOk = (sums.segment && segmentRows >= least) || (sums.all && dataRows >= least) || sums.subtotals;
    const exact = label !== undefined && (label.suffix ? wasSeen(label.rest) : label.rest === "" || QUALIFIER.test(label.rest) || wasSeen(label.rest));
    const shown = label ? labelText : firstText(cells);
    const notSum = label?.notSum === true;
    if (shifted) {
      if (exact || sumOk) return { verdict: "total", why: sumOk ? "a total label and the sum of the rows above" : "a total label", label: shown, matches, notSum };
      return { verdict: "data" };
    }
    if (keys > 0) {
      if (keyEmpty) {
        if (label) {
          if (exact) return { verdict: "total", why: "a total label, its key cells empty", label: shown, matches, notSum };
          if (sumOk) return { verdict: "total", why: "a total label and the sum of the rows above", label: shown, matches, notSum };
          if (label.hebrew && !label.suffix) return { verdict: "total", why: "a total label, its key cells empty", label: shown, matches, notSum };
          return { verdict: "possible", why: "a total label, its key cells empty, and no sum of the rows above", label: shown, matches };
        }
        // A row with no total word: most of its numbers (more than half, row numbers and ids not
        // counted) are the sums of the rows above, a column of the metrics among them when the
        // request names one, and it has no text of its own.
        const metricMatched = shownColumns.length === 0 || shownColumns.some((column) => matches.has(column));
        const covered = matches.size > 0 && matches.size * 2 > sums.numberCells && metricMatched;
        if (!covered) return { verdict: "data" };
        const otherText = cells.some((cell) => {
          const text = cell.trim();
          return text !== "" && numberOf(text) === undefined;
        });
        return otherText
          ? { verdict: "possible", why: "the sum of the rows above, on a row with a label of its own", label: shown, matches }
          : { verdict: "total", why: "the sum of the rows above, with no label", matches };
      }
      if (label && !label.suffix && (label.rest === "" || QUALIFIER.test(label.rest))) return { verdict: "possible", why: "a total label, its key cells filled", label: shown, matches };
      return { verdict: "data" };
    }
    if (!label) return { verdict: "data" };
    // "All" and "סיכום" are also names (a bundle, a summary task): alone, they need a sum.
    if (exact && label.weak && !sumOk) return { verdict: "possible", why: "a total label, and no sum of the rows above", label: shown, matches };
    if (exact) return { verdict: "total", why: "a total label", label: shown, matches, notSum };
    if (sumOk) return { verdict: "total", why: "a total label and the sum of the rows above", label: shown, matches, notSum };
    return { verdict: "possible", why: "a total label, and no sum of the rows above", label: shown, matches };
  };

  return {
    leavesOut(row) {
      // The cells as the file wrote them: one filled from a merged cell above it is empty. Past the
      // lines of a list of filled cells cut short that it does not name, a text cell the same as the
      // row above's may have been filled, and is taken for empty.
      const unknown = filled !== undefined && filled.mayBeUnlisted(row.line);
      const cells = filled
        ? row.cells.map((cell, column) => (filled.has(row.line, column) || (unknown && cell !== "" && above?.[column] === cell && numberOf(cell.trim()) === undefined) ? "" : cell))
        : row.cells;
      above = row.cells;
      const { verdict, why, label, average, notSum, matches } = classify(row, cells);
      if (verdict === "total") {
        addTotal(row, cells, matches ?? new Map(), notSum === true);
        if (input.passes?.(row) ?? true) {
          totalCount++;
          if (totals.length < MAX_LISTED_TOTAL_ROWS) totals.push(listed(row, cells, label, why!));
        }
        return !input.includeTotalRows;
      }
      addData(row, cells, average === true);
      if (verdict === "possible" && (input.passes?.(row) ?? true)) {
        possibleCount++;
        if (possible.length < MAX_LISTED_TOTAL_ROWS) possible.push(listed(row, cells, label, why!));
      }
      return false;
    },
    report() {
      const printed = sumColumns.flatMap((column): PrintedTotalCheck[] => {
        const last = lastTotals.get(column);
        if (!last || last.subtotal) return [];
        const added = rowsAddTo.get(column)!.sum();
        const near = (sum: number | null) => sum !== null && Math.abs(last.printed - sum) <= toleranceOf(last.raw, last.printed);
        const over = input.filtered ? "all rows of the table, before the filters" : undefined;
        // Excel's SUBTOTAL 101-111 (an Excel table's totals row) adds only the rows it shows.
        if (!near(added) && hiddenRows > 0) {
          const hidden = hiddenAddTo.get(column)!.sum();
          const visible = added === null ? null : hidden === null ? added : tidy(added - hidden);
          if (near(visible)) return [{ column: input.header[column]!, line: last.line, printed: tidy(last.printed), rows_add_to: visible, match: true, over: over ? `the rows Excel shows of ${over}` : "the rows Excel shows, without the hidden ones" }];
        }
        return [{ column: input.header[column]!, line: last.line, printed: tidy(last.printed), rows_add_to: added, match: near(added), ...(over ? { over } : {}) }];
      });
      if (totalCount === 0 && possibleCount === 0 && printed.length === 0) return undefined;
      return {
        ...(totalCount > 0 ? { totals: { rows: totals, count: totalCount }, ...(input.includeTotalRows ? { counted: true } : {}) } : {}),
        ...(possibleCount > 0 ? { possible: { rows: possible, count: possibleCount } } : {}),
        ...(printed.length > 0 ? { printed } : {}),
      };
    },
  };
}

/** The first cell of a row that holds text, not a number: the label a row without a total word is listed with. */
function firstText(cells: readonly string[]): string | undefined {
  return cells.find((cell) => cell.trim() !== "" && numberOf(cell.trim()) === undefined)?.trim();
}

const cut = (text: string): string => (text.length > MAX_LISTED_VALUE ? `${text.slice(0, MAX_LISTED_VALUE - 1)}…` : text);

const plural = (count: number, one: string, many: string) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/**
 * The fields of the tool's result that say which rows were taken for totals, each only when it
 * has something to say: `total_rows_left_out` (or `total_rows_counted` with `include_total_rows`),
 * `possible_total_rows`, `printed_total_check`, and a note. They hold the file's text (labels,
 * values), so they reach events only inside the result, with `eventResults` (principle 9).
 */
export function totalsResultFields(report: TotalsReport | undefined): Record<string, unknown> {
  if (!report) return {};
  const notes: string[] = [];
  const fields: Record<string, unknown> = {};
  if (report.totals) {
    const { rows, count } = report.totals;
    const name = report.counted ? "total_rows_counted" : "total_rows_left_out";
    fields[name] = rows;
    if (count > rows.length) fields[`${name}_count`] = count;
    notes.push(report.counted
      ? `${plural(count, "total or subtotal row was", "total or subtotal rows were")} counted in the metrics, as include_total_rows asked.`
      : `${plural(count, "total or subtotal row was", "total or subtotal rows were")} left out of the metrics and rows_matched (rows_read counts them). include_total_rows: true counts them.`);
  }
  if (report.possible) {
    const { rows, count } = report.possible;
    fields.possible_total_rows = rows;
    if (count > rows.length) fields.possible_total_rows_count = count;
    notes.push(`${plural(count, "row looks", "rows look")} like a total but ${count === 1 ? "was" : "were"} counted in the metrics: possible_total_rows.`);
  }
  if (report.printed) fields.printed_total_check = report.printed;
  if (notes.length > 0) fields.total_rows_note = notes.join(" ");
  return fields;
}

/** A reference to one cell or a range of one sheet: B2, $B$2, B2:B9. */
const A1_REFERENCE = /^\$?([A-Z]{1,3})\$?(\d{1,7})(?::\$?([A-Z]{1,3})\$?(\d{1,7}))?$/;

const columnNumber = (letters: string) => [...letters].reduce((number, letter) => number * 26 + letter.charCodeAt(0) - 64, 0);

/**
 * Whether a cell's formula makes its row a total, for `DocumentMeta.totalHints` (src/xlsx.ts): one
 * call of SUM, SUBTOTAL or AGGREGATE, the whole formula, over the cells of the cell's own column,
 * two or more, all above it (or all below, for a total at the top). A structured reference to a
 * table's column (`SUBTOTAL(109,[Amount])`, which Excel writes in a table's totals row) counts; one
 * to the same row (`[@Amount]`) does not. Not a total: a row total (`SUM(B5:D5)`), a running
 * balance in another column (`SUM($B$2:B5)` in column C), a reference to another sheet or to a
 * name, and an average (SUBTOTAL 1 or 101, AGGREGATE 1), which is only a possible total. `column`
 * and `row` are the cell's, from 1. New in 0.99.15.
 */
export function isTotalFormula(formula: string, column: number, row: number): boolean {
  return totalFormulaOf(formula, column, row) !== undefined;
}

/**
 * `isTotalFormula`, with whether the total is a sum (`sum`): SUM, SUBTOTAL 9 or 109, AGGREGATE 9,
 * or a chain of the cells above joined by "+" (`B2+B3+B4`). A MAX, MIN or COUNT total is a total
 * row all the same, but no printed sum. A leading "+" (`=+SUM(B2:B9)`, as Lotus wrote it) is read
 * as nothing. Since 0.99.15.
 */
export function totalFormulaOf(formula: string, column: number, row: number): { sum: boolean } | undefined {
  if (formula.length > 2_000) return undefined;
  const text = formula.replace(/\s+/g, "").replace(/^=/, "").replace(/^\++/, "").replace(/_xlfn\./gi, "").toUpperCase();
  const call = /^(SUM|SUBTOTAL|AGGREGATE)\((.*)\)$/.exec(text);
  if (!call) return plusChain(text, column, row) ? { sum: true } : undefined;
  let args = call[2]!;
  // A call inside (ROUND, IF) is something else.
  if (/[()]/.test(args.replace(/\[[^\]]*\]/g, ""))) return undefined;
  let sum = true;
  if (call[1] !== "SUM") {
    // SUBTOTAL(function, refs…) and AGGREGATE(function, options, refs…): the function an average is not a total.
    const lead = call[1] === "SUBTOTAL" ? /^(\d{1,3}),/ : /^(\d{1,2}),(\d),/;
    const found = lead.exec(args);
    if (!found) return undefined;
    const fn = Number(found[1]);
    if (fn === 1 || fn === 101 || (call[1] === "AGGREGATE" && fn > 13)) return undefined;
    sum = fn === 9 || fn === 109;
    args = args.slice(found[0].length);
  }
  if (args.includes("[")) return /@|#THISROW/.test(args) ? undefined : { sum };
  if (args.includes("!") || args === "") return undefined;
  return sameColumnCells(args.split(","), column, row) ? { sum } : undefined;
}

/** Whether references (B2, B2:B9) are cells of the cell's own column, two or more, all above it or all below. */
function sameColumnCells(references: string[], column: number, row: number): boolean {
  let cells = 0;
  let above = false;
  let below = false;
  for (const arg of references) {
    const reference = A1_REFERENCE.exec(arg);
    if (!reference) return false;
    const from = Number(reference[2]);
    const to = reference[4] !== undefined ? Number(reference[4]) : from;
    if (columnNumber(reference[1]!) !== column || columnNumber(reference[3] ?? reference[1]!) !== column) return false;
    const [top, bottom] = from <= to ? [from, to] : [to, from];
    if (bottom < row) above = true;
    else if (top > row) below = true;
    else return false;
    cells += bottom - top + 1;
  }
  return cells >= 2 && above !== below;
}

/** A chain of single cells of the cell's own column joined by "+" (`B2+B3+B4`), two or more, all above it or all below. */
function plusChain(text: string, column: number, row: number): boolean {
  if (!text.includes("+") || text.length > 400) return false;
  const parts = text.split("+");
  return parts.length >= 2 && parts.every((part) => /^\$?[A-Z]{1,3}\$?\d{1,7}$/.test(part)) && sameColumnCells(parts, column, row);
}
