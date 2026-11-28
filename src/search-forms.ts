// The forms an exact search finds of what it was asked for, new in 0.99.15:
// - Hebrew prefixes (TOOLS-6, decisions 6 and 36). A whole-word search for חוזה also finds the word
//   with the letters Hebrew writes before a word (החוזה, ובחוזה, וכשהחוזה, ה"חוזה). Short words
//   collide with other words (ועד is a committee, not ו + עד), so some forms are listed and not
//   counted. A plain exact search keeps its count, and says which words it counted.
// - Numbers (TOOLS-12). An exact search for 12,500 also finds 12500, ₪12,500.00 and the he-IL form
//   with direction marks, read by `parseNumber` as `aggregate_table` reads a cell, so a search and a
//   sum agree. A whole-word search matches the value only: 12,500 no longer matches 12,500,000.
// Regex search is unchanged: `\b` keeps its meaning (decision 6).
import { parseNumber } from "./table-numbers.js";

/** Forms a result lists, at most, and lines listed for each form. */
export const MAX_FORMS_LISTED = 20;
const MAX_FORM_LINES = 10;
/** Distinct forms told apart, at most: the lines of further forms are counted together. */
const MAX_FORMS_KEPT = 1_000;
/** A form is cut to this many characters. */
const MAX_FORM_CHARACTERS = 60;

/**
 * The letters Hebrew writes before a word, as one prefix (grammar G1 of decision 36): and (ו), that
 * (ש), when or since (כש, מש, לכש), then in, as, to, from or the (ב, כ, ל, מ, ה), or from the (מה).
 * Our own rule, written from the grammar, not taken from a word list. 112 prefixes, the empty one
 * among them.
 */
