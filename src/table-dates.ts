// The dates of a table, as `aggregate_table` reads them: the order day and month are read in, the
// part of a date a group is keyed by, and the dates of filters, minimums and maximums. Split out of
// src/aggregate.ts in 0.99.15, and filled in by TOOLS-2 in 0.99.15: one reader of dates for
// filters, groups, minimums, maximums and the order of keys.
//
// The reader (`readDate`) takes ISO dates (2026-03-14, 2026/03/14, with a time or not) and dates
// written day and month first (14/03/2026, 14.03.2026, 14-03-2026, 2.4.2026, 01.03.26), with the
// same separator twice and a year of 2 or 4 digits, checked against the calendar: 31/04/2026 and
// 29/02/2025 are no dates. A value of two parts (14.03) is no date: it may well be a number.
//
// The order of day and month is decided once per column, from what the whole column proves, every
// row of it, before the filters, hidden rows and total rows included (decisions 7, 34, 35 and 38):
// 14/03/2026 can only be day first, 03/14/2026 only month first, 05/03/2026 can be either. See
// `TableDates` for the order of the decision.
import type { AggregateRequest } from "./aggregate.js";
import { columnLetter } from "./table-columns.js";
import { pipeCells, type TableKind, type TableRow } from "./table-rows.js";
import type { DateOrder, DocumentMeta } from "./types.js";
import { ROW_PREFIX } from "./workbook-lines.js";

export type { DateOrder } from "./types.js";
export const DATE_ORDERS: readonly DateOrder[] = ["day-first", "month-first"];

/** The order a date column is read in when nothing proves one: the default of `LargeFilesOptions.dateOrder`. */
export const DEFAULT_DATE_ORDER: DateOrder = "day-first";

/** A date column grouped by a part of its dates: `"Date:month"` groups 2026-03-14 under 2026-03. */
export type DatePart = "year" | "month" | "day";

/** An ISO date at the start of a value. Kept for the importers of 0.99.14; the reader is `readDate`. */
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
export type DateSettings = { asked?: DateOrder; forced?: DateOrder; fallback: DateOrder; formats?: DateFormatOrders };

/** A workbook's custom date formats, by the order they write day and month in (`DocumentMeta.dateFormats`). */
export type DateFormatOrders = { dayFirst: number; monthFirst: number };

/** A date order given from outside (an argument, an option, stored metadata), or undefined when it is not one. */
export function dateOrderOf(value: unknown): DateOrder | undefined {
  return typeof value === "string" && (DATE_ORDERS as readonly string[]).includes(value) ? value as DateOrder : undefined;
}

/** The settings of one `aggregate_table` call: its argument, the document's order, and the library's fallback. */
export function dateSettingsOf(meta: DocumentMeta, asked: DateOrder | undefined, fallback: DateOrder | undefined): DateSettings {
  const forced = dateOrderOf(meta.dateOrder);
  const formats = meta.dateFormats;
  return { ...(asked ? { asked } : {}), ...(forced ? { forced } : {}), fallback: fallback ?? DEFAULT_DATE_ORDER, ...(formats ? { formats } : {}) };
}

// ---------------------------------------------------------------------------------------------
// The reader.

/**
 * How a value reads as a date:
 * - `iso`: year first (2026-03-14), one reading, never a proof of an order;
 * - `day`: only day first fits (14/03/2026), a proof of day first;
 * - `month`: only month first fits (03/14/2026), a proof of month first;
 * - `both`: both fit and give two dates (05/03/2026): ambiguous;
 * - `same`: both fit and give the same date (05/05/2026): neither a proof nor ambiguous.
 * Each reading is a number of seconds from 1970-01-01 00:00 (the day's start for a date alone).
 */
export type DateReading = {
  kind: "iso" | "day" | "month" | "both" | "same";
  /** The date read day first (the only reading of `iso` and `same`), unless only month first fits. */
  dayFirst?: number;
  /** The date read month first (the only reading of `iso` and `same`), unless only day first fits. */
  monthFirst?: number;
  /** True when the value has a time of day: a date alone is the whole day. */
  timed: boolean;
  /** True when its year was written with 2 digits, and its century came from Excel's 2029 rule. */
  twoDigitYear: boolean;
  /**
   * True when the value, written with dashes and a year of 2 digits, also reads year first
   * (24-12-31 is 31 December 2024 as YY-MM-DD, DuckDB's first guess): it is read day, month, year,
   * and proves no order (since 0.99.15).
   */
  yearFirstFits?: boolean;
};

