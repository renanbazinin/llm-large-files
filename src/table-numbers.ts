// The numbers of a table, as `aggregate_table` reads them: a cell read as a number, a value as it
// is compared and grouped, the decimals a cell is written with, and the sum of a metric. Split out
// of src/aggregate.ts in 0.99.15 so that the work on numbers has a file of its own. Since 0.99.15:
// - direction marks and every minus sign of Unicode's lenient set are read (TOOLS-8);
// - sums are exact, and an average is shown to the input's decimals plus 2 (LP-6);
// - the numbers a workbook stores as text, and the cached zeros of formulas a workbook never
//   calculated, are left out of the metrics as Excel's SUM leaves them out, and always reported;
// - samples of the cells that are not numbers, currencies mixed in one sum, and cells a filter
//   could not compare are reported.
import { cellLookup } from "./meta-fields.js";
import type { DocumentMeta } from "./types.js";
import { composed, foldCase, sliceWhole } from "./text.js";

/** A value is compared and grouped by its first this many characters. */
export const MAX_VALUE = 500;
/** Samples of the cells left out, per metric or column, at most. */
const MAX_SAMPLES = 3;
/** A sample's value is cut to this many characters. */
const MAX_SAMPLE = 40;

/**
 * The direction marks of Unicode (`[:Bidi_Control:]`): ALM, LRM, RLM, the embeddings and overrides
 * (U+202A-U+202E) and the isolates (U+2066-U+2069). ICU ignores them when it reads a number, even
 * in its strict mode. Hebrew text puts them around numbers and before a minus ("‎-100").
 */
const DIRECTION_MARKS = /[؜‎‏‪-‮⁦-⁩]/g;
/**
 * The minus signs of CLDR's lenient set besides the hyphen: U+2010-U+2012 (hyphens), U+2013 (en
 * dash), U+2212 (the minus sign of Swedish and other locales), U+FE63, U+FF0D, U+207B, U+208B and
 * U+2796. Not the em dash (U+2014): CLDR leaves it out, and a table writes "—" for nothing.
 */
const MINUS_SIGNS = /[‐-–−﹣－⁻₋➖]/g;
/** A value whose digits start with a zero followed by a digit: an identifier ("012345678"), not a number. */
const LEADING_ZERO = /^[+-]?0\d/;
/** A time of day or a duration as a cell writes it: 36:00, 7:30:15. */
const TIME_LIKE = /^-?\d+:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/** A value without its direction marks. */
export const withoutMarks = (value: string): string => (value.includes("‎") || value.includes("‏") || /[؜‪-‮⁦-⁩]/.test(value) ? value.replace(DIRECTION_MARKS, "") : value);

/**
 * The currency each sign or code stands for, as `currencies` names it. "US$" is how Intl writes a
 * dollar in pt-BR and ar-EG, "￥" (U+FFE5) a yen in ja-JP. The Hebrew words for a shekel, "שקל" and
 * "שקלים", are ₪ too (the longer first in `CURRENCY`, so that "שקלים" is read whole).
 */
const CURRENCY_OF: Record<string, string> = { "₪": "₪", ILS: "₪", NIS: "₪", 'ש"ח': "₪", "ש״ח": "₪", "שקל": "₪", "שקלים": "₪", $: "$", US$: "$", USD: "$", C$: "C$", CAD: "C$", A$: "A$", AUD: "A$", "€": "€", EUR: "€", "£": "£", GBP: "£", "¥": "¥", "￥": "¥", JPY: "¥", "₹": "₹" };
const CURRENCY = String.raw`US\$|C\$|A\$|[$€£¥￥₪₹]|USD|CAD|AUD|EUR|GBP|JPY|ILS|NIS|ש"ח|ש״ח|שקלים|שקל`;
const LEADING_CURRENCY = new RegExp(String.raw`^([-+]?)\s*(${CURRENCY})\s*`, "i");
/** A currency or a percent sign after the number, and a minus after it ("1,234.50 ₪-"). */
const TRAILING_CURRENCY = new RegExp(String.raw`\s*(${CURRENCY}|%)(\s*-)?$`, "i");