const PREFIX_GRAMMAR = /^ו?ש?(?:כש|מש|לכש)?(?:מה|[בכלמה])?$/u;
/** The most letters a prefix has: ו ש לכש מה, and a doubled waw. */
const MAX_PREFIX_LETTERS = 8;
/** A quote Hebrew writes between a prefix and a word: ה"חוזה, ב״שוכר, ה“מושכר”. */
const PREFIX_QUOTES = new Set(["\"", "\u05f4", "\u201c", "\u201d", "\u201e"]);
const HEBREW_LETTER = /^[א-ת]$/u;
const MARK = /^\p{M}$/u;
/** A geresh or a gershayim inside a word: an acronym (ש"ח, עו״ד, מע'מ). */
const ACRONYM_MARK = /[א-ת]['"\u05f3\u05f4]/u;

/** Whether the character that ends just before `at` is a word character (as `search.ts` decides). */
export type WordBefore = (text: string, at: number) => boolean;

/** Where a form of the needle starts, and the prefix letters it has ("" for the bare word). */
export type HebrewForm = { prefix: string; start: number };

/**
 * A needle that starts with a Hebrew letter, and how its prefixed forms count:
 * - a word of one or two letters (עד, כל, אם, ים): its prefixed forms are listed, and counted only
 *   with `include_prefixed` (decision 6): ועד and בעד are other words more often than not;
 * - a word of three letters: a form whose prefix ends in a bare מ (not מה) is listed, and counted
 *   only with `include_prefixed` (decision 36): מספר is a number, not "from a book";
 * - an acronym (ש"ח) or a longer word: every form counts.
 * The length is that of the needle's first word, in Hebrew letters.
 */
export class HebrewNeedle {
  readonly letters: number;
  private readonly acronym: boolean;
  private readonly waw: boolean;

  constructor(needle: string, private readonly includePrefixed: boolean) {
    const first = needle.split(/\s/u)[0] ?? "";
    let letters = 0;
    for (const character of first) if (HEBREW_LETTER.test(character)) letters++;
    this.letters = letters;
    this.acronym = ACRONYM_MARK.test(first);
    this.waw = needle.startsWith("ו");
  }

  /** A needle Hebrew prefixes apply to: it starts with a Hebrew letter, and holds no line break. */
  static of(needle: string, includePrefixed = false): HebrewNeedle | undefined {
    return /^[א-ת]/u.test(needle) && !needle.includes("\n") ? new HebrewNeedle(needle, includePrefixed) : undefined;
  }

  /** Whether a form with this prefix counts in `total_matching_lines`. The bare word always does. */
  counts(prefix: string): boolean {
    if (prefix === "" || this.includePrefixed || this.acronym) return true;
    if (this.letters <= 2) return false;
    return !(this.letters === 3 && prefix.endsWith("מ"));
  }

  /**
   * The form of the needle found at `at` of `text` (as written): the bare word when no word
   * character comes before it; a prefixed form when the letters before it, from the start of the
   * word, are a prefix of the grammar, maybe with a quote after them (ה"חוזה) or a doubled waw before
   * a needle that starts with ו (הוועד for ועד); undefined when the needle is part of a longer word.
   */
  formAt(text: string, at: number, wordBefore: WordBefore): HebrewForm | undefined {
    if (!wordBefore(text, at)) {
      // A quote after the prefix: ה"חוזה. Without letters of a prefix before it, the bare word.
      if (at > 0 && PREFIX_QUOTES.has(text[at - 1]!)) {
        const quoted = this.prefixBefore(text, at - 1, wordBefore);
        if (quoted && quoted.prefix !== "" && PREFIX_GRAMMAR.test(quoted.prefix)) return quoted;
      }
      return { prefix: "", start: at };
    }
    const found = this.prefixBefore(text, at, wordBefore);
    if (!found || found.prefix === "") return undefined;
    if (PREFIX_GRAMMAR.test(found.prefix)) return found;
    // The doubled waw: ועד after a prefix is written וועד (הוועד, לוועדה).
    if (this.waw && found.prefix.length > 1 && found.prefix.endsWith("ו") && PREFIX_GRAMMAR.test(found.prefix.slice(0, -1))) {
      return { prefix: found.prefix.slice(0, -1), start: found.start };
    }
    return undefined;
  }

  /** The Hebrew letters (and their points) from the start of the word to `at`, or undefined when other word characters or too many letters come first. */
  private prefixBefore(text: string, at: number, wordBefore: WordBefore): HebrewForm | undefined {
    let start = at;
    let letters = "";
    while (start > 0 && wordBefore(text, start)) {
      const character = text[start - 1]!;
      if (HEBREW_LETTER.test(character)) {
        letters = character + letters;
        if (letters.length > MAX_PREFIX_LETTERS) return undefined;
      } else if (!MARK.test(character)) {
        return undefined;
      }
      start--;
    }
    return { prefix: letters, start };
  }
}

/** One form found: the lines it is on (the first `MAX_FORM_LINES`), how many, and whether it counts. */
type FormEntry = { lines: number[]; lineCount: number; counted: boolean; lastLine: number; first: number };

/** The forms of a search, as its result lists them. */
export type FormsReport = {
  forms: Array<{ form: string; lines: number[]; lineCount: number; counted: boolean }>;
  /** Forms found past the `MAX_FORMS_LISTED` listed. */
  notListed: number;
  /** Lines with the needle as it was asked for (whole-word Hebrew search). */
  exactFormLines?: number;
  /** Lines with any form, counted or not (whole-word Hebrew search). */
  allFormsLines?: number;
  /** Whether some form was listed and not counted. */
  leftOut: boolean;
};

/** The forms of the needle a search found, each with its lines. */
export class FormList {
  private readonly entries = new Map<string, FormEntry>();
  /** Lines of forms past `MAX_FORMS_KEPT`. */
  private otherForms = 0;
  private exactLines = 0;
  private lastExactLine = 0;
  private allLines = 0;
  private lastAnyLine = 0;
  /** Set once a form other than the needle as asked for was found. */
  other = false;

  private readonly askedForm: string;

  constructor(asked: string) {
    this.askedForm = shownForm(asked);
  }

  /** A form found on a line. `exact`: the needle as it was asked for (by default, a form written the same). */
  add(form: string, line: number, counted: boolean, exact?: boolean): void {
    const shown = shownForm(form);
    if (!(exact ?? shown === this.askedForm)) this.other = true;
    else if (line > this.lastExactLine) {
      this.lastExactLine = line;
      this.exactLines++;
    }
    if (line > this.lastAnyLine) {
      this.lastAnyLine = line;
      this.allLines++;
    }
    let entry = this.entries.get(shown);
    if (!entry) {
      if (this.entries.size >= MAX_FORMS_KEPT) {
        this.otherForms++;
        return;
      }
      entry = { lines: [], lineCount: 0, counted, lastLine: 0, first: line };
      this.entries.set(shown, entry);
    }
    if (line <= entry.lastLine) return;
    entry.lastLine = line;
    entry.lineCount++;
    if (entry.lines.length < MAX_FORM_LINES) entry.lines.push(line);
  }

  get empty(): boolean {
    return this.entries.size === 0;
  }

  /** The forms, those on the most lines first; `counts`: with the counts of a whole-word Hebrew search. */
  report(counts: boolean): FormsReport {
    const all = [...this.entries].sort(([, left], [, right]) => right.lineCount - left.lineCount || left.first - right.first);
    return {
      forms: all.slice(0, MAX_FORMS_LISTED).map(([form, entry]) => ({ form, lines: entry.lines, lineCount: entry.lineCount, counted: entry.counted })),
      notListed: Math.max(0, all.length - MAX_FORMS_LISTED) + (this.otherForms > 0 ? 1 : 0),
      ...(counts ? { exactFormLines: this.exactLines, allFormsLines: this.allLines } : {}),
      leftOut: all.some(([, entry]) => !entry.counted),
    };
  }
}

/** Direction marks: LRM, RLM, the embeddings and isolates, and the Arabic letter mark (TOOLS-8's list). */
const DIRECTION_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]/gu;