/** Direction marks and isolates, which a right-to-left export puts around a date: ignored, as in numbers. */
const MARKS = /[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g;
const HAS_MARK = /[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/;
/** Year first, 4 digits, the same separator twice, then a time and a zone, which is ignored (the time is as written). */
const YEAR_FIRST = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:(?:T|\s+)(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(?:\s*([ap])\.?m\.?)?)?(?:\s*(?:Z|[+-]\d{2}(?::?\d{2})?))?$/i;
/** Day and month first, in either order, the same separator twice, a year of 2 or 4 digits, then a time (fractions of a second, as .NET and Java write them, ignored). */
const DAY_MONTH = /^(\d{1,2})([./-])(\d{1,2})\2(\d{4}|\d{2})(?:(?:T|,?\s+)(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(?:\s*([ap])\.?m\.?)?)?$/i;

/** The days of a month of a year (Gregorian, leap years included). */
function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Days from 1970-01-01 to a date of the proleptic Gregorian calendar (H. Hinnant's days_from_civil). */
function daysFrom(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

/** The date of a count of days from 1970-01-01 (H. Hinnant's civil_from_days). */
function dateOf(days: number): [number, number, number] {
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  return [era * 400 + yoe + (month <= 2 ? 1 : 0), month, day];
}

/** The seconds of a date, or undefined when the calendar has no such day. */
function instant(year: number, month: number, day: number, seconds: number): number | undefined {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  return daysFrom(year, month, day) * 86_400 + seconds;
}

/** The seconds into the day of a time, or undefined when it is no time (25:00, 13 PM). */
function timeOf(hours: string | undefined, minutes: string | undefined, seconds: string | undefined, half: string | undefined): number | undefined {
  if (hours === undefined) return 0;
  let hour = Number(hours);
  const minute = Number(minutes);
  const second = seconds === undefined ? 0 : Number(seconds);
  if (half) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (half.toLowerCase() === "p" ? 12 : 0);
  }
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  return hour * 3600 + minute * 60 + second;
}

/** A year of 2 digits by Excel's 2029 rule, always in effect for dates imported: 00-29 are 2000-2029, 30-99 are 1930-1999. */
export function fullYear(year: string): number {
  const number = Number(year);
  return year.length === 2 ? (number <= 29 ? 2000 + number : 1900 + number) : number;
}

/**
 * How a value reads as a date (`DateReading`), or undefined when it is none. Direction marks and the
 * white space around it are ignored. A year written first has 4 digits: a year of 2 digits is never
 * read first, so 99-03-01 is no date, and 26-03-01 is read day, month, year (26 March 2001). Year
 * first is always year, month, day, never year, day, month.
 */
export function readDate(value: string): DateReading | undefined {
  let text = value;
  const first = text.charCodeAt(0);
  // Most cells are no dates: a cell that does not start with a digit is told at once, unless a mark
  // or a space comes first.
  if (!(first >= 48 && first <= 57)) {
    if (!(first === 32 || first === 9 || first === 0x200e || first === 0x200f || first === 0x061c || (first >= 0x202a && first <= 0x202e) || (first >= 0x2066 && first <= 0x2069))) return undefined;
    text = text.replace(MARKS, "").trim();
    if (!/^\d/.test(text)) return undefined;
  } else {
    // 1.2.26 is the shortest date; a short number is told at once.
    if (text.length < 6) return undefined;
    if (HAS_MARK.test(text) || /\s$/.test(text)) text = text.replace(MARKS, "").trim();
  }
  if (text.length < 6 || text.length > 40) return undefined;
  const iso = YEAR_FIRST.exec(text);
  if (iso) {
    const seconds = timeOf(iso[5], iso[6], iso[7], iso[8]);
    const at = seconds === undefined ? undefined : instant(Number(iso[1]), Number(iso[3]), Number(iso[4]), seconds);
    return at === undefined ? undefined : { kind: "iso", dayFirst: at, monthFirst: at, timed: iso[5] !== undefined, twoDigitYear: false };
  }
  const parts = DAY_MONTH.exec(text);
  if (!parts) return undefined;
  const seconds = timeOf(parts[5], parts[6], parts[7], parts[8]);
  if (seconds === undefined) return undefined;
  const a = Number(parts[1]);
  const b = Number(parts[3]);
  const year = fullYear(parts[4]!);
  const dayFirst = instant(year, b, a, seconds);
  const monthFirst = instant(year, a, b, seconds);
  const timed = parts[5] !== undefined;
  const twoDigitYear = parts[4]!.length === 2;
  const yearFirst = twoDigitYear && parts[2] === "-" && parts[1]!.length === 2 && instant(fullYear(parts[1]!), b, Number(parts[4]), 0) !== undefined ? { yearFirstFits: true } : {};
  if (dayFirst !== undefined && monthFirst !== undefined) {
    return { kind: dayFirst === monthFirst ? "same" : "both", dayFirst, monthFirst, timed, twoDigitYear, ...yearFirst };
  }
  if (dayFirst !== undefined) return { kind: "day", dayFirst, timed, twoDigitYear, ...yearFirst };
  if (monthFirst !== undefined) return { kind: "month", monthFirst, timed, twoDigitYear, ...yearFirst };
  return undefined;
}

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * A month (2026-03) or a year (2026) as a filter's value: the period from its first day to the day
 * after its last, in seconds. Read so only against a cell that is a date (since 0.99.15).
 */
export function periodOf(value: string): { from: number; to: number; month: boolean } | undefined {
  const text = value.replace(MARKS, "").trim();
  const month = /^(\d{4})[-/.](\d{1,2})$/.exec(text);
  if (month) {
    const year = Number(month[1]);
    const number = Number(month[2]);
    const from = instant(year, number, 1, 0);
    if (from === undefined) return undefined;
    return { from, to: from + daysInMonth(year, number) * 86_400, month: true };
  }
  const year = /^(\d{4})$/.exec(text);
  if (!year || Number(year[1]) < 1900 || Number(year[1]) > 2199) return undefined;
  const from = instant(Number(year[1]), 1, 1, 0)!;
  return { from, to: instant(Number(year[1]) + 1, 1, 1, 0)!, month: false };
}

/** A date as ISO text: 2026-03-14, or 2026-03-14 09:30 (and :15 for seconds) when it has a time. */
export function isoText(seconds: number, timed: boolean): string {
  const days = Math.floor(seconds / 86_400);
  const [year, month, day] = dateOf(days);
  const date = `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}`;
  if (!timed) return date;
  const rest = seconds - days * 86_400;
  const second = rest % 60;
  return `${date} ${pad(Math.floor(rest / 3600))}:${pad(Math.floor(rest / 60) % 60)}${second ? `:${pad(second)}` : ""}`;
}

/** A date read in an order: its seconds, or undefined when it does not fit that order. */
function readIn(reading: DateReading, order: DateOrder): number | undefined {
  return order === "day-first" ? reading.dayFirst : reading.monthFirst;
}

/**
 * Dates written day and month first anywhere in a line of text, for what the rest of a file
 * proves (`TableDates.fileLine`): not inside a longer run of digits and separators, so neither
 * 2026-03-14 nor 1.2.3.4 holds one.
 */
const DATE_IN_TEXT = /(?<![\d./-])\d{1,2}([./-])\d{1,2}\1(?:\d{4}|\d{2})(?![\d]|[./-]\d)/g;

// ---------------------------------------------------------------------------------------------
// What a column proves.

/** Distinct values of a column whose reading is kept; past it, a value is read each time. */
const MEMO_VALUES = 4_096;
/** Lines of proof listed per order, at most. */
const PROOF_LINES = 3;
/** Lenders a borrowing column names, at most (`borrowed_from`, decision 47). */
const LENDERS_LISTED = 3;
/** A column that is not used, whose first this many values that start with a digit are no dates, is no longer looked at. */
const DATELESS_AFTER = 1_000;
/** The share of a column's values that start with a digit that must be dates for it to lend its order to another column. */
const DATE_COLUMN_SHARE = 0.8;

/** What one column's values prove, counted over every row of the table. */
class ColumnEvidence {
  private readonly memo = new Map<string, DateReading | null>();
  /** Cells that fit only day first, only month first, both. */
  day = 0;
  month = 0;
  both = 0;
  twoDigitYears = 0;
  readonly dayLines: number[] = [];
  readonly monthLines: number[] = [];
  /** Values seen, those that start with a digit (a placeholder such as "n/a" does not), and those that were dates. */
  seen = 0;
  digitSeen = 0;
  dated = 0;
  /**
   * Proofs that also read year first (24-12-31): not counted as proofs. Each fits only day first
   * (one that fits only month first has a month over 12 in the middle, so never reads year first):
   * under month-first given, they are no dates. Their first lines, for `values_not_dates`.
   */
  yearFirst = 0;
  readonly yearFirstLines: number[] = [];
  /** True when the column was found to hold no dates, and is no longer looked at. */
  dateless = false;

  /**
   * Whether the column is a date column whose proofs another column may borrow: most of its values
   * that start with a digit are dates, and not all of them have a year of 2 digits (a version
   * number such as 2.14.10, or a code such as 10-15-22, reads as one).
   */
  get lends(): boolean {
    return this.dated > 0 && this.dated >= DATE_COLUMN_SHARE * this.digitSeen && this.dated > this.twoDigitYears;
  }

  read(text: string): DateReading | undefined {
    const known = this.memo.get(text);
    if (known !== undefined) return known ?? undefined;
    const reading = readDate(text);
    if (this.memo.size < MEMO_VALUES) this.memo.set(text, reading ?? null);
    return reading;
  }

  count(reading: DateReading, line: number): void {
    this.dated++;
    if (reading.twoDigitYear) this.twoDigitYears++;
    if (reading.yearFirstFits && (reading.kind === "day" || reading.kind === "month")) {
      this.yearFirst++;
      if (this.yearFirstLines.length < PROOF_LINES) this.yearFirstLines.push(line);
    } else if (reading.kind === "day") {
      this.day++;
      if (this.dayLines.length < PROOF_LINES) this.dayLines.push(line);
    } else if (reading.kind === "month") {
      this.month++;
      if (this.monthLines.length < PROOF_LINES) this.monthLines.push(line);
    } else if (reading.kind === "both") {
      this.both++;
    }
  }
}

/** Where a column's order came from (`basis` of the report). */
export type DateBasis = "column" | "table" | "file" | "fallback" | "forced" | "argument";

/**
 * The order a column's proofs decide (decision 7): the order most of them show, `both` when there
 * are as many of each (a tie), undefined when there is none.
 */
type Lean = DateOrder | "both";
function leanOf(day: number, month: number): Lean | undefined {
  if (day > 0 && month > 0) return day === month ? "both" : day > month ? "day-first" : "month-first";
  if (day > 0) return "day-first";
  return month > 0 ? "month-first" : undefined;
}

/**
 * A column that may lend its order to a column with no proof (decisions 34, 41 and 48): another
 * date column of the table (`column`, its index), a column of another table of the file (`table`,
 * its number, and `column`, its index there), or a workbook's custom date formats (`formats`). It
 * lends the order it decided by majority, not its cells; a column with as many proofs of each
 * order decides none, so is no lender. Its proof cells are counted for `borrow_conflict`, and the
 * first lines of each order kept, for `borrowed_from` (decision 47).
 */
type Lender = { lean: DateOrder; day: number; month: number; column?: number; table?: number; formats?: true; dayLines?: readonly number[]; monthLines?: readonly number[] };

/** What a column of another table of the file proves: its proof cells, and the first lines of each order. */
type FileTally = { day: number; month: number; dayLines: number[]; monthLines: number[] };

/** What the file's other tables prove: proof cells by table number and column, and what a table is called. */
type FileEvidence = { tables: Map<number, Map<number, FileTally>>; noun: "table" | "sheet" };

/** The order decided for a column. */
type Decision = {
  order: DateOrder | "conflict";
  /** The order ambiguous values of the column (and of its filters) are read in. */
  readAs: DateOrder;
  basis: DateBasis;
  assumed: boolean;
  /**
   * A conflict with as many proofs of each order: as no proof, so ambiguous values read by the
   * order borrowed, else the fallback (decision 53).
   */
  tie?: boolean;
  /** The fallback used while other columns (or the custom formats) were skipped as tied (decision 54). */
  tiedOnly?: true;
  /** Columns that decide opposite orders among the other date columns of the table, or in the rest of the file: none borrowed. */
  borrowConflict?: { from: "table" | "file"; day: number; month: number };
  /** With `basis` `table` or `file`: the lenders whose order was borrowed, all deciding it (decision 47). */
  lentBy?: Lender[];
  /**
   * An order borrowed from the table while other tables of the file (by number), or a workbook's
   * custom date formats, decide the opposite order: the table's order is kept (decision 40).
   */
  fileDisagrees?: { order: DateOrder; tables: number[]; formats: boolean; noun: "table" | "sheet" };
  /** With an order given (`forced`, `argument`): the order cells that fit only the other order were not read in. */
  strict?: DateOrder;
};

/** What a request does with its columns that may be dates (`TableDates.start`). */
export type DatesPlan = {
  /** The names of the table's columns. */
  header: string[];
  /** The filters: the column, the op and the value, or the column the value names. */
  filters: Array<{ column: number; op: string; value: string; against?: number }>;
  /** Columns grouped by a part of their dates (`Date:month`). */
  parts: number[];
  /** Columns of a `min` or `max` metric. */
  extremes: number[];
  /** Columns grouped by their whole value with the groups in the order of their keys. */
  keyed: number[];
};

/** How one column's dates were read, as the result says it (R2, decision 38). */
export type DateColumnReport = {
  order: DateOrder | "conflict";
  ambiguous_read_as: DateOrder;
  basis: DateBasis;
  proof_cells: number;
  ambiguous_cells: number;
  day_first?: { cells: number; lines: number[] };
  month_first?: { cells: number; lines: number[] };
  assumed: boolean;
  tie?: true;
  borrow_conflict?: { from: "table" | "file"; day_first_cells: number; month_first_cells: number };
  /**
   * With `basis` `table` or `file`: the columns the order was borrowed from (decision 47), those
   * with cells that fit only the other order first, at most 3 (`lenders_not_listed`, the others).
   * Each names a column of this table by its name (`column`), a column of another table of the file
   * by the table's number and the column's number from 1 (`table`, `column`), or the workbook's
   * custom date formats (`date_formats`); and how many of its cells fit only the other order, with
   * their first lines (`other_order_cells`, `lines`), or of its formats (`other_order_formats`).
   * Numbers and names of the header only: no cell text.
   */
  borrowed_from?: BorrowedFrom[];
  lenders_not_listed?: number;
  /** `tables`: left out when only the workbook's date formats decide the opposite order. */
  file_disagrees?: { order: DateOrder; tables?: number[]; date_formats?: true };
  two_digit_years?: number;
  values_not_dates?: { cells: number; lines: number[] };
};

/** A column a borrowing column's order came from (`DateColumnReport.borrowed_from`, decision 47). */
export type BorrowedFrom = { table?: number; column?: string | number; date_formats?: true; other_order_cells?: number; other_order_formats?: number; lines?: number[] };

/** How a filter's value was read as a date (R4, decision 38). Only values written day and month first are echoed. */
export type DateFilterEcho = { column: string; op: string; value: string; read_as: string | null; how: string };

/**
 * What the dates of a table say: the order used per column the request uses as dates, its basis and
 * proof, conflicts (R2), how each filter value written day and month first was read (R4), and one
 * sentence when an order was assumed, or the column is in conflict. Lines are line numbers only;
 * the proof lines stay out of the evidence of the result (src/evidence.ts), so citations do not change.
 */
export type DatesReport = { columns: Record<string, DateColumnReport>; filters: DateFilterEcho[]; note?: string };

const words = (order: DateOrder) => (order === "day-first" ? "day/month" : "month/day");
const other = (order: DateOrder): DateOrder => (order === "day-first" ? "month-first" : "day-first");

/**
 * The dates of one table, for one pass over its rows (the hook of the dates area, TOOLS-2):
 * - `start` is told what the request does with the columns (filters, groups by a part of a date,
 *   min and max, groups in the order of their keys), once the header is known;
 * - `observe` sees every row of the table, before filters and total rows, hidden rows included, to
 *   count what each column proves;
 * - `fileLine` sees the rows of the file's other tables, for what the rest of the file proves;
 * - `groupKey` gives the key a row is grouped under by a part of a date (ISO: 2026, 2026-03, 2026-03-14);
 * - `compare` and `compareCells` order a cell against a filter's value, or another cell, as dates;
 * - `extreme` gives the ISO text a `min` or `max` of dates compares; `sortKey` the key of a group;
 * - `rescan` asks for one more pass, once, when the order decided for a column differs from the one
 *   the pass read its ambiguous values in;
 * - `report` says what the result tells.
 *
 * The order of a column, decided once all its rows are seen:
 * 1. the `date_order` argument (`basis: "argument"`), else the order given at ingest
 *    (`basis: "forced"`): inference off, and cells that fit only the other order are no dates
 *    (`values_not_dates`);
 * 2. the column's own proof (`basis: "column"`). Proofs of both orders: `order: "conflict"`, each
 *    proof cell read the only way it fits, and the ambiguous ones by the order most proofs show
 *    (decision 7); as many of each (`tie`) counts as no proof: step 3 decides how its ambiguous
 *    ones are read (decision 53);
 * 3. else the order the other date columns of the table decide (`basis: "table"`), else the order
 *    the columns of the file's other tables and a workbook's custom date formats decide (`basis:
 *    "file"`). Each lends the order it decided by majority, so one typo cell does not stop it
 *    (decision 41); one with as many proofs of each decides none, so lends nothing and blocks
 *    nothing (decision 48). When two of them decide opposite orders, none is borrowed: the
 *    fallback, with `borrow_conflict`. The borrowing column names its lenders and their cells that
 *    fit only the other order, with their lines (`borrowed_from`, decision 47). An order borrowed
 *    from the table is kept when other tables of the file decide the opposite order, with
 *    `file_disagrees` (decision 40);
 * 4. else the fallback (`LargeFilesOptions.dateOrder`, day first by default), `assumed: true`.
 * The first pass reads ambiguous values in the order given, else the fallback; a second pass, never
 * a third, rereads them when a column used decides otherwise. New in 0.99.15.
 */
export class TableDates {
  /** What each column proves, by its index: shared with a second pass, which counts nothing again. */
  private readonly columns: Array<ColumnEvidence | undefined>;
  /** What the rest of the file proves: its other tables, and a workbook's custom date formats. */
  private readonly file: FileEvidence;
  private readonly decisions: Map<number, Decision>;
  /** Filter values read, by column and value. */
  private readonly values = new Map<string, DateReading | null>();
  private plan: DatesPlan | undefined;
  /** The columns the request may use as dates. Empty: this pass has nothing to do with dates. */
  private readonly used = new Set<number>();

  constructor(readonly settings: DateSettings, readonly previous?: TableDates) {
    this.columns = previous ? previous.columns : [];
    this.file = previous ? previous.file : { tables: new Map(), noun: "table" };
    this.decisions = previous ? previous.decisions : new Map();
  }

  /**
   * Whether a request may use dates, before its table's header is known: a filter whose value reads
   * as a date or may name a column, a group by a part of a date, a `min` or `max`, or groups in the
   * order of their keys. Only then are the file's other tables looked at (`fileLine`).
   */
  static mayUse(request: AggregateRequest): boolean {
    if ((request.filters ?? []).some((filter) => {
      const value = filter.value === undefined || filter.value === null ? "" : String(filter.value);
      return readDate(value) !== undefined || periodOf(value) !== undefined || ([">", ">=", "<", "<="].includes(filter.op) && !/^[\s\d.,+-]*$/.test(value));
    })) return true;
    if ((request.groupBy ?? []).some((column) => /:(?:year|month|day)\s*$/i.test(String(column)))) return true;
    if ((request.metrics ?? []).some((metric) => /^\s*(?:min|max)\s*:/i.test(String(metric)))) return true;
    return request.orderBy === "key" && (request.groupBy?.length ?? 0) > 0;
  }

  /**
   * The hook that sees the rows of the file's other tables, for a first pass of a request that may
   * use dates in a file of more than one table; undefined otherwise.
   */
  fileHook(request: AggregateRequest, kind: TableKind): ((text: string, table: number, line: number) => void) | undefined {
    if (this.previous || kind === "csv" || !TableDates.mayUse(request)) return undefined;
    this.file.noun = kind === "sheets" ? "sheet" : "table";
    return (text, table, line) => this.fileLine(text, table, line);
  }

  /** Told, once the header is known, what the request does with the columns that may be dates. */
  start(plan: DatesPlan): void {
    this.plan = plan;
    for (const filter of plan.filters) {
      if (filter.against !== undefined) {
        this.used.add(filter.column);
        this.used.add(filter.against);
      } else if (readDate(filter.value) !== undefined || periodOf(filter.value) !== undefined) {
        this.used.add(filter.column);
      }
    }
    for (const column of [...plan.parts, ...plan.extremes, ...plan.keyed]) this.used.add(column);
  }

  /** Sees a row of the table before its filters (and its total rows too): what each column proves. */
  observe(row: TableRow): void {
    if (this.previous || this.used.size === 0) return;
    const cells = row.cells;
    for (let index = 0; index < cells.length; index++) {
      const text = cells[index]!;
      if (text === "") continue;
      let evidence = this.columns[index];
      if (!evidence) evidence = this.columns[index] = new ColumnEvidence();
      if (evidence.dateless) continue;
      evidence.seen++;
      const code = text.charCodeAt(0);
      if (code >= 48 && code <= 57) evidence.digitSeen++;
      const reading = evidence.read(text);
      if (reading) evidence.count(reading, row.line);
      // Placeholders ("n/a", "—") do not make a column dateless: only values that start with a digit.
      else if (evidence.dated === 0 && evidence.digitSeen >= DATELESS_AFTER && !this.used.has(index)) evidence.dateless = true;
    }
  }

  /**
   * Sees a row of another table of the file (`table`, its number; `line`, its line): the dates it
   * holds that fit only one order, counted by column. Only a cell that is wholly a date counts, with
   * a year of 4 digits: a date inside a code, or a version number such as 2.14.10, proves nothing.
   * The row is split into cells as the chosen table's rows are (`pipeCells`: an escaped pipe `\|`
   * is no separator), so the columns are numbered alike.
   */
  fileLine(text: string, table = 0, line = 0): void {
    if (this.previous) return;
    DATE_IN_TEXT.lastIndex = 0;
    if (!DATE_IN_TEXT.test(text)) return;
    const cells = pipeCells(text.replace(ROW_PREFIX, ""));
    for (let index = 0; index < cells.length; index++) {
      const reading = readDate(cells[index]!);
      if (!reading || reading.twoDigitYear || (reading.kind !== "day" && reading.kind !== "month")) continue;
      let columns = this.file.tables.get(table);
      if (!columns) this.file.tables.set(table, columns = new Map());
      let tally = columns.get(index);
      if (!tally) columns.set(index, tally = { day: 0, month: 0, dayLines: [], monthLines: [] });
      if (reading.kind === "day") {
        tally.day++;
        if (tally.dayLines.length < PROOF_LINES) tally.dayLines.push(line);
      } else {
        tally.month++;
        if (tally.monthLines.length < PROOF_LINES) tally.monthLines.push(line);
      }
    }
  }

  /** The order given for the call or the file, which turns inference off. */
  private get strict(): DateOrder | undefined {
    return this.settings.asked ?? this.settings.forced;
  }

  /** The order this pass reads a column's ambiguous values in: the one decided, in a second pass. */
  private orderOf(column: number): DateOrder {
    if (this.previous) return this.decide(column).readAs;
    return this.strict ?? this.settings.fallback;
  }

  /** The order of a column, decided from everything the first pass saw (see the class). */
  private decide(column: number): Decision {
    const known = this.decisions.get(column);
    if (known) return known;
    const decision = this.decideNow(column);
    this.decisions.set(column, decision);
    return decision;
  }

  private decideNow(column: number): Decision {
    const { asked, forced, fallback } = this.settings;
    if (asked) return { order: asked, readAs: asked, basis: "argument", assumed: false, strict: asked };
    if (forced) return { order: forced, readAs: forced, basis: "forced", assumed: false, strict: forced };
    const own = this.columns[column];
    const day = own?.day ?? 0;
    const month = own?.month ?? 0;
    const lean = leanOf(day, month);
    if (lean && lean !== "both") return { order: day > 0 && month > 0 ? "conflict" : lean, readAs: lean, basis: "column", assumed: false };
    // A column whose own cells tie counts as no proof (decision 53): it borrows as one with none,
    // and keeps its tie.
    const borrowed = this.borrowFor(column, fallback);
    return lean === "both" ? { ...borrowed, order: "conflict", tie: true } : borrowed;
  }

  /** The order of a column with no proof of its own: the other date columns of the table, else the rest of the file, else the fallback. */
  private borrowFor(column: number, fallback: DateOrder): Decision {
    const table = this.borrow("table", this.tableLenders(column));
    if (!table) {
      return this.borrow("file", this.fileLenders())
        ?? { order: fallback, readAs: fallback, basis: "fallback", assumed: true, ...(this.tiedLenders(column) ? { tiedOnly: true as const } : {}) };
    }
    if (table.borrowConflict) return table;
    // The table wins over the file (decision 40), flagged when the file decides the opposite order.
    const opposite = other(table.readAs);
    const against = this.fileLenders().filter((lender) => lender.lean === opposite);
    if (against.length === 0) return table;
    const tables = [...new Set(against.flatMap((lender) => (lender.table === undefined ? [] : [lender.table])))].sort((a, b) => a - b);
    // `tables` may be empty: only the workbook's date formats decide the opposite order.
    return { ...table, fileDisagrees: { order: opposite, tables, formats: against.some((lender) => lender.formats), noun: this.file.noun } };
  }

  /**
   * The table's other date columns, with the order each decided: not a column of version numbers or
   * codes, nor one with as many proofs of each order, which decides none (decision 48).
   */
  private tableLenders(column: number): Lender[] {
    const lenders: Lender[] = [];
    this.columns.forEach((evidence, index) => {
      if (!evidence || index === column || !evidence.lends) return;
      const lean = leanOf(evidence.day, evidence.month);
      if (lean && lean !== "both") lenders.push({ lean, day: evidence.day, month: evidence.month, column: index, dayLines: evidence.dayLines, monthLines: evidence.monthLines });
    });
    return lenders;
  }

  /**
   * The columns of the file's other tables, and a workbook's custom date formats, with the order
   * each decided: not one with as many proofs of each order, which decides none (decision 48).
   */
  private fileLenders(): Lender[] {
    const lenders: Lender[] = [];
    for (const [table, columns] of this.file.tables) {
      for (const [column, { day, month, dayLines, monthLines }] of columns) {
        const lean = leanOf(day, month);
        if (lean && lean !== "both") lenders.push({ lean, day, month, table, column, dayLines, monthLines });
      }
    }
    const formats = this.settings.formats;
    const lean = formats ? leanOf(formats.dayFirst, formats.monthFirst) : undefined;
    if (formats && lean && lean !== "both") lenders.push({ lean, day: formats.dayFirst, month: formats.monthFirst, formats: true });
    return lenders;
  }

  /**
   * Whether a column of the table (but this one) or of the file's other tables, or the workbook's
   * custom date formats, shows both orders as often, so lent nothing (decision 54).
   */
  private tiedLenders(column: number): boolean {
    const tied = (day: number, month: number) => leanOf(day, month) === "both";
    if (this.columns.some((evidence, index) => evidence !== undefined && index !== column && evidence.lends && tied(evidence.day, evidence.month))) return true;
    for (const columns of this.file.tables.values()) {
      for (const { day, month } of columns.values()) if (tied(day, month)) return true;
    }
    const formats = this.settings.formats;
    return formats !== undefined && tied(formats.dayFirst, formats.monthFirst);
  }

  /**
   * The order lenders lend: undefined when none decided one; the fallback, flagged, when two decide
   * opposite orders (guardrail 2, decision 41).
   */
  private borrow(from: "table" | "file", lenders: Lender[]): Decision | undefined {
    if (lenders.length === 0) return undefined;
    const leans = new Set(lenders.map((lender) => lender.lean));
    if (leans.size > 1) {
      const fallback = this.settings.fallback;
      const day = lenders.reduce((sum, lender) => sum + lender.day, 0);
      const month = lenders.reduce((sum, lender) => sum + lender.month, 0);
      return { order: fallback, readAs: fallback, basis: "fallback", assumed: true, borrowConflict: { from, day, month } };
    }
    const order = lenders[0]!.lean;
    return { order, readAs: order, basis: from, assumed: false, lentBy: lenders };
  }

  /** A cell of a column read as a date in this pass: its seconds and whether it has a time, or undefined. */
  private cellDate(cell: string, column: number): { at: number; timed: boolean } | undefined {
    const evidence = this.columns[column];
    const reading = evidence ? evidence.read(cell) : readDate(cell);
    if (!reading) return undefined;
    const at = this.readingIn(reading, column);
    return at === undefined ? undefined : { at, timed: reading.timed };
  }

  /**
   * A reading in a column's order: ambiguous values in the order of the pass; a proof the only way it
   * fits, unless an order was given, which it does not fit (then it is no date).
   */
  private readingIn(reading: DateReading, column: number): number | undefined {
    if (reading.kind === "both") return readIn(reading, this.orderOf(column));
    const strict = this.strict;
    if (strict && (reading.kind === "day" || reading.kind === "month")) return readIn(reading, strict);
    return reading.dayFirst ?? reading.monthFirst;
  }

  /** A filter's value read as a date for a column, memoized by both. */
  private valueReading(value: string, column: number): DateReading | undefined {
    const key = `${column}\u0000${value}`;
    const known = this.values.get(key);
    if (known !== undefined) return known ?? undefined;
    const reading = readDate(value);
    if (this.values.size < MEMO_VALUES) this.values.set(key, reading ?? null);
    return reading;
  }

  /** The keys of groups by a part of a date, by column and part, then by cell: the order is the same for the whole pass. */
  private readonly keys = new Map<string, Map<string, string>>();

  /** The value a cell is grouped under for a part of its date (ISO), or the cell itself when it is no date. */
  groupKey(cell: string, part: DatePart, column: number): string {
    const name = `${column}:${part}`;
    let keys = this.keys.get(name);
    if (!keys) this.keys.set(name, keys = new Map());
    const known = keys.get(cell);
    if (known !== undefined) return known;
    const date = this.cellDate(cell, column);
    let key = cell;
    if (date) {
      const iso = isoText(date.at, false);
      key = part === "year" ? iso.slice(0, 4) : part === "month" ? iso.slice(0, 7) : iso;
    }
    if (keys.size < MEMO_VALUES) keys.set(cell, key);
    return key;
  }

  /**
   * The order of a cell against a filter's value as dates (-1, 0 or 1), null when the value is a
   * date and the cell is not (it matches only `!=`), or undefined when the value is no date (then
   * they compare as numbers or text). A date alone is the whole day: against 2026-03-31, a cell of
   * 2026-03-31 17:30 is 0 (inside), so `<=` keeps it and `>` does not. A cell of a date alone
   * against a value with a time counts from the day's start.
   */
  compare(cell: string, value: string, column: number): number | null | undefined {
    const reading = this.valueReading(value, column);
    if (!reading) {
      // A month or a year (2026-03, 2026) against a date column: the cell inside it is 0, before
      // it -1, after it 1. A cell of that column that is no date then is not compared; any other
      // column compares the value as a number or text, as before.
      const period = periodOf(value);
      if (!period) return undefined;
      const date = this.cellDate(cell, column);
      if (date) return date.at < period.from ? -1 : date.at >= period.to ? 1 : 0;
      return (this.columns[column]?.dated ?? 0) > 0 ? null : undefined;
    }
    const wanted = this.readingIn(reading, column);
    if (wanted === undefined) return undefined;
    const date = this.cellDate(cell, column);
    if (!date) return null;
    if (reading.timed) return Math.sign(date.at - wanted);
    return date.at < wanted ? -1 : date.at >= wanted + 86_400 ? 1 : 0;
  }

  /** The order of two cells of a row as dates (a filter whose value names a column), or undefined when either is no date. */
  compareCells(left: string, leftColumn: number, right: string, rightColumn: number): number | undefined {
    const a = this.cellDate(left, leftColumn);
    const b = a && this.cellDate(right, rightColumn);
    return a && b ? Math.sign(a.at - b.at) : undefined;
  }

  /** The ISO text a `min` or `max` of dates compares for a cell that is not a number, or undefined when it is no date. */
  extreme(raw: string, column: number): string | undefined {
    const date = this.cellDate(raw, column);
    return date ? isoText(date.at, date.timed) : undefined;
  }

  /** The key a group of a column is sorted by when the groups are in the order of their keys: ISO for a date. */
  sortKey(value: string, column: number): string | undefined {
    const date = this.cellDate(value, column);
    return date ? isoText(date.at, date.timed) : undefined;
  }

  /** Whether a column holds values written day and month first. */
  private hasDayMonth(column: number): boolean {
    const evidence = this.columns[column];
    return evidence !== undefined && evidence.day + evidence.month + evidence.both + evidence.yearFirst > 0;
  }

  /**
   * True when the rows must be read once more: a column used reads its ambiguous values (cells, or
   * a filter's value) in another order than the one decided. Never in a second pass.
   */
  rescan(): boolean {
    if (this.previous || this.used.size === 0 || this.strict) return false;
    const tentative = this.settings.fallback;
    const ambiguousValue = new Set(this.plan!.filters.flatMap((filter) => (filter.against === undefined && readDate(filter.value)?.kind === "both" ? [filter.column] : [])));
    for (const column of this.used) {
      if ((this.columns[column]?.both ?? 0) === 0 && !ambiguousValue.has(column)) continue;
      if (this.decide(column).readAs !== tentative) return true;
    }
    return false;
  }

  /** What the result says of the dates, or undefined when no column used holds dates written day and month first. */
  report(): DatesReport | undefined {
    const plan = this.plan;
    if (!plan || this.used.size === 0) return undefined;
    const names = new Map<number, string>();
    const nameOf = (column: number) => {
      let name = names.get(column);
      if (name === undefined) {
        const given = plan.header[column] ?? columnLetter(column + 1);
        name = plan.header.indexOf(given) === column ? given : `${given} (${columnLetter(column + 1)})`;
        names.set(column, name);
      }
      return name;
    };
    const columns: Record<string, DateColumnReport> = {};
    const notes: string[] = [];
    for (const column of [...this.used].sort((a, b) => a - b)) {
      if (!this.hasDayMonth(column)) continue;
      const evidence = this.columns[column]!;
      const decision = this.decide(column);
      const name = nameOf(column);
      const misfits = decision.strict ? misfitsOf(evidence, decision.strict) : undefined;
      const lent = decision.lentBy ? lentOf(decision.lentBy, decision.readAs, nameOf) : undefined;
      columns[name] = {
        order: decision.order,
        ambiguous_read_as: decision.readAs,
        basis: decision.basis,
        proof_cells: evidence.day + evidence.month,
        ambiguous_cells: evidence.both,
        ...(evidence.day > 0 ? { day_first: { cells: evidence.day, lines: [...evidence.dayLines] } } : {}),
        ...(evidence.month > 0 ? { month_first: { cells: evidence.month, lines: [...evidence.monthLines] } } : {}),
        assumed: decision.assumed,
        ...(decision.tie ? { tie: true as const } : {}),
        ...(decision.borrowConflict ? { borrow_conflict: { from: decision.borrowConflict.from, day_first_cells: decision.borrowConflict.day, month_first_cells: decision.borrowConflict.month } } : {}),
        ...(lent ? { borrowed_from: lent.listed.map((lender) => lender.report) } : {}),
        ...(lent && lent.notListed > 0 ? { lenders_not_listed: lent.notListed } : {}),
        ...(decision.fileDisagrees ? { file_disagrees: { order: decision.fileDisagrees.order, ...(decision.fileDisagrees.tables.length > 0 ? { tables: decision.fileDisagrees.tables } : {}), ...(decision.fileDisagrees.formats ? { date_formats: true as const } : {}) } } : {}),
        ...(evidence.twoDigitYears > 0 ? { two_digit_years: evidence.twoDigitYears } : {}),
        ...(misfits && misfits.cells > 0 ? { values_not_dates: misfits } : {}),
      };
      const note = noteOf(name, decision, evidence, lent?.listed, this.file.noun);
      if (note) notes.push(note);
    }
    const filters: DateFilterEcho[] = [];
    for (const filter of plan.filters) {
      if (filter.against !== undefined) continue;
      const period = readDate(filter.value) ? undefined : periodOf(filter.value);
      if (period && (this.columns[filter.column]?.dated ?? 0) > 0) {
        filters.push({ column: nameOf(filter.column), op: filter.op, value: filter.value, read_as: `${isoText(period.from, false)} to ${isoText(period.to - 86_400, false)}`, how: `a ${period.month ? "month" : "year"}: = is inside it, >= from its first day, <= to its last day` });
        continue;
      }
      const reading = readDate(filter.value);
      if (!reading || reading.kind === "iso") continue;
      filters.push(this.echo(filter, reading, nameOf(filter.column)));
    }
    if (Object.keys(columns).length === 0 && filters.length === 0) return undefined;
    return { columns, filters, ...(notes.length > 0 ? { note: notes.join(" ") } : {}) };
  }

  /** How a filter's value written day and month first was read (R4). */
  private echo(filter: DatesPlan["filters"][number], reading: DateReading, column: string): DateFilterEcho {
    const decision = this.decide(filter.column);
    const at = this.readingIn(reading, filter.column);
    const base = { column, op: filter.op, value: filter.value };
    if (at === undefined) {
      const fits = reading.kind === "day" ? "day-first" : "month-first";
      return { ...base, read_as: null, how: `only ${fits} fits, not the order ${decision.strict} given: compared as text` };
    }
    const read_as = isoText(at, reading.timed);
    if (reading.kind === "same") return { ...base, read_as, how: "the same date either way" };
    if (reading.kind !== "both") return { ...base, read_as, how: `only ${reading.kind === "day" ? "day-first" : "month-first"} fits` };
    const order = decision.readAs;
    const how = decision.basis === "argument" ? `${order}, as date_order says`
      : decision.basis === "forced" ? `${order}, the order the file was uploaded with`
        : decision.basis === "column" ? (decision.order === "conflict" ? `${order}, as most of the column's dates prove` : `${order}, as the column's dates prove`)
          : decision.basis === "table" ? `${order}, as the table's other date columns prove`
            : decision.basis === "file" ? `${order}, as the file's other dates prove`
              : `${order}, the default: no date of the column shows the order`;
    return { ...base, read_as, how };
  }
}

/**
 * The cells of a column that fit only the order other than the one given, so are no dates, with
 * their first lines: the proofs of that order, and under month-first the YY-MM-DD cells (which
 * fit only day first besides year first).
 */
function misfitsOf(evidence: ColumnEvidence, strict: DateOrder): { cells: number; lines: number[] } {
  if (strict === "day-first") return { cells: evidence.month, lines: [...evidence.monthLines] };
  return { cells: evidence.day + evidence.yearFirst, lines: [...evidence.dayLines, ...evidence.yearFirstLines].sort((a, b) => a - b).slice(0, PROOF_LINES) };
}

/**
 * What the result says of a column whose order was assumed, is in conflict, or was given with
 * cells that do not fit it, followed by the sentence of its YY-MM-DD cells; undefined when there
 * is nothing to say.
 */
function noteOf(name: string, decision: Decision, evidence: ColumnEvidence, lent: ListedLender[] | undefined, noun: "table" | "sheet"): string | undefined {
  const column = JSON.stringify(name);
  const sentences = [orderNote(column, decision, evidence, lent, noun), lentNote(column, decision, evidence, lent, noun), yearFirstNote(column, decision, evidence)].filter((sentence): sentence is string => sentence !== undefined);
  return sentences.length > 0 ? sentences.join(" ") : undefined;
}

/**
 * The sentence of a column whose order was assumed, is in conflict (a tie included, decision 53),
 * was given with proofs that do not fit it, or was borrowed from the table while other tables of
 * the file decide the opposite order (decision 40: table numbers only, no cell text); undefined
 * otherwise. A tie, or an order the file disagrees with, names in the same sentence the lenders
 * with cells that fit only the other order.
 */
function orderNote(column: string, decision: Decision, evidence: ColumnEvidence, lent: ListedLender[] | undefined, noun: "table" | "sheet"): string | undefined {
  if (decision.strict) {
    // The proofs of the other order are no dates; the YY-MM-DD cells have their own sentence.
    const cells = decision.strict === "day-first" ? evidence.month : evidence.day;
    if (cells === 0) return undefined;
    return `${cells} ${cells === 1 ? "cell" : "cells"} of ${column} ${cells === 1 ? "fits" : "fit"} only ${words(other(decision.strict))}, not the ${words(decision.strict)} order given, so ${cells === 1 ? "it was not read as a date" : "they were not read as dates"} (values_not_dates); if the answer depends on ${cells === 1 ? "it" : "them"}, say so.`;
  }
  if (decision.order === "conflict" && !decision.tie) {
    return `Column ${column} mixes date orders: ${evidence.day} ${evidence.day === 1 ? "cell fits" : "cells fit"} only day/month and ${evidence.month} only month/day, each read the only way it fits, and the ${evidence.both} that fit both were read ${words(decision.readAs)}, as most proofs show; if the answer depends on them, say so.`;
  }
  if (decision.tie) {
    // With no cell that fits both, every cell was read the only way it fits: nothing to say.
    if (evidence.both === 0) return undefined;
    const disagree = disagreeOf(decision);
    const how = decision.basis === "fallback"
      ? `the default${decision.borrowConflict ? `, as ${conflictWhere(decision.borrowConflict.from)} prove both orders` : decision.tiedOnly ? ", as the other dates of this table and file show both orders equally too" : ""}`
      : `${sourceOf(decision, lent, noun)}${disagree ? `, but ${disagree}` : ""}`;
    return `Column ${column} has as many cells that fit only day/month as only month/day (${evidence.day} each), so the ${evidence.both} that fit both were read ${words(decision.readAs)}, ${how}; say so in your answer if it depends on them.`;
  }
  const disagree = disagreeOf(decision);
  if (disagree && evidence.both > 0) {
    return `Column ${column} was read ${words(decision.readAs)}, ${sourceOf(decision, lent, noun)}, but ${disagree}; if the answer depends on these dates, say so.`;
  }
  if (!decision.assumed || evidence.both === 0) return undefined;
  const wrong = `if the file uses ${words(other(decision.readAs))} dates, these dates are wrong: say so in your answer.`;
  if (decision.borrowConflict) {
    return `No cell of ${column} shows whether it is day/month or month/day, and ${conflictWhere(decision.borrowConflict.from)} prove both orders, so its dates were read ${words(decision.readAs)}, the default; ${wrong}`;
  }
  if (decision.tiedOnly) {
    return `The other dates of this table and file show both orders equally, so the dates of ${column} were read ${words(decision.readAs)}, the default; ${wrong}`;
  }
  return `No date of ${column} or of this file shows whether it is day/month or month/day, so its dates were read ${words(decision.readAs)}, the default; ${wrong}`;
}

/** Where lenders that decide opposite orders were (`borrow_conflict`), as the sentence says it. */
function conflictWhere(from: "table" | "file"): string {
  return from === "table" ? "the other date columns of this table" : "the other dates of this file";
}

/**
 * What decided a borrowed order, as the sentence says it: the lenders with cells that fit only
 * the other order, by name or number, with the count and lines of those cells (decision 47), else
 * the other date columns of the table, or the other dates of the file.
 */
function sourceOf(decision: Decision, lent: ListedLender[] | undefined, noun: "table" | "sheet"): string {
  const odd = oddOf(lent, noun);
  if (odd) {
    return `as ${odd.columns} ${odd.one ? "proves" : "prove"} (though ${odd.cells} of ${odd.one ? "its" : "their"} cells ${odd.cells === 1 ? "fits" : "fit"} only ${words(other(decision.readAs))}, ${odd.where})`;
  }
  return decision.basis === "table" ? "as the other date columns of this table prove" : "as the other dates of this file prove";
}

/** The other tables of the file, or the workbook's date formats, that decide the opposite order (decision 40), as the sentence says them; undefined when none. */
function disagreeOf(decision: Decision): string | undefined {
  if (!decision.fileDisagrees) return undefined;
  const { order, tables, formats, noun } = decision.fileDisagrees;
  const most = tables.length > 0 ? `most dates of ${noun}${tables.length === 1 ? "" : "s"} ${listOf(tables.map(String))} of this file that show the order` : undefined;
  return most && formats ? `${most}, and the workbook's date formats, are ${words(order)}` : most ? `${most} are ${words(order)}` : `the workbook's date formats are ${words(order)}`;
}

/** A lender as the result names it (`borrowed_from`), with what its sentence needs. */
type ListedLender = { report: BorrowedFrom; odd: number; oddLines: readonly number[]; lender: Lender; name?: string };

/**
 * The lenders a borrowing column names (decision 47): those with cells (or custom formats) that
 * fit only the other order first (most first), then in the order of their tables and columns; at
 * most `LENDERS_LISTED`, and how many more lent.
 */
function lentOf(lenders: Lender[], order: DateOrder, nameOf: (column: number) => string): { listed: ListedLender[]; notListed: number } {
  const all = lenders.map((lender, at): ListedLender & { at: number; rank: number } => {
    const odd = order === "day-first" ? lender.month : lender.day;
    const oddLines = (order === "day-first" ? lender.monthLines : lender.dayLines) ?? [];
    // The custom formats are sorted by their formats of the other order, but have no cells to name.
    if (lender.formats) return { at, rank: odd, odd: 0, oddLines: [], lender, report: { date_formats: true, other_order_formats: odd } };
    const name = lender.table === undefined ? nameOf(lender.column!) : undefined;
    const where: BorrowedFrom = lender.table === undefined ? { column: name! } : { table: lender.table, column: lender.column! + 1 };
    return { at, rank: odd, odd, oddLines, lender, ...(name !== undefined ? { name } : {}), report: { ...where, other_order_cells: odd, ...(odd > 0 ? { lines: [...oddLines] } : {}) } };
  });
  all.sort((a, b) => b.rank - a.rank || a.at - b.at);
  const listed = all.slice(0, LENDERS_LISTED).map(({ at: _at, rank: _rank, ...rest }) => rest);
  return { listed, notListed: all.length - listed.length };
}

/**
 * The listed lenders with cells that fit only the other order, as a sentence names them: the
 * columns by name or number, the count of those cells, and where they are (`first lines` only
 * when some of their lines are not listed); undefined when none has such cells.
 */
function oddOf(lent: ListedLender[] | undefined, noun: "table" | "sheet"): { columns: string; one: boolean; cells: number; where: string } | undefined {
  const odd = (lent ?? []).filter((lender) => lender.odd > 0);
  if (odd.length === 0) return undefined;
  const cells = odd.reduce((sum, lender) => sum + lender.odd, 0);
  const all = [...new Set(odd.flatMap((lender) => lender.oddLines))].sort((a, b) => a - b);
  const lines = all.slice(0, PROOF_LINES);
  // A lender keeps the first lines of its odd cells only: more cells than lines means some are not known.
  const capped = all.length > lines.length || odd.some((lender) => lender.odd > lender.oddLines.length);
  const inTable = odd.every((lender) => lender.lender.table === undefined);
  const columns = inTable
    ? `${odd.length === 1 ? "column" : "columns"} ${listOf(odd.map((lender) => JSON.stringify(lender.name)))} of this table`
    : `${listOf(odd.map((lender) => `column ${lender.lender.column! + 1} of ${noun} ${lender.lender.table}`))} of this file`;
  const where = lines.length === 1 && !capped ? `line ${lines[0]}` : `${capped ? "first lines" : "lines"} ${listOf(lines.map(String))}`;
  return { columns, one: odd.length === 1, cells, where };
}

/**
 * The sentence of a column that borrowed its order from columns with cells that fit only the other
 * order (decision 47): the columns by name or number, the count of those cells and their lines; no
 * cell text. Undefined when no listed lender has such cells, the column has no cell that fits both
 * orders, or its order sentence names them already (a tie, or an order the file disagrees with).
 */
function lentNote(column: string, decision: Decision, evidence: ColumnEvidence, lent: ListedLender[] | undefined, noun: "table" | "sheet"): string | undefined {
  if (evidence.both === 0 || decision.tie || decision.fileDisagrees) return undefined;
  const odd = oddOf(lent, noun);
  if (!odd) return undefined;
  return `Column ${column} was read ${words(decision.readAs)}, borrowed from ${odd.columns}, whose dates are mostly ${words(decision.readAs)}, but ${odd.cells} of ${odd.one ? "its" : "their"} cells ${odd.cells === 1 ? "fits" : "fit"} only ${words(other(decision.readAs))} (${odd.where}); if the answer depends on these dates, say so.`;
}

/** Items joined as a sentence lists them: "2", "2 and 4", "2, 3 and 4". */
function listOf(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * The sentence of a column whose dates also read year first (24-12-31), by what became of them:
 * read day, month, year, or, under month-first given, which they do not fit, no dates. Undefined
 * when there are none.
 */
function yearFirstNote(column: string, decision: Decision, evidence: ColumnEvidence): string | undefined {
  const cells = evidence.yearFirst;
  if (cells === 0) return undefined;
  const subject = `${cells} ${cells === 1 ? "cell" : "cells"} of ${column} could also be year-month-day with a year of 2 digits (24-12-31)`;
  if (decision.strict === "month-first") {
    return `${subject}: ${cells === 1 ? "it does" : "they do"} not fit the month/day order given, so ${cells === 1 ? "it was not read as a date" : "they were not read as dates"} (values_not_dates); if the file writes the year first, these dates are missing: say so in your answer.`;
  }
  return `${subject}: ${cells === 1 ? "it was" : "they were"} read day, month, year, and ${cells === 1 ? "proves" : "prove"} no order; if the file writes the year first, these dates are wrong: say so in your answer.`;
}

/** The fields of the tool's result that say how the dates of the table were read (`TableDates.report`): none for a table with no such dates. */
export function datesResultFields(report: DatesReport | undefined): Record<string, unknown> {
  if (!report) return {};
  return {
    ...(Object.keys(report.columns).length > 0 ? { date_order: report.columns } : {}),
    ...(report.filters.length > 0 ? { date_filters: report.filters } : {}),
    ...(report.note ? { date_note: report.note } : {}),
  };
}
