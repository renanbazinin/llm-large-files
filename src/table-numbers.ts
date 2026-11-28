// The numbers of a table, as `aggregate_table` reads them: a cell read as a number, a value as it
// is compared and grouped, the decimals a cell is written with, and the sum of a metric. Split out
// of src/aggregate.ts in 0.99.15, with no change of behavior, so that the work on numbers (TOOLS-8,
// LP-6, TXT-2, the text-stored numbers of a workbook) has a file of its own.
import type { DocumentMeta } from "./types.js";
import { composed, foldCase, sliceWhole } from "./text.js";

/** A value is compared and grouped by its first this many characters. */
export const MAX_VALUE = 500;

/**
 * A number as a person writes it in a table: "1,234.5", "-12", "(1,200)" for a negative, "₪4,750",
 * "$ 12.00", "12%" (12), "1.5e3", "1 234" with a space or a no-break space between thousands.
 * A value with a comma and no dot is taken for thousands when the comma is followed by three digits
 * ("4,750"), and for a decimal comma otherwise ("12,5"). Undefined for anything else: digits spaced
 * another way are a date or a phone number ("2026 03 14", "052 123 4567"), not a number.
 */
export function parseNumber(raw: string): number | undefined {
  let text = raw.trim();
  if (!text || text.length > 64) return undefined;
  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1).trim();
  }
  // Currency signs and codes, before or after, and a percent sign after.
  text = text.replace(/^[-+]?\s*(?:[$€£¥₪₹]|USD|EUR|GBP|ILS|NIS|ש"ח|ש״ח)\s*/i, (found) => (found.trim().startsWith("-") ? "-" : ""))
    .replace(/\s*(?:[$€£¥₪₹%]|USD|EUR|GBP|ILS|NIS|ש"ח|ש״ח)$/i, "");
  if (text.startsWith("-")) {
    // A minus sign inside brackets says the same as the brackets: "(-100)" is -100, not 100.
    negative = true;
    text = text.slice(1).trim();
  } else if (text.startsWith("+")) {
    text = text.slice(1).trim();
  }
  // A space (a no-break or a thin one too) or an apostrophe is read only between thousands: after
  // one to three digits, before each group of three. Taken out wherever it was, "2026 03 14" was
  // the number 20260314, and a column of phone numbers was summed.
  if (/[\s']/.test(text)) {
    if (!/^\d{1,3}(?:[\s']\d{3})+(?:[.,]\d+)?$/.test(text)) return undefined;
    text = text.replace(/[\s']/g, "");
  }
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)) text = text.replace(/,/g, "");
  else if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(text)) text = text.replace(/\./g, "").replace(",", ".");
  else if (/^\d+,\d+$/.test(text)) text = text.replace(",", ".");
  if (!/^(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? (negative ? -value : value) : undefined;
}

/** A value as it is compared and grouped: composed, case folded, white space collapsed, cut long. */
export const valueKey = (value: string): string => sliceWhole(foldCase(composed(value.replace(/\s+/g, " ").trim())), MAX_VALUE);

/** A number of a result, without the noise of binary fractions: 0.1 + 0.2 is 0.3. */
export const tidy = (value: number): number => Number(value.toPrecision(15));

/**
 * How many decimals a number cell is written with: 2 for "1,234.50" and for "12,50", 0 for "1,200"
 * and "₪4,750", and undefined for a cell that is not a number (`parseNumber`) or is written with
 * an exponent ("1.5e3"). What LP-6's rounding reads; nothing reads it yet. New in 0.99.15.
 */
export function decimalsOf(raw: string): number | undefined {
  if (parseNumber(raw) === undefined) return undefined;
  // The digits and separators alone, read in the order `parseNumber` reads them.
  const text = raw.replace(/[^\d.,e]/gi, "");
  if (/e/i.test(text)) return undefined;
  const places = (match: RegExpExecArray | null) => (match ? (match[1] ?? "").length : undefined);
  return places(/^\d{1,3}(?:,\d{3})+(?:\.(\d+))?$/.exec(text))
    ?? places(/^\d{1,3}(?:\.\d{3})+,(\d+)$/.exec(text))
    ?? places(/^\d+,(\d+)$/.exec(text))
    ?? places(/^\d*\.(\d*)$/.exec(text))
    ?? 0;
}

/**
 * The sum of the numbers of one metric of one group, for `sum` and `avg`. Today it adds as
 * JavaScript adds and gives the total and the mean through `tidy`, as 0.99.14 did. LP-6 (the
 * xlsx-values-numbers area) makes it exact: the cell's text is passed in for that. New in 0.99.15.
 */
export class NumberSum {
  private total = 0;
  /** How many numbers were added. */
  count = 0;

  /** Adds the number of one cell; `raw` is the cell as written, which the exact sum will read. */
  add(value: number, _raw?: string): void {
    this.total += value;
    this.count++;
  }

  /** The sum, or null when no number was added. */
  sum(): number | null {
    return this.count > 0 ? tidy(this.total) : null;
  }

  /** The mean, or null when no number was added. */
  average(): number | null {
    return this.count > 0 ? tidy(this.total / this.count) : null;
  }
}

/**
 * What the numbers of a table say past the metrics: the hook of the xlsx-values-numbers area
 * (text-stored numbers, cached formula zeros, currencies, samples of values that are not numbers).
 * Empty today; `numbersResultFields` turns it into fields of the tool's result.
 */
export interface NumbersReport {}

/**
 * Reads the cells of the numeric metrics (`sum`, `avg`, `min`, `max`) of one table: the hook where
 * a cell of a workbook that holds a number stored as text (`DocumentMeta.textNumberCells`) or a
 * cached 0 of a formula never calculated (`DocumentMeta.formulaZeros`) is left out. Today every
 * cell is read with `parseNumber`, as in 0.99.14, and nothing is reported. New in 0.99.15.
 */
export class MetricNumbers {
  constructor(readonly meta: DocumentMeta) {}

  /**
   * The number of a cell of a numeric metric, or undefined when it is not one: a date, a text,
   * a cell left out. `line` is the stored line of its row and `column` its index from 0.
   */
  read(raw: string, _line: number, _column: number): number | undefined {
    return parseNumber(raw);
  }

  /** What the numbers of this table say, for the result; undefined when there is nothing to say. */
  report(): NumbersReport | undefined {
    return undefined;
  }
}

/** The fields of the tool's result that say what the numbers of the table said (`MetricNumbers.report`). None today. */
export function numbersResultFields(_report: NumbersReport | undefined): Record<string, unknown> {
  return {};
}