/** A form with nothing to take out or cut: letters, digits and common punctuation, no space at its ends. */
const PLAIN_FORM = /^[^\s\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c\u00a0\u202f\u2009](?:[^\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c\u00a0\u202f\u2009]*[^\s\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c\u00a0\u202f\u2009])?$/u;

/** A form as a result shows it: without direction marks, a no-break or thin space as a space, cut long. */
function shownForm(form: string): string {
  if (form.length <= MAX_FORM_CHARACTERS && PLAIN_FORM.test(form)) return form;
  const text = form.replace(DIRECTION_MARKS, "").replace(/[\u00a0\u202f\u2009]/gu, " ").trim();
  return text.length > MAX_FORM_CHARACTERS ? `${text.slice(0, MAX_FORM_CHARACTERS)}…` : text;
}

/**
 * The fields a search result gets from its forms:
 * - whole-word Hebrew: `exact_form_lines`, `lines_with_all_forms` and `forms`, and a note when some
 *   form was left out of `total_matching_lines`;
 * - plain exact Hebrew and numbers: `forms` only.
 * `forms_not_listed` when more forms were found than are listed.
 */
export function formsResultFields(report: FormsReport | undefined, needle: string): Record<string, unknown> {
  if (!report || report.forms.length === 0) return {};
  const leftOut = report.forms.filter((entry) => !entry.counted).map((entry) => entry.form);
  return {
    ...(report.exactFormLines !== undefined ? { exact_form_lines: report.exactFormLines } : {}),
    ...(report.allFormsLines !== undefined ? { lines_with_all_forms: report.allFormsLines } : {}),
    forms: report.forms.map((entry) => ({
      form: entry.form,
      lines: entry.lines,
      ...(entry.lineCount > entry.lines.length ? { line_count: entry.lineCount } : {}),
      ...(entry.counted ? {} : { counted: false }),
    })),
    ...(report.notListed > 0 ? { forms_not_listed: report.notListed } : {}),
    ...(report.leftOut ? { forms_note: `The forms with counted: false (${leftOut.slice(0, 3).join(", ")}) are often other words, not "${shownForm(needle)}" with a prefix: they are left out of total_matching_lines, and lines_with_all_forms counts them.` } : {}),
  };
}