/** A number cell as it was read: its value, the decimals it is written with, and its currency sign. */
export type NumberReading = { value: number; decimals: number; currency?: string };

/** The last cell read, and what it read as: a metric reads a cell, then adds it. */
let lastRaw: string | undefined;
let lastReading: NumberReading | undefined;

/**
 * A number as a person writes it in a table: "1,234.5", "-12", "(1,200)" for a negative, "₪4,750",
 * "$ 12.00", "12%" (12), "1.5e3", "1 234" with a space or a no-break space between thousands.
 * A value with a comma and no dot is taken for thousands when the comma is followed by three digits
 * ("4,750"), and for a decimal comma otherwise ("12,5"). Undefined for anything else: digits spaced
 * another way are a date or a phone number ("2026 03 14", "052 123 4567"), not a number.
 *
 * Since 0.99.15 (TOOLS-8): direction marks anywhere are ignored ("‏1,234.50 ‏₪", as Intl writes a
 * Hebrew amount), every minus sign of CLDR's lenient set is a minus (U+2212, the en dash and 8
 * others, not the em dash), and so is a minus after the number ("1,234.50-", as ERP and bank
 * exports write a credit), after its currency sign is taken off.
 */
export function readNumber(raw: string): NumberReading | undefined {
  if (raw === lastRaw) return lastReading;
  const reading = readNumberOnce(raw);
  lastRaw = raw;
  lastReading = reading;
  return reading;
}

/** Digits, with a minus before them and a point inside them: most cells of a table, read without the patterns below. */
const PLAIN_NUMBER = /^-?\d+(?:\.(\d+))?$/;

function readNumberOnce(raw: string): NumberReading | undefined {
  const plain = raw.length <= 20 ? PLAIN_NUMBER.exec(raw) : null;
  if (plain) {
    const value = Number(raw);
    return Number.isFinite(value) ? { value, decimals: plain[1]?.length ?? 0 } : undefined;
  }
  let text = withoutMarks(raw).trim();
  if (!text || text.length > 64) return undefined;
  text = text.replace(MINUS_SIGNS, "-");
  let negative = false;
  // Currency signs and codes, before or after, and a percent sign after: outside brackets
  // ("₪(1,234.50)", "(100)%") or inside them ("(₪1,234.50)").
  let currency: string | undefined;
  const strip = (value: string) => value.replace(LEADING_CURRENCY, (_found, sign: string, symbol: string) => {
    currency ??= CURRENCY_OF[symbol.toUpperCase()] ?? CURRENCY_OF[symbol];
    return sign === "-" ? "-" : "";
  }).replace(TRAILING_CURRENCY, (_found, symbol: string, minus: string | undefined) => {
    if (symbol !== "%") currency ??= CURRENCY_OF[symbol.toUpperCase()] ?? CURRENCY_OF[symbol];
    return minus ? "-" : "";
  });
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = strip(text.slice(1, -1).trim());
  } else {
    text = strip(text);
    if (/^\(.*\)$/.test(text)) {
      negative = true;
      text = text.slice(1, -1).trim();
    }
  }
  let minus = false;
  if (text.startsWith("-")) {
    // A minus sign inside brackets says the same as the brackets: "(-100)" is -100, not 100.
    minus = true;
    text = text.slice(1).trim();
  } else if (text.startsWith("+")) {
    text = text.slice(1).trim();
  }
  // A minus after the number ("1,234.50-", "100- ₪"), once: "-100-" is not a number.
  if (text.length > 1 && text.endsWith("-") && /\d$/.test(text.slice(0, -1).trimEnd())) {
    if (minus) return undefined;
    minus = true;
    text = text.slice(0, -1).trimEnd();
  }
  if (minus) negative = true;
  // A space (a no-break or a thin one too) or an apostrophe is read only between thousands: after
  // one to three digits, before each group of three. Taken out wherever it was, "2026 03 14" was
  // the number 20260314, and a column of phone numbers was summed. The apostrophe may be U+2019 or
  // U+02BC, as Swiss amounts are written ("1’234.50", since 0.99.15); one before the digits
  // ("'1500", Excel's mark of text) is no number.
  if (/[\s'’ʼ]/.test(text)) {
    if (!/^\d{1,3}(?:[\s'’ʼ]\d{3})+(?:[.,]\d+)?$/.test(text)) return undefined;
    text = text.replace(/[\s'’ʼ]/g, "");
  }
  // Thousands never start with "0,": "0,500" is a half, with a decimal comma.
  if (/^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(text)) text = text.replace(/,/g, "");
  else if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(text)) text = text.replace(/\./g, "").replace(",", ".");
  else if (/^\d+,\d+$/.test(text)) text = text.replace(",", ".");
  const match = /^(?:\d+\.?(\d*)|\.(\d+))(?:e([-+]?\d+))?$/i.exec(text);
  if (!match) return undefined;
  const value = Number(text);
  if (!Number.isFinite(value)) return undefined;
  // The decimals as written, less the exponent: "1.5e3" has none, "1.2e-5" has 6.
  const decimals = Math.max(0, (match[1] ?? match[2] ?? "").length - Number(match[3] ?? 0));
  return { value: negative ? -value : value, decimals, ...(currency ? { currency } : {}) };
}

/** `readNumber`'s value: the number of a cell, or undefined when it is not one. */
export function parseNumber(raw: string): number | undefined {
  return readNumber(raw)?.value;
}

/**
 * A value as it is compared and grouped: without direction marks (since 0.99.15, so "שולם" with an
 * RLM is the same value), composed, case folded, white space collapsed, cut long.
 */
export const valueKey = (value: string): string => sliceWhole(foldCase(composed(withoutMarks(value).replace(/\s+/g, " ").trim())), MAX_VALUE);

/**
 * Whether `=` and `!=` compare a cell and a value as text, not as numbers: when either is written
 * with a zero before another digit, an identifier ("012345678", "000123"), which 12345678 is not.
 * "0.5" is a number. New in 0.99.15 (TOOLS-8).
 */
export const comparesAsText = (cell: string, value: string): boolean => LEADING_ZERO.test(withoutMarks(cell).trim()) || LEADING_ZERO.test(withoutMarks(value).trim());

/** A number of a result, without the noise of binary fractions: 0.1 + 0.2 is 0.3. */
export const tidy = (value: number): number => Number(value.toPrecision(15));

/**
 * How many decimals a number cell is written with: 2 for "1,234.50" and for "12,50", 0 for "1,200"
 * and "₪4,750", the decimals less the exponent for "1.2e-5" (6), and undefined for a cell that is not
 * a number (`parseNumber`). New in 0.99.15.
 */
export function decimalsOf(raw: string): number | undefined {
  return readNumber(raw)?.decimals;
}

/** Past this many decimals a sum is not kept in scaled integers, nor rounded to them. */
const MAX_DECIMALS = 15;

/** `numerator / denominator` rounded half away from zero, in integers. */
function dividedRounded(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n;
  const size = negative ? -numerator : numerator;
  const quotient = (size * 2n + denominator) / (denominator * 2n);
  return negative ? -quotient : quotient;
}

/**
 * The sum of the numbers of one metric of one group, for `sum` and `avg`. Since 0.99.15 it is exact
 * (LP-6): each number is added as an integer of its decimals ("1,234.50" is 123450 hundredths), so
 * 5,000 amounts in cents add up to the cent, and the sum is shown to the most decimals of any number
 * added. A sum that does not fit in integers (a number past 2^53 of the smallest unit) is added
 * with Neumaier's compensation, then rounded the same way; a number with more than 15 decimals, or
 * added without its text, leaves the sum unrounded, to 15 significant digits. The mean is shown to the
 * input's decimals plus 2 (avg of 1 and 2 is 1.5, of 0.1, 0.2 and 0.2 is 0.167), at most 15
 * significant digits. Both stay JSON numbers.
 */
export class NumberSum {
  /** The exact sum, in units of 10^-decimals, while every number fits. */
  private scaled = 0n;
  private exact = true;
  /** False once a number came without its text: its decimals are not known, so nothing is rounded to them. */
  private known = true;
  /** Neumaier's sum and its running compensation: the fallback. */
  private total = 0;
  private compensation = 0;
  /** The most decimals of any number added. */
  private decimals = 0;
  /** How many numbers were added. */
  count = 0;

  /** Adds the number of one cell; `raw` is the cell as written, whose decimals the sum is kept in. */
  add(value: number, raw?: string): void {
    this.count++;
    // Neumaier: the low part lost by each addition is kept apart, and added at the end.
    const next = this.total + value;
    this.compensation += Math.abs(this.total) >= Math.abs(value) ? (this.total - next) + value : (value - next) + this.total;
    this.total = next;
    const decimals = raw === undefined ? undefined : decimalsOf(raw);
    if (decimals === undefined || decimals > MAX_DECIMALS) {
      this.exact = false;
      this.known = false;
      return;
    }
    if (decimals > this.decimals) {
      if (this.exact) this.scaled *= 10n ** BigInt(decimals - this.decimals);
      this.decimals = decimals;
    }
    if (!this.exact) return;
    const units = Math.round(value * 10 ** this.decimals);
    if (!Number.isSafeInteger(units)) {
      this.exact = false;
      return;
    }
    this.scaled += BigInt(units);
  }

  /** The sum, or null when no number was added. */
  sum(): number | null {
    if (this.count === 0) return null;
    if (this.exact) return this.exactText(this.scaled, this.decimals);
    const sum = this.total + this.compensation;
    return this.known ? tidy(Number(sum.toFixed(this.decimals))) : tidy(sum);
  }

  /** The mean, or null when no number was added. */
  average(): number | null {
    if (this.count === 0) return null;
    const places = this.decimals + 2;
    if (this.exact) return tidy(this.exactText(dividedRounded(this.scaled * 100n, BigInt(this.count)), places));
    const mean = (this.total + this.compensation) / this.count;
    return this.known ? tidy(Number(mean.toFixed(places))) : tidy(mean);
  }

  /** An integer of units of 10^-places as the JSON number nearest it, read from its digits. */
  private exactText(units: bigint, places: number): number {
    const negative = units < 0n;
    const digits = (negative ? -units : units).toString().padStart(places + 1, "0");
    const text = places > 0 ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits;
    return Number(`${negative ? "-" : ""}${text}`);
  }
}

/** A cell left out, as a sample: its line and its value, cut short. */
export type CellSample = { line: number; value: string };

/** Cells left out of a metric, or not compared by a filter: how many, and the first few. */
export type LeftOut = { count: number; samples: CellSample[] };

/**
 * What the numbers of a table say past the metrics (the xlsx-values-numbers area), each part only
 * when it has something to say:
 * - `notNumbers`: samples of the cells of each metric that are not numbers, and among them how many
 *   are formulas never calculated ("=E3*3") or times and durations ("36:00");
 * - `notCompared`: the cells a filter of order (`>`, `<`, …) could not compare with its number;
 * - `textNumbers`: the numbers a workbook stores as text, left out as Excel's SUM leaves them out;
 * - `formulaZeros`: the cached zeros of formulas in a workbook that asks to be calculated on open;
 * - `currencies`: the currency signs of the cells of a sum or an average that mixes them;
 * - `percent`: the metrics that read cells written with "%", in percent points.
 */
export interface NumbersReport {
  notNumbers?: Record<string, { samples: CellSample[]; formulas: number; times: number }>;
  /** Of the cells not numbers, how many distinct cells are formulas and how many times: a cell read by two metrics counts once. */
  notNumberKinds?: { formulas: number; times: number };
  notCompared?: Record<string, LeftOut>;
  /** The cells a filter with a date could not read as dates. */
  datesNotCompared?: Record<string, LeftOut>;
  textNumbers?: Record<string, LeftOut>;
  /** Of the cells in `textNumbers`, how many distinct cells: a cell read by two metrics counts once. */
  textNumberCells?: number;
  /** Text-stored numbers of the workbook past the first 4,096 listed, which could not be told apart. */
  textNumbersUnlisted?: number;
  formulaZeros?: Record<string, number>;
  /** `groups`: how many groups of a request with group_by mix currencies, when it has groups. */
  currencies?: { signs: Record<string, number>; metrics: string[]; groups?: number };
  percent?: string[];
  /** Of the metrics that read cells with "%", those that also read plain numbers: their counts of each. */
  percentMixed?: Record<string, { percent: number; plain: number }>;
}


const sample = (raw: string, line: number): CellSample => ({ line, value: sliceWhole(raw.trim(), MAX_SAMPLE) });

function addTo(record: Record<string, LeftOut>, name: string, raw: string, line: number): void {
  const entry = (record[name] ??= { count: 0, samples: [] });
  entry.count++;
  if (entry.samples.length < MAX_SAMPLES) entry.samples.push(sample(raw, line));
}

/**
 * Reads the cells of the numeric metrics (`sum`, `avg`, `min`, `max`) of one table, and keeps what
 * the result says of them (`report`). A cell of a workbook that holds a number stored as text
 * (`DocumentMeta.textNumberCells`) or the cached 0 of a formula never calculated
 * (`DocumentMeta.formulaZeros`) is left out, and counted with samples. New in 0.99.15.
 */
export class MetricNumbers {
  private readonly textCells;
  private readonly zeroCells;
  private readonly notNumbers: NonNullable<NumbersReport["notNumbers"]> = {};
  private readonly notCompared: Record<string, LeftOut> = {};
  private readonly datesNotCompared: Record<string, LeftOut> = {};
  private readonly textNumbers: Record<string, LeftOut> = {};
  private readonly formulaZeros: Record<string, number> = {};
  /** The currency signs of each `sum` and `avg` metric in each group (metric, then the group's key), with their counts. */
  private readonly signs = new Map<string, Map<string, Map<string, number>>>();
  /** The cells with "%" and without of each metric that read one with "%". */
  private readonly percent = new Map<string, { percent: number; plain: number }>();
  /** Plain numbers of each `sum` and `avg` metric before any cell with "%". */
  private readonly plain = new Map<string, number>();
  private unlistedSeen = false;
  /** The distinct cells left out as numbers stored as text, each counted once: the line last counted for each column. */
  private readonly textLine = new Map<number, number>();
  private textCellCount = 0;
  /** The distinct cells not numbers that are formulas or times, each counted once: the line last counted for each column. */
  private readonly kindLine = new Map<number, number>();
  private kinds = { formulas: 0, times: 0 };

  constructor(readonly meta: DocumentMeta) {
    this.textCells = cellLookup(meta.textNumberCells);
    this.zeroCells = cellLookup(meta.formulaZeros);
  }

  /**
   * The number of a cell of a numeric metric; undefined when it is not one (a date, a text), and
   * null when this area left it out and reports it (a number stored as text, a cached zero).
   * `line` is the stored line of its row, `column` its index from 0, `metric` the metric's name
   * ("sum:Amount"), `op` its op and `group` the key of the row's group: currencies are told mixed
   * within a group, so a request grouped by currency mixes none.
   */
  read(raw: string, line: number, column: number, metric?: string, op?: string, group = ""): number | null | undefined {
    const reading = readNumber(raw);
    if (reading === undefined) return undefined;
    const name = metric ?? String(column);
    if (this.textCells) {
      if (this.textCells.has(line, column)) {
        addTo(this.textNumbers, name, raw, line);
        // The metrics of a row read its cells one after another: a cell already counted has its line here.
        if (this.textLine.get(column) !== line) {
          this.textCellCount++;
          this.textLine.set(column, line);
        }
        return null;
      }
      if (this.textCells.mayBeUnlisted(line, column)) this.unlistedSeen = true;
    }
    if (reading.value === 0 && this.zeroCells?.has(line, column)) {
      this.formulaZeros[name] = (this.formulaZeros[name] ?? 0) + 1;
      return null;
    }
    if (op === "sum" || op === "avg") {
      if (reading.currency) {
        let groups = this.signs.get(name);
        if (!groups) this.signs.set(name, (groups = new Map()));
        let signs = groups.get(group);
        if (!signs) groups.set(group, (signs = new Map()));
        signs.set(reading.currency, (signs.get(reading.currency) ?? 0) + 1);
      }
      // Cells with "%" are read in percent points, plain cells as they are: a sum of both mixes units.
      const counts = this.percent.get(name);
      if (raw.includes("%") && withoutMarks(raw).trimEnd().endsWith("%")) {
        if (counts) counts.percent++;
        else this.percent.set(name, { percent: 1, plain: this.plain.get(name) ?? 0 });
      } else if (counts) {
        counts.plain++;
      } else {
        this.plain.set(name, (this.plain.get(name) ?? 0) + 1);
      }
    } else if (raw.includes("%") && withoutMarks(raw).trimEnd().endsWith("%") && !this.percent.has(name)) {
      this.percent.set(name, { percent: 1, plain: 0 });
    }
    return reading.value;
  }

  /** A cell of a metric that is not a number, counted in `values_not_numbers`: kept as a sample. `column` tells a cell read by two metrics, counted once among the kinds. */
  notNumber(metric: string, raw: string, line: number, column?: number): void {
    const entry = (this.notNumbers[metric] ??= { samples: [], formulas: 0, times: 0 });
    const text = withoutMarks(raw).trim();
    const kind = text.startsWith("=") ? "formulas" : TIME_LIKE.test(text) ? "times" : undefined;
    if (kind) {
      entry[kind]++;
      // The metrics of a row read its cells one after another: a cell already counted has its line here.
      const counted = column !== undefined && this.kindLine.get(column) === line;
      if (!counted) this.kinds[kind]++;
      if (column !== undefined) this.kindLine.set(column, line);
    }
    if (entry.samples.length < MAX_SAMPLES) entry.samples.push(sample(raw, line));
  }

  /** A cell that a filter of order could not compare with its number ("n/a" > 8): counted for `values_not_compared`. */
  notComparable(column: string, raw: string, line: number, kind?: "date"): void {
    if (raw.trim()) addTo(kind === "date" ? this.datesNotCompared : this.notCompared, column, raw, line);
  }

  /** What the numbers of this table say, for the result; undefined when there is nothing to say. */
  report(): NumbersReport | undefined {
    const report: NumbersReport = {};
    if (Object.keys(this.notNumbers).length) {
      report.notNumbers = this.notNumbers;
      if (this.kinds.formulas || this.kinds.times) report.notNumberKinds = { ...this.kinds };
    }
    if (Object.keys(this.notCompared).length) report.notCompared = this.notCompared;
    if (Object.keys(this.datesNotCompared).length) report.datesNotCompared = this.datesNotCompared;
    if (Object.keys(this.textNumbers).length) {
      report.textNumbers = this.textNumbers;
      report.textNumberCells = this.textCellCount;
    }
    if (this.unlistedSeen && this.textCells) report.textNumbersUnlisted = this.textCells.unlisted;
    if (Object.keys(this.formulaZeros).length) report.formulaZeros = this.formulaZeros;
    // Only the groups whose own cells mix currencies: grouped by currency, none does.
    const signs: Record<string, number> = {};
    const metrics: string[] = [];
    const mixedGroups = new Set<string>();
    let grouped = false;
    for (const [name, groups] of this.signs) {
      let mixes = false;
      for (const [key, counts] of groups) {
        if (key !== "") grouped = true;
        if (counts.size < 2) continue;
        mixes = true;
        mixedGroups.add(key);
        for (const [sign, count] of counts) signs[sign] = (signs[sign] ?? 0) + count;
      }
      if (mixes) metrics.push(name);
    }
    if (metrics.length) report.currencies = { signs, metrics, ...(grouped ? { groups: mixedGroups.size } : {}) };
    if (this.percent.size) {
      report.percent = [...this.percent.keys()];
      const mixed = [...this.percent].filter(([, counts]) => counts.plain > 0);
      if (mixed.length) report.percentMixed = Object.fromEntries(mixed);
    }
    return Object.keys(report).length ? report : undefined;
  }
}

const plural = (count: number, one: string, many: string) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/**
 * The fields of the tool's result that say what the numbers of the table said (`MetricNumbers.report`),
 * each only when it has something to say. They hold cells of the document (samples, currency signs),
 * so like the rest of the result they reach events only with `eventResults`. New in 0.99.15.
 */
export function numbersResultFields(report: NumbersReport | undefined): Record<string, unknown> {
  if (!report) return {};
  const fields: Record<string, unknown> = {};
  if (report.textNumbers) {
    // The distinct cells: one read by two metrics counts once. A report without the count (made by hand) adds the metrics' counts.
    const total = report.textNumberCells ?? Object.values(report.textNumbers).reduce((sum, entry) => sum + entry.count, 0);
    fields.numbers_stored_as_text = report.textNumbers;
    fields.numbers_stored_as_text_note = `${plural(total, "cell holds a number", "cells hold numbers")} that the workbook stores as text. Excel's SUM leaves such cells out, and so did this metric: say so in your answer, and add them only if the user wants them counted.`;
  }
  if (report.textNumbersUnlisted) {
    fields.unlisted_text_numbers_note = `This workbook stores more numbers as text than were listed when it was read (${report.textNumbersUnlisted.toLocaleString("en-US")} more cells): those cells could not be told apart, and were counted as numbers. Say so in your answer: Excel's SUM leaves them out.`;
  }
  if (report.formulaZeros) {
    fields.formula_zeros_left_out = report.formulaZeros;
    fields.formula_zeros_note = "This workbook asks Excel to calculate its formulas when it is opened, so a formula's stored 0 may never have been calculated: those cells were left out of the metric. Their real values are not in the file.";
  }
  if (report.notNumbers) {
    fields.values_not_numbers_samples = Object.fromEntries(Object.entries(report.notNumbers).map(([name, entry]) => [name, entry.samples]));
    const formulas = report.notNumberKinds?.formulas ?? 0;
    const times = report.notNumberKinds?.times ?? 0;
    const parts = [
      ...(formulas ? [`${plural(formulas, "is a formula", "are formulas")} the file holds no value of (written "=…"): Excel would calculate it, this tool cannot`] : []),
      ...(times ? [`${plural(times, "is a time or an elapsed time", "are times or elapsed times")} (36:00 is 36 hours), not added as numbers`] : []),
    ];
    if (parts.length) fields.values_not_numbers_kinds = `Of the cells that are not numbers, ${parts.join("; ")}.`;
  }
  if (report.notCompared) {
    fields.values_not_compared = report.notCompared;
    fields.values_not_compared_note = "Cells of these columns are not numbers, so a filter comparing them with a number did not keep them.";
  }
  if (report.datesNotCompared) {
    fields.dates_not_compared = report.datesNotCompared;
    fields.dates_not_compared_note = "Cells of these columns are not dates this tool can read, so a filter comparing them with a date did not keep them. Look at the samples: if they are dates, say the result may be short of them.";
  }
  if (report.currencies) {
    fields.currencies = report.currencies.signs;
    const groups = report.currencies.groups;
    fields.currencies_note = `${report.currencies.metrics.join(", ")} added amounts in more than one currency as plain numbers${groups !== undefined ? ` in ${plural(groups, "group", "groups")}` : ""}: filter or group by currency for a total in one.`;
  }
  if (report.percent) {
    const mixed = report.percentMixed ? Object.entries(report.percentMixed) : [];
    fields.percent_note = `Cells written with % were read in percent points (12.5% is 12.5): ${report.percent.join(", ")}.${mixed.length ? ` ${mixed.map(([name, counts]) => `${name} also read plain numbers, which were added as they are (${plural(counts.percent, "cell", "cells")} in percent points, ${plural(counts.plain, "plain number", "plain numbers")}): a fraction such as 0.125 is not 12.5%, so check the units before you give the result.`).join(" ")}` : ""}`;
  }
  return fields;
}