/**
 * The word around an occurrence of a plain exact search, for its `forms`: from the start of the
 * word to its end, or undefined when the word is longer than a form shows. `prefixed` is set when
 * the letters before the needle are a Hebrew prefix of the grammar (הקנס for קנס).
 */
export function wordAround(text: string, at: number, length: number, wordBefore: WordBefore): { word: string; prefixed: boolean } | undefined {
  let start = at;
  while (start > 0 && at - start <= MAX_FORM_CHARACTERS && wordBefore(text, start)) start--;
  let end = at + length;
  while (end < text.length && end - at <= MAX_FORM_CHARACTERS && wordBefore(text, end + 1)) end++;
  if (at - start > MAX_FORM_CHARACTERS || end - at > MAX_FORM_CHARACTERS) return undefined;
  const before = text.slice(start, at).replace(/\p{M}/gu, "");
  return { word: text.slice(start, end), prefixed: before !== "" && PREFIX_GRAMMAR.test(before) };
}

// Numbers (TOOLS-12).

/** Currency signs and codes a number may carry, before or after it. */
const CURRENCY = String.raw`[₪$€£]|ש"ח|ש\u05f4ח|NIS|ILS|USD|EUR|GBP`;
/** A needle that is a number: a sign or brackets, a currency, digits with their separators. */
const NUMBER_NEEDLE = new RegExp(String.raw`^[-+\u2212(]?\s*(?:${CURRENCY})?\s*\d[\d,.'\u2019 \u00a0\u202f\u2009]*\s*(?:${CURRENCY})?\s*\)?$`, "iu");
/** A space or an apostrophe a number may have between its thousands (12 500, 12'500), only before a group of three digits, so that "500 1500" is two. */
const SPACE_IN_NUMBER = /['\u2019\u00a0\u202f\u2009 ]/u;
const WORD_CHARACTER = /^[\p{L}\p{M}\p{N}_]$/u;
const CURRENCY_BEFORE = new RegExp(String.raw`(?:${CURRENCY})[\s\u200e\u200f]{0,3}$`, "iu");
const CURRENCY_AFTER = new RegExp(String.raw`^[\s\u200e\u200f]{0,3}(?:${CURRENCY})`, "iu");
const CURRENCY_CODE_BEFORE = /(?:NIS|ILS|USD|EUR|GBP)$/iu;
const CURRENCY_WORD_AFTER = /^(?:ש"ח|ש\u05f4ח|NIS|ILS|USD|EUR|GBP)(?![\p{L}\p{N}_])/iu;
/** The letters Hebrew writes glued to a number: ב12,500, ה-2026 is written with a hyphen. */
const NUMBER_PREFIX = /^[ובכלמהש]$/u;

/** A number as `parseNumber` reads it, without direction marks, with ’ as an apostrophe and U+2212 as a minus. */
function readNumber(text: string): number | undefined {
  return parseNumber(text.replace(DIRECTION_MARKS, "").replace(/\u2019/gu, "'").replace(/\u2212/gu, "-"));
}

/** A hit of a number on a line: where it starts, and the form it is written in. */
/** A hit of a number on a line: where, and its form; `substring` when it is a substring hit only, whose run is another value (1,500 for 500): no form of the needle. */
export type NumberHit = { column: number; form: string; substring?: true };

/**
 * A needle that is a number (12,500, 12500, ₪12,500.00), and how a line is matched against it.
 *
 * The anchor: a part of the digits every written form of the value holds, found with `indexOf`:
 * the last three digits of the integer part (every grouping keeps them together: 12,500, 12 500,
 * 12.500,00), or the digits of the fraction for a value under 1. Only the run of digits around
 * each anchor is read: grown to the separators of a number on each side (64 characters at most),
 * and dropped at once unless its digits hold the value's. The scan goes on past it. So the number
 * search reads each character a bounded number of times, in time linear in the text, and a plain
 * exact search keeps no time limit: its count stays whole (test/search-forms.test.ts states it).
 *
 * - Whole word: the value only. A run of digits and separators (12,500,000, 12,500.50) is read as
 *   one number; one `parseNumber` cannot read (1.5.2026, 1,12,500) is read part by part. A run may
 *   have a Hebrew prefix letter glued before it (ב12,500), and a currency before or after.
 * - Plain exact: the substring hits it always had (412500 for 12500), and the value's forms.
 * - In a CSV file whose separator is a comma, a comma outside quotes ends a cell: in
 *   "INV-1,12,500,paid", 12 and 500 are two cells, not 12,500 (a quoted "12,500" is one).
 * The sign is not compared: -12,500 and (12,500) are forms of 12,500, listed as written. "12.500"
 * is 12.5, as `parseNumber` reads it. Digits with a leading zero (00123) are an identifier, matched
 * as text only, as `aggregate_table` compares them (TOOLS-8).
 */
export class NumberNeedle {
  readonly anchor: string;
  private readonly magnitude: number;
  /** The value's digits without its point: every form of it holds them (12500 in 12,500.00, 25 in 0.25). */
  private readonly digits: string;

  private constructor(readonly written: string, value: number) {
    this.magnitude = Math.abs(value);
    const whole = Math.trunc(this.magnitude);
    this.anchor = whole >= 1
      ? BigInt(whole).toString().slice(-3)
      : String(this.magnitude).replace(/^0?\./u, "").replace(/0+$/u, "");
    this.digits = String(this.magnitude).replace(".", "").replace(/^0+/u, "");
  }

  /** The needle as a number, or undefined: not a number, 0, with a leading zero, or written with an exponent or a percent. */
  static of(query: string): NumberNeedle | undefined {
    const written = query.replace(DIRECTION_MARKS, "").trim();
    // A leading zero makes an identifier (012500), searched for as text.
    if (!written || written.length > 40 || !NUMBER_NEEDLE.test(written) || /^\D*0\d/u.test(written)) return undefined;
    const value = readNumber(written.replace(/^\u2212/u, "-"));
    if (value === undefined || value === 0 || !Number.isFinite(value) || Math.abs(value) >= Number.MAX_SAFE_INTEGER || /e/iu.test(String(Math.abs(value)))) return undefined;
    const needle = new NumberNeedle(written, value);
    return needle.anchor ? needle : undefined;
  }

  /**
   * The first hit on a line, or undefined. `plainAt`: where a substring hit of the needle starts on
   * the line, `length` long, which counts too (-1 for none, and under whole word). `separator`: a
   * CSV file's separator.
   */
  matchLine(line: string, plainAt: number, length: number, separator: string | undefined): NumberHit | undefined {
    // A line with a substring hit counts: a value hit matters only before it, for the form shown.
    let found = this.valueHit(line, separator === ",", plainAt === -1 ? line.length : plainAt + length);
    if (plainAt !== -1 && (!found || plainAt < found.column)) {
      // The run of digits the substring is part of: 412500 for 12500.
      let start = plainAt;
      let end = plainAt + length;
      while (start > 0 && inDigitRun(line.charCodeAt(start - 1)) && plainAt - start < 64) start--;
      while (end < line.length && inDigitRun(line.charCodeAt(end)) && end - plainAt < 64) end++;
      const form = line.slice(start, end).replace(/^[,.'\u2019]+|[,.'\u2019]+$/gu, "");
      // The run's value is another number (1,500 for 500, 20415 for 2041): a hit, not a form of the needle.
      const value = readNumber(form);
      found = { column: plainAt, form, ...(value === undefined || Math.abs(value) !== this.magnitude ? { substring: true as const } : {}) };
    }
    return found;
  }

  /** The first run of the line, around an anchor before `limit`, whose value is the needle's, as a whole word. */
  private valueHit(line: string, commaCells: boolean, limit: number): NumberHit | undefined {
    // A comma ends a cell of a CSV file, outside quotes: where the quotes are is found once a line.
    const quotes = commaCells && line.includes("\"") ? quotesOf(line) : undefined;
    const cells = commaCells ? (quotes ? 2 : 1) : 0;
    for (let at = line.indexOf(this.anchor); at !== -1 && at < limit;) {
      let start = at;
      let end = at + this.anchor.length;
      while (start > 0 && at - start < 64) {
        if (isDigitCode(line.charCodeAt(start - 1))) start--;
        else if (isDigitCode(line.charCodeAt(start - 2)) && joinsAt(line, start - 1, cells, quotes)) start--;
        else break;
      }
      while (end < line.length && end - at < 64) {
        if (isDigitCode(line.charCodeAt(end))) end++;
        else if (isDigitCode(line.charCodeAt(end + 1)) && joinsAt(line, end, cells, quotes)) end++;
        else break;
      }
      if (holdsDigits(line, start, end, this.digits)) {
        const run = line.slice(start, end);
        const before = boundaryBefore(line, start);
        const found = before !== undefined && boundaryAfter(line, end) ? this.inRun(run) : undefined;
        // The whole run, with what it carries (ב12,500, ₪12,500.00); or the part of it that matched.
        if (found && found.at === 0 && found.length === run.length) return { column: before!, form: formOf(line, before!, end) };
        if (found) return { column: start + found.at, form: run.slice(found.at, found.at + found.length) };
      }
      at = line.indexOf(this.anchor, Math.max(end, at + 1));
    }
    return undefined;
  }

  /**
   * Where the needle's value is in a run: the whole run read as one number; else, when the run has
   * spaces between groups ("12 500 700"), each part between them; else, when the run is not a
   * number (1.5.2026, 1,12,500), each group of digits alone.
   */
  private inRun(run: string): { at: number; length: number } | undefined {
    // A leading zero makes an identifier (00123, a phone number), not an amount: as text only.
    if (/^0\d/u.test(run)) return undefined;
    const value = readNumber(run);
    if (value !== undefined && Math.abs(value) === this.magnitude) return { at: 0, length: run.length };
    if (SPACE_IN_NUMBER.test(run)) {
      let at = 0;
      for (const part of run.split(SPACE_IN_NUMBER)) {
        const found = part ? this.inRun(part) : undefined;
        if (found) return { at: at + found.at, length: found.length };
        at += part.length + 1;
      }
      return undefined;
    }
    if (value !== undefined || this.magnitude !== Math.trunc(this.magnitude)) return undefined;
    for (const part of run.matchAll(/\d+/gu)) if (Number(part[0]) === this.magnitude) return { at: part.index, length: part[0].length };
    return undefined;
  }
}

const isDigitCode = (code: number): boolean => code >= 48 && code <= 57;
/** A space or an apostrophe between thousands (see `SPACE_IN_NUMBER`). */
const isSpaceCode = (code: number): boolean => code === 32 || code === 39 || code === 0x2019 || code === 0xa0 || code === 0x202f || code === 0x2009;
/** A digit, or a separator a run of digits may hold: what the run a substring hit is part of is grown over. */
const inDigitRun = (code: number): boolean => isDigitCode(code) || code === 44 || code === 46 || code === 39 || code === 0x2019;

/** How many digits follow `from`: a group of thousands has three. */
function groupOf(text: string, from: number): number {
  let end = from;
  while (end < text.length && isDigitCode(text.charCodeAt(end))) end++;
  return end - from;
}

/**
 * Whether the separator at `at`, between two digits, joins them into one number: a point; a comma,
 * unless it ends a cell of a CSV file (`cells` 1), outside quotes (`cells` 2: the line has quotes);
 * a space or an apostrophe before a group of three digits.
 */
function joinsAt(text: string, at: number, cells: number, quotes?: readonly number[]): boolean {
  const code = text.charCodeAt(at);
  if (code === 46) return true;
  if (code === 44) {
    if (cells === 0) return true;
    if (cells === 1) return false;
    // Inside quotes when an odd number of them come before it: counted by a search of where they are.
    const marks = quotes ?? quotesOf(text);
    let low = 0;
    let high = marks.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (marks[middle]! < at) low = middle + 1;
      else high = middle;
    }
    return low % 2 === 1;
  }
  return isSpaceCode(code) && groupOf(text, at + 1) === 3;
}

/** Where the double quotes of a line are, in order: read once a line, so a long CSV line costs no more than its length. */
function quotesOf(text: string): number[] {
  const marks: number[] = [];
  for (let at = text.indexOf("\""); at !== -1; at = text.indexOf("\"", at + 1)) marks.push(at);
  return marks;
}

/** Whether the digits of `text` from `start` to `end`, without their separators, hold `digits`. */
function holdsDigits(text: string, start: number, end: number, digits: string): boolean {
  let only = "";
  for (let index = start; index < end; index++) {
    const code = text.charCodeAt(index);
    if (isDigitCode(code)) only += text[index];
  }
  return only.includes(digits);
}

/** The character before `at`, skipping direction marks. */
function previous(text: string, at: number): number {
  let index = at - 1;
  while (index >= 0 && /[\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]/u.test(text[index]!)) index--;
  return index;
}

/**
 * Where a number that starts at `at` starts as a whole word, with a Hebrew prefix letter glued to
 * it (ב12,500), or undefined when it is part of a word or a fraction (A12500, .500).
 */
function boundaryBefore(text: string, at: number): number | undefined {
  const index = previous(text, at);
  if (index < 0) return at;
  const character = text[index]!;
  // A point before the digits makes them a fraction (.500); a comma there ends a cell or a list.
  if (character === ".") return undefined;
  if (!WORD_CHARACTER.test(character)) return at;
  if (NUMBER_PREFIX.test(character) && (index === 0 || !WORD_CHARACTER.test(text[index - 1]!))) return index;
  // A currency code glued before it: USD12500.
  const code = CURRENCY_CODE_BEFORE.exec(text.slice(Math.max(0, index - 2), index + 1));
  if (code && (index - 3 < 0 || !WORD_CHARACTER.test(text[index - 3]!))) return at;
  return undefined;
}

/** Whether a number that ends at `end` ends as a whole word, or with a currency glued after it (12,500ש"ח). */
function boundaryAfter(text: string, end: number): boolean {
  let index = end;
  while (index < text.length && /[\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]/u.test(text[index]!)) index++;
  if (index >= text.length || !WORD_CHARACTER.test(text[index]!)) return true;
  return CURRENCY_WORD_AFTER.test(text.slice(index, index + 4));
}

/** A number's form as written: its run, with a sign, a bracket or a currency it carries. */
function formOf(text: string, start: number, end: number): string {
  let from = start;
  let to = end;
  const before = CURRENCY_BEFORE.exec(text.slice(Math.max(0, from - 6), from));
  if (before) from -= before[0].length;
  // A sign or a bracket before it, not a hyphen after a word (PAY-12500).
  const sign = previous(text, from);
  if (sign >= 0 && "-\u2212+(".includes(text[sign]!) && (sign === 0 || !WORD_CHARACTER.test(text[sign - 1]!))) from = sign;
  const after = CURRENCY_AFTER.exec(text.slice(to, to + 6));
  if (after) to += after[0].length;
  if (text[from] === "(" && text[to] === ")") to++;
  return text.slice(from, to);
}
