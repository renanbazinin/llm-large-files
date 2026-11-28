import { CellListBuilder, MAX_PARTIAL_PARTS } from "./meta-fields.js";
import { columnsLineWithFormats, formattedCell, numberFormatOf, tallyFormat, type ColumnFormats, type NumberFormat } from "./number-formats.js";
import { isMergedLabel, megabytes, MOST_OFFICE_CHARACTERS, officeReader, openOffice, UnpackLimitReached, type OfficeParts } from "./office.js";
import { parseNumber } from "./table-numbers.js";
import { totalFormulaOf } from "./table-totals.js";
import { MAX_LINE_CHARACTERS, sliceWhole, wellFormed } from "./text.js";
import type { Extractor, TotalHint } from "./types.js";
import { readRelationships, readXml, XmlStream, type XmlAttributes } from "./xml-stream.js";

/**
 * Excel workbooks (XLSX, XLSM). Each sheet, in the order of the workbook, is a section:
 *
 *     ## Sheet 1: Sales
 *     Columns: | A | B | C |
 *     Row 1: | Region | Q1 | Q2 |
 *     Row 2: | East | 1200 | 1350.5 |
 *
 * A row is written with its number in the sheet, so an answer can name the row a person finds in
 * Excel, and as `| cell | cell |`, its empty cells kept up to its last value, as tables of other
 * files are. A cell holds the value Excel last computed for it (a formula without one is written
 * as `=` and the formula); a date as 2026-11-10 (with the time when it has one), an elapsed time
 * as its hours in total (36:00), a percentage as 12.5%, a number as Excel stores it, to 15
 * significant digits. Empty rows are left out.
 *
 * Since 0.99.15 (XLSX text version 2):
 * - the `Columns:` line covers the widest row, whatever `<dimension>` says (TXT-6);
 * - a row Excel hides is written `Row 12 (hidden): | … |` (TXT-5);
 * - the label of a merged range is written again in each row the range covers below it, in its
 *   own column; numbers and merges across are not (TOOLS-3, `fillMerges`), and the cells filled are
 *   listed in `filledCells`;
 * - after a sheet's rows come, each only when the sheet has one: where its rows stop being read
 *   ("[Not read: …]"), its hidden columns ("Hidden columns: D"), its autoFilter ("AutoFilter:
 *   A1:D5"), and its notes and comments ("Notes:", then "Note C3: …"), so that no row line moves;
 * - a workbook with more text than is kept from one file is read in part, not refused (TXT-6): its
 *   rows are kept up to the limit, counted in UTF-8 bytes, and the rest are counted, not kept; a
 *   later sheet keeps its heading, with a "[Not read: …]" line, and `partial` says what was not read;
 * - the rows the workbook marks as totals are returned beside the text, as `totalHints` (lines of
 *   the text): a row with a cell whose formula is a SUM, SUBTOTAL or AGGREGATE of the cells above it
 *   in its column (`isTotalFormula`), and the totals row of an Excel table (`totalsRowCount` in
 *   `xl/tables/tableN.xml`). The text itself does not change (TOOLS-1);
 * - a number keeps its raw value, and what its format adds is told apart (TXT-2, decisions 9 and
 *   33, src/number-formats.ts): an identifier mask is written as Excel shows it ("012345678"), a
 *   currency sign is written with the raw number ("₪1200.5"), and the `Columns:` line names the
 *   format of each column whose format changes what a person sees, with an example of how Excel
 *   shows a value ("B: #,##0,,"M" (e.g. 12345678 shown 12M)");
 * - a shared formula's other cells, with no value cached, are written with their own formula
 *   ("=E3*3"), as the first cell's is (TXT-10);
 * - the cells that hold a number stored as text, and the cached zeros of formulas in a workbook
 *   that asks to be calculated when it is opened (`fullCalcOnLoad`), are listed apart
 *   (`textNumberCells`, `formulaZeros`), for `aggregate_table` to leave them out as Excel's SUM does.
 */

/** The shared strings of a workbook, at most: Excel's rows (1,048,576) times two. */
const MAX_SHARED_STRINGS = 2_097_152;
/** Columns of a sheet listed in its `Columns:` line, at most: past it, the line gives the range. */
const MAX_LISTED_COLUMNS = 52;
/** A sheet's name is kept up to this many characters. */
const MAX_SHEET_NAME = 100;
/** The longest part name looked up: no part of a workbook has a name near it. */
const MAX_PART_NAME = 1_024;
/** Excel's last date, 9999-12-31, as a serial. */
const LAST_SERIAL = 2_958_465.99999;
/** Excel's last column, XFD. */
const MAX_COLUMN = 16_384;
/** Written under the heading of a sheet with no value. */
const NO_VALUES = "[No values on this sheet]";
/** Shared formulas of a sheet kept to expand into their other cells, at most. */
const MAX_SHARED_FORMULAS = 65_536;
/**
 * The array formulas of a sheet over more than one cell whose range is kept, at most, while rows
 * inside it are still to come: their other cells' cached zeros are those of the formula (since 0.99.15).
 */
const MAX_ARRAY_FORMULAS = 4_096;
/** The rows marked as totals (`totalHints`) a workbook lists, at most, as the metadata keeps them. */
const MAX_TOTAL_HINTS = 4_096;
/** The Excel tables of one sheet whose totals row is looked up, at most. */
const MAX_SHEET_TABLES = 64;
/** The most XML read from one file, whatever its size (src/office.ts). */
const MAX_OFFICE_XML = 128 * 1024 * 1024;

/** Number formats Excel has built in that show a date, a time, or both. */
const BUILT_IN_DATES = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58]);
const BUILT_IN_TIMES = new Set([18, 19, 20, 21, 32, 33, 45, 47, 55, 56]);
/** Built-in format 46 is `[h]:mm:ss`: the hours elapsed, past 24. */
const BUILT_IN_DURATIONS = new Set([46]);
const BUILT_IN_PERCENT = new Set([9, 10]);

type ValueKind = "date" | "time" | "duration" | "percent" | "number";

/** What a number format shows, from its code: a date, a time of day, an elapsed time, a percentage, or a number. */
export function formatKind(code: string): ValueKind {
  // Quoted text, escaped characters, colours and locales ([Red], [$-409]) hold no date part; the
  // brackets of elapsed time ([h], [mm], [ss]) are kept. A format of Excel has at most 255
  // characters; a bracket body stops at the next bracket, so an unclosed "[" costs no scan to the
  // end of the code.
  const bare = code.slice(0, 255).replace(/"[^"]*"/g, "").replace(/\\./g, "").replace(/\[(?!(?:h+|m+|s+)\])[^[\]]*\]/gi, "").toLowerCase();
  if (bare === "general" || bare === "") return "number";
  // Hours, minutes or seconds in total, which go on past a day: 1.5 is 36 hours, not a date.
  if (/\[(?:h+|m+|s+)\]/.test(bare)) return "duration";
  if (/[yd]/.test(bare) || /(^|[^a-z])m{3,}/.test(bare)) return "date";
  if (/[hs]/.test(bare)) return "time";
  if (bare.includes("%")) return "percent";
  return "number";
}

/**
 * The order a custom date format writes the day and the month in, by number (dd/mm/yyyy is
 * day-first, m/d/yy month-first), or undefined when it writes no such pair: a month by its name
 * (d-mmm-yy), a weekday (dddd), minutes (h:mm) and quoted text or brackets are no proof. Read as
 * part of what a workbook proves about the order of its dates written as text (decision 34). New
 * in 0.99.15.
 */
export function dateFormatOrder(code: string): "day-first" | "month-first" | undefined {
  if (formatKind(code) !== "date") return undefined;
  // The date part of the format's first section: its time (from the first h or s) and minutes left out.
  const bare = code.slice(0, 255).split(";")[0]!.replace(/"[^"]*"/g, "").replace(/\\./g, "").replace(/\[[^\]]*\]/g, "").toLowerCase().replace(/[hs].*$/, "");
  const day = /(?<!d)d{1,2}(?!d)/.exec(bare);
  const month = /(?<!m)m{1,2}(?!m)/.exec(bare);
  if (!day || !month) return undefined;
  // A year first (yyyy-mm-dd, yy/mm/dd) proves nothing of text dates, as ISO text does not: only a
  // format with no year, or with its year after the day and the month, is counted.
  const year = bare.search(/y/);
  if (year !== -1 && year < Math.max(day.index, month.index)) return undefined;
  return day.index < month.index ? "day-first" : "month-first";
}

/** The letters of a column number: 1 is A, 27 is AA. */
export function columnName(column: number): string {
  let name = "";
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  return name;
}

/** The column and row of a cell reference ("AB12"), or undefined. */
function cellAt(reference: string | undefined): { column: number; row: number } | undefined {
  const match = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(reference ?? "");
  if (!match) return undefined;
  let column = 0;
  for (const letter of match[1]!.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return { column, row: Number(match[2]) };
}

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * An Excel date serial as text. In the 1900 date system Excel counts 29 February 1900, which did
 * not exist (Lotus 1-2-3's leap-year bug), so serials from 61 on are one day off a plain count from
 * 30 December 1899. Serial 60 is that day: since 0.99.15 it is written as Excel shows it,
 * 1900-02-29, which no reader of dates takes for a date, where 0.99.14 wrote 1900-03-01, the date
 * of serial 61. In the 1904 system (`date1904`) days count from 1 January 1904, with no such day.
 */
export function excelDate(serial: number, kind: "date" | "time", date1904 = false): string {
  // Rounded to the second first, then split into days and seconds: 23:59:59.6 is the next day's 00:00.
  const total = Math.round(serial * 86_400);
  const whole = Math.floor(total / 86_400);
  const seconds = total - whole * 86_400;
  const time = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}${seconds % 60 !== 0 ? `:${pad(seconds % 60)}` : ""}`;
  // A time of day alone, as a format that shows no date writes it: 23:59:59.7 rounds to 00:00. So
  // is what float arithmetic leaves of a difference of equal times (-1.1e-16): it rounds to day 0.
  if (kind === "time" && (whole === 0 || Math.floor(serial) === 0)) return whole === 0 ? time : "00:00";
  // Before the first day Excel shows "####": the number is written as it is (since 0.99.15).
  if (whole < 0) return numberText(serial);
  // Day 0 of the 1900 system, as Excel shows it: a date no reader takes, not 1899-12-31 (since 0.99.15).
  if (!date1904 && whole === 0) return seconds === 0 && kind === "date" ? "1900-01-00" : `1900-01-00 ${time}`;
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, whole >= 61 ? 30 : 31);
  const date = new Date(base + whole * 86_400_000);
  if (Number.isNaN(date.getTime())) return String(serial);
  const day = !date1904 && whole === 60 ? "1900-02-29" : `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  return seconds === 0 && kind === "date" ? day : `${day} ${time}`;
}

/**
 * An elapsed time, as a format of `[h]`, `[m]` or `[s]` shows it: its hours in total, and no date,
 * so 1.5 days is 36:00. As a time of day, it is rounded to the second, and its seconds are written
 * when there are some.
 */
function excelDuration(serial: number): string {
  // Past Excel's last day (9999-12-31) a duration is a number Excel cannot show: written as it is.
  if (!Number.isFinite(serial) || Math.abs(serial) > LAST_SERIAL) return numberText(serial);
  const total = Math.round(Math.abs(serial) * 86_400);
  const seconds = total % 60;
  return `${serial < 0 && total > 0 ? "-" : ""}${Math.floor(total / 3600)}:${pad(Math.floor(total / 60) % 60)}${seconds !== 0 ? `:${pad(seconds)}` : ""}`;
}

/**
 * Excel writes a character that XML cannot hold as `_xHHHH_`: a carriage return of pasted text is
 * `_x000D_`. An underscore that would start such an escape is written `_x005F_`, so the text
 * `_x0041_` is `_x005F_x0041_`; read from left to right, each comes back as it was.
 */
function decodeEscapes(text: string): string {
  let at = text.indexOf("_x");
  if (at === -1) return text;
  // One pass with indexOf and slices: a replace with a callback kept a string and its parts for
  // each of millions of escapes, and a 405 KB workbook took 890 MB.
  const pieces: string[] = [];
  let kept = 0;
  let halves = false;
  for (; at !== -1; at = text.indexOf("_x", at + 1)) {
    if (at < kept || text.charCodeAt(at + 6) !== 95 || !HEX4.test(text.slice(at + 2, at + 6))) continue;
    const code = Number.parseInt(text.slice(at + 2, at + 6), 16);
    if (code >= 0xd800 && code <= 0xdfff) halves = true;
    pieces.push(text.slice(kept, at), String.fromCharCode(code));
    kept = at + 7;
    at = kept - 1;
  }
  if (pieces.length === 0) return text;
  pieces.push(text.slice(kept));
  // Two escapes make a character outside the basic plane ("_xD83D__xDE00_"). Half of one alone
  // is not a character: U+FFFD, as for a character reference to it (`decodeEntities`).
  return halves ? wellFormed(pieces.join("")) : pieces.join("");
}

const HEX4 = /^[0-9A-Fa-f]{4}$/;

/**
 * The text of a cell as a cell of a `| cell | cell |` row: on one line, its pipes escaped, as the
 * tables of other files are written. Only white space that changes is matched (a run of it, a tab,
 * a line break): the single spaces between words, most of a text, are not each replaced.
 */
function cellText(text: string): string {
  return text.replace(/\s{2,}|[^\S ]/g, " ").replace(/\|/g, "\\|").trim();
}

/** A number as Excel stores it, to the 15 significant digits Excel keeps: 0.30000000000000004 is 0.3. */
function numberText(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
  return String(Number.parseFloat(value.toPrecision(15)));
}

/**
 * What a workbook says of itself: its sheets in order, the part of its shared strings, the 1904
 * date system, whether it asks to be calculated when opened, and how each cell style shows a number.
 */
/** How a cell style shows a number: its kind, and its number format (since 0.99.15). */
type CellStyle = { kind: ValueKind; format?: NumberFormat };

type Workbook = {
  sheets: Array<{ name: string; part: string; hidden: boolean }>;
  sharedStrings: string | undefined;
  date1904: boolean;
  /**
   * `<calcPr fullCalcOnLoad="1">`: Excel calculates every formula when it opens the file. Writers
   * that never calculate (XlsxWriter, openpyxl) set it, and XlsxWriter caches 0 as every formula's
   * value. Read since 0.99.15.
   */
  fullCalcOnLoad: boolean;
  /** How each cell style (`s`) shows a number, by its index. */
  styles: CellStyle[];
  /** The custom date formats the cell styles name, by the order they write day and month in (`dateFormatOrder`). */
  dateFormats: { dayFirst: number; monthFirst: number } | undefined;
};

/**
 * The kind of sheet a relationship of the workbook names, at the end of its type. Only a worksheet
 * holds cells of data: a chart sheet, a dialog sheet or a macro sheet does not.
 */
const SHEET_KIND = /\/(worksheet|chartsheet|dialogsheet|xlMacrosheet|xlIntlMacrosheet)$/i;

async function readWorkbook(read: OfficeParts, names: string[]): Promise<Workbook> {
  const workbookXml = await read.small("xl/workbook.xml");
  if (!workbookXml) throw new Error("This XLSX does not contain xl/workbook.xml.");
  const relationships = readRelationships(await read.small("xl/_rels/workbook.xml.rels"), "xl");
  // Letter case does not count in the names of the parts of a package, as it does in a ZIP: a
  // relationship to worksheets/Sheet1.xml names the part xl/worksheets/sheet1.xml.
  const parts = new Set(names);
  let byLowerCase: Map<string, string> | undefined;
  /** Each relationship's part, worked out once: a workbook can name one relationship in 400,000 sheets. */
  const resolved = new Map<string, string | undefined>();
  const partOf = (target: string): string | undefined => {
    if (parts.has(target)) return target;
    if (resolved.has(target)) return resolved.get(target);
    byLowerCase ??= new Map(names.map((name) => [name.toLowerCase(), name]));
    const part = target.length > MAX_PART_NAME ? undefined : byLowerCase.get(target.toLowerCase());
    resolved.set(target, part);
    return part;
  };
  /** The part that a relationship of this type names, or else the part where Excel puts it, when the file has it. */
  const related = (type: string, usual: string): string | undefined => {
    for (const relationship of relationships.values()) {
      const part = !relationship.external && relationship.type.endsWith(`/${type}`) ? partOf(relationship.target) : undefined;
      if (part) return part;
    }
    return partOf(usual);
  };
  const sheets: Workbook["sheets"] = [];
  const listed = new Set<string>();
  let date1904 = false;
  let fullCalcOnLoad = false;
  readXml(workbookXml, {
    open(name, attributes) {
      if (name === "workbookPr" || name.endsWith(":workbookPr")) date1904 = attributes.date1904 === "1" || attributes.date1904 === "true";
      if (name === "calcPr" || name.endsWith(":calcPr")) fullCalcOnLoad = attributes.fullCalcOnLoad === "1" || attributes.fullCalcOnLoad === "true";
      if (name !== "sheet" && !name.endsWith(":sheet")) return;
      const id = attributes["r:id"] ?? Object.entries(attributes).find(([key]) => key.endsWith(":id"))?.[1];
      const relationship = id ? relationships.get(id) : undefined;
      // A sheet whose part is missing has nothing to read.
      const part = relationship && !relationship.external ? partOf(relationship.target) : undefined;
      if (!relationship || !part) return;
      // The type of the relationship tells a worksheet, wherever its part is, from a chart sheet,
      // which has no cells. A relationship that names no kind of sheet is told by the folder that
      // Excel puts worksheets in.
      const kind = SHEET_KIND.exec(relationship.type)?.[1];
      if (kind ? kind.toLowerCase() !== "worksheet" : !/worksheets\//i.test(part)) return;
      // A part listed again is not read again: a workbook can list one sheet 300,000 times.
      if (listed.has(part)) return;
      listed.add(part);
      // Excel's names have at most 31 characters, LibreOffice's a few more: a name of thousands is cut.
      sheets.push({ name: sliceWhole(decodeEscapes(attributes.name ?? `Sheet ${sheets.length + 1}`), MAX_SHEET_NAME), part, hidden: attributes.state === "hidden" || attributes.state === "veryHidden" });
    },
  });
  const styles = related("styles", "xl/styles.xml");
  return { sheets, sharedStrings: related("sharedStrings", "xl/sharedStrings.xml"), date1904, fullCalcOnLoad, ...readCellStyles(styles ? await read.small(styles) : undefined) };
}

/**
 * How each cell style shows a number, from the number format it names: its kind, and the format
 * itself for a number or a percentage (TXT-2); and the custom date formats the styles name, counted
 * once each by the order they write day and month in (TOOLS-2).
 */
function readCellStyles(xml: string | undefined): Pick<Workbook, "styles" | "dateFormats"> {
  if (!xml) return { styles: [], dateFormats: undefined };
  /** The code of each custom format. */
  const codes = new Map<number, string>();
  /** Each format's style, worked out once: a workbook may name one in thousands of styles. */
  const known = new Map<number, CellStyle>();
  /** The order of each custom date format, and those a style names. */
  const orders = new Map<number, "day-first" | "month-first">();
  const named = new Set<number>();
  const styles: CellStyle[] = [];
  let inCellStyles = false;
  const styleOf = (id: number): CellStyle => {
    let style = known.get(id);
    if (style) return style;
    const code = codes.get(id);
    const kind: ValueKind = code !== undefined ? formatKind(code)
      : BUILT_IN_DATES.has(id) ? "date"
        : BUILT_IN_TIMES.has(id) ? "time"
          : BUILT_IN_DURATIONS.has(id) ? "duration"
            : BUILT_IN_PERCENT.has(id) ? "percent" : "number";
    const format = kind === "number" || kind === "percent" ? numberFormatOf(id, code) : undefined;
    style = format ? { kind, format } : { kind };
    known.set(id, style);
    return style;
  };
  readXml(xml, {
    open(name, attributes) {
      const local = name.slice(name.indexOf(":") + 1);
      if (local === "numFmt") {
        codes.set(Number(attributes.numFmtId), attributes.formatCode ?? "");
        const order = dateFormatOrder(attributes.formatCode ?? "");
        if (order) orders.set(Number(attributes.numFmtId), order);
      } else if (local === "cellXfs") inCellStyles = true;
      else if (inCellStyles && local === "xf") {
        const id = Number(attributes.numFmtId ?? 0);
        if (orders.has(id)) named.add(id);
        styles.push(styleOf(id));
      }
    },
    close(name) {
      if (name.slice(name.indexOf(":") + 1) === "cellXfs") inCellStyles = false;
    },
  });
  let dayFirst = 0;
  let monthFirst = 0;
  for (const id of named) {
    if (orders.get(id) === "day-first") dayFirst++;
    else monthFirst++;
  }
  return { styles, dateFormats: dayFirst + monthFirst > 0 ? { dayFirst, monthFirst } : undefined };
}

/**
 * The shared strings of a workbook, read a piece at a time; the text of phonetic runs (`rPh`) is
 * left out. Each is kept as a cell is written (`cellText`), made so once: a row can name one string
 * thousands of times.
 */
async function readSharedStrings(read: OfficeParts, part: string): Promise<string[]> {
  const strings: string[] = [];
  let current: string[] | undefined;
  let inText = false;
  let inPhonetic = 0;
  let characters = 0;
  const xml = new XmlStream({
    open(name, _attributes, empty) {
      const local = name.slice(name.indexOf(":") + 1);
      if (local === "si" && !empty) current = [];
      else if (local === "si") {
        if (strings.length >= MAX_SHARED_STRINGS) throw new Error(`This XLSX has more than ${MAX_SHARED_STRINGS.toLocaleString("en-US")} different texts, more than a workbook holds. It may be built to exhaust the server, so it is not read.`);
        strings.push("");
      }
      else if (local === "rPh" && !empty) inPhonetic++;
      else if (local === "t" && !empty) inText = true;
    },
    close(name) {
      const local = name.slice(name.indexOf(":") + 1);
      if (local === "t") inText = false;
      else if (local === "rPh" && inPhonetic > 0) inPhonetic--;
      else if (local === "si" && current) {
        if (strings.length >= MAX_SHARED_STRINGS) throw new Error(`This XLSX has more than ${MAX_SHARED_STRINGS.toLocaleString("en-US")} different texts, more than a workbook holds. It may be built to exhaust the server, so it is not read.`);
        const text = cellText(decodeEscapes(current.join("")));
        strings.push(text.length < 13 ? text : (" " + text).slice(1));
        current = undefined;
      }
    },
    text(text) {
      if (!current || !inText || inPhonetic > 0) return;
      // Held in memory, not kept: bounded as the text of a file is, whatever `maxTextBytes` keeps of
      // it, since a sheet read in part may name any of them (0.99.15).
      characters += text.length;
      if (characters > MOST_OFFICE_CHARACTERS) throw new Error("This XLSX holds more text than is read from one file. Split it, and attach the part you need.");
      current.push(text);
    },
  });
  await read.stream(part, (piece) => xml.write(piece));
  return strings;
}

/**
 * A cell as it is read: its type (`t`), style (`s`), cached value and formula. In a sheet's rows
 * that are counted, not kept, only whether it holds a value (`filled`) and a shared string's number.
 */
type CellReading = { column: number; type: string; style: number; value: string[]; formula: string[]; inline: string[]; filled: boolean; hasFormula?: boolean; shared?: string; array?: CellRange };

/** An A1 reference in a formula: not part of a name or a function ("LOG10("), nor a sheet's name ("Q1!"). */
const FORMULA_REFERENCE = /(?<![A-Za-z0-9_.])(\$?)([A-Z]{1,3})(\$?)([1-9]\d{0,6})(?![A-Za-z0-9_.(!])/g;
/** A reference to whole columns ("B:B", "$B:D") or whole rows ("2:2", "$2:5") in a formula (since 0.99.15). */
const FORMULA_LINES = /(?<![A-Za-z0-9_.$])(?:(\$?)([A-Z]{1,3}):(\$?)([A-Z]{1,3})(?![A-Za-z0-9_.(!])|(\$?)([1-9]\d{0,6}):(\$?)([1-9]\d{0,6})(?![A-Za-z0-9_.(!:]))/g;

/**
 * A shared formula as one of its other cells has it: its references moved by as many rows and
 * columns as that cell is from the first, those fixed with "$" left as they are, and text in quotes
 * and quoted sheet names ('Q1 2026'!A1) unchanged. As SheetJS, exceljs and openpyxl expand them. New in 0.99.15 (TXT-10).
 */
export function shiftFormula(formula: string, rows: number, columns: number): string {
  /** A column moved, by its letters; undefined past the sheet. */
  const movedColumn = (fixed: string, letters: string) => {
    const at = cellAt(`${letters}1`);
    if (!at || at.column > MAX_COLUMN) return null;
    const column = fixed ? at.column : at.column + columns;
    return column < 1 || column > MAX_COLUMN ? undefined : `${fixed}${columnName(column)}`;
  };
  const movedRow = (fixed: string, digits: string) => {
    const at = Number(digits);
    if (at > 1_048_576) return null;
    const row = fixed ? at : at + rows;
    return row < 1 || row > 1_048_576 ? undefined : `${fixed}${row}`;
  };
  return formula.split(/("(?:[^"]|"")*"|'(?:[^']|'')*')/).map((part, index) => (index % 2 === 1 ? part : part.replace(FORMULA_REFERENCE, (found, fixedColumn: string, letters: string, fixedRow: string, digits: string) => {
    const at = cellAt(`${letters}${digits}`);
    if (!at || at.column > MAX_COLUMN || at.row > 1_048_576) return found;
    const column = fixedColumn ? at.column : at.column + columns;
    const row = fixedRow ? at.row : at.row + rows;
    if (column < 1 || row < 1 || column > MAX_COLUMN || row > 1_048_576) return "#REF!";
    return `${fixedColumn}${columnName(column)}${fixedRow}${row}`;
  }).replace(FORMULA_LINES, (found, ...groups: Array<string | undefined>) => {
    // Whole columns, or whole rows: each end moved unless it is fixed with "$".
    const [fromFixed, from, toFixed, to] = groups[1] !== undefined ? groups.slice(0, 4) : groups.slice(4, 8);
    const move = groups[1] !== undefined ? movedColumn : movedRow;
    const start = move(fromFixed ?? "", from!);
    const end = move(toFixed ?? "", to!);
    if (start === null || end === null) return found;
    return start === undefined || end === undefined ? "#REF!" : `${start}:${end}`;
  }))).join("");
}

/**
 * What the reader of a sheet is given and fills besides its rows, since 0.99.15: the number formats
 * of each column (`formats`, by column number, when the workbook has a format worth naming), and
 * whether a shared string is a number. The cells that hold a number stored as text or a cached zero
 * a formula may never have computed are marked on their row (`SheetRow.marks`).
 */
type SheetFindings = {
  formats?: Map<number, ColumnFormats>;
  /** Whether the shared string of this index is a number (`parseNumber`), worked out once per string. */
  numberString: (index: number) => boolean;
};

/** A row of a sheet as it is read: its number in Excel, whether Excel hides it, and its cells from column `start` (A is 1). New in 0.99.15. */
type SheetRow = {
  number: number;
  hidden: boolean;
  start: number;
  cells: string[];
  /** The kind of total the workbook marks the row as (TOOLS-1), the columns that mark it, and whether no mark is a sum. */
  total?: TotalHint["kind"];
  totalColumns?: [from: number, to: number];
  totalNotSum?: boolean;
  /** Its cells, by column, that hold a number stored as text, or a cached zero of a formula (since 0.99.15). */
  marks?: Array<[column: number, kind: "text" | "zero"]>;
};

/** A range of cells, by its first and last row and column. */
type CellRange = { top: number; left: number; bottom: number; right: number };

/** What the reader of a sheet finds besides the rows it keeps. New in 0.99.15. */
type SheetFacts = {
  /** The first column of `<dimension>`, when it gives a range that can be. */
  dimensionStart: number | undefined;
  /** The columns Excel hides (`<col min max hidden>`), as ranges of columns. */
  hiddenColumns: Array<[from: number, to: number]>;
  /** The range of the sheet's autoFilter, and the columns it filters by (`<filterColumn>`). */
  autoFilter: { range: string; filtering: number[] } | undefined;
  /** The merged ranges (`<mergeCell>`), which come after the rows. */
  merges: CellRange[];
  /** The rows with a value that were counted and not kept: how many, and the first and last. */
  notRead: { rows: number; first: number | undefined; last: number | undefined };
};

/** What the reader of a sheet asks of the one who keeps the text. New in 0.99.15. */
type RowSink = {
  /** A row with a value, whole: false when it is not kept, and the rows after it are only counted. */
  keep(row: SheetRow): boolean;
  /** The characters the row being read holds so far: false when it cannot be kept. */
  holding(characters: number): boolean;
  /** Called at each row counted: throws to stop the count. */
  counted?(): void;
};

/** The merged ranges of a sheet read, at most. Excel's own files have hundreds. */
const MAX_MERGES = 100_000;
/**
 * The column ranges `<cols>` hides that are kept, at most: more than a row's cells can be apart.
 * A range that overlaps or touches the one before it is joined to it (Excel writes neither).
 */
const MAX_HIDDEN_RANGES = 1_024;

const isTrue = (value: string | undefined) => value === "1" || value === "true";

/** A range of cells ("A2:A5"), in order, or undefined. */
function rangeAt(reference: string | undefined): CellRange | undefined {
  const [from, to] = (reference ?? "").split(":");
  const start = cellAt(from);
  const end = cellAt(to ?? from);
  if (!start || !end) return undefined;
  const range = { top: Math.min(start.row, end.row), left: Math.min(start.column, end.column), bottom: Math.max(start.row, end.row), right: Math.max(start.column, end.column) };
  return range.right <= MAX_COLUMN ? range : undefined;
}

/** An array formula over more than one cell (`<f t="array" ref="B2:B4">`): its range, and its formula. */
type ArrayRange = CellRange & { formula: string };

/** A range kept, with the place it came in (which of two over the same columns is shown), and whether it holds the row being read. */
type KeptRange = { range: ArrayRange; order: number; holds: boolean };

/** A heap of items, the one with the lowest key on top. */
class LowestFirst<T> {
  readonly items: T[] = [];
  constructor(private readonly key: (item: T) => number) {}

  get size(): number {
    return this.items.length;
  }

  /** The item with the lowest key, if there is one. */
  peek(): T | undefined {
    return this.items[0];
  }

  push(item: T): void {
    const items = this.items;
    let at = items.push(item) - 1;
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (this.key(items[parent]!) <= this.key(item)) break;
      items[at] = items[parent]!;
      at = parent;
    }
    items[at] = item;
  }

  pop(): T | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length === 0 || last === undefined) return top;
    let at = 0;
    for (;;) {
      let child = 2 * at + 1;
      if (child >= items.length) break;
      if (child + 1 < items.length && this.key(items[child + 1]!) < this.key(items[child]!)) child++;
      if (this.key(items[child]!) >= this.key(last)) break;
      items[at] = items[child]!;
      at = child;
    }
    items[at] = last;
    return top;
  }
}

/**
 * The ranges that hold the row being read, by column: a tree over Excel's 16,384 columns. The leaf
 * of a column has the ranges that start in it, and each node the range of its leaves that reaches
 * furthest right. Taking a range in or out, and a look-up, are each about 15 steps, however many
 * ranges there are.
 */
class RangesByColumn {
  private static readonly LEAVES = MAX_COLUMN;
  /** Node 1 is the root, the children of node n are 2n and 2n + 1, and the leaf of column c is LEAVES + c - 1. Made at the first range. */
  private nodes: Array<KeptRange | undefined> = [];
  private starting = new Map<number, KeptRange[]>();
  count = 0;

  /** Of two ranges, the one a look-up gives: the one reaching further right, then the one starting first, then the one that came first. */
  private static better(one: KeptRange | undefined, other: KeptRange | undefined): KeptRange | undefined {
    if (!one) return other;
    if (!other) return one;
    if (one.range.right !== other.range.right) return one.range.right > other.range.right ? one : other;
    if (one.range.left !== other.range.left) return one.range.left < other.range.left ? one : other;
    return one.order <= other.order ? one : other;
  }

  add(kept: KeptRange): void {
    if (this.nodes.length === 0) this.nodes = new Array<KeptRange | undefined>(2 * RangesByColumn.LEAVES).fill(undefined);
    const left = kept.range.left;
    const starting = this.starting.get(left);
    if (starting) starting.push(kept);
    else this.starting.set(left, [kept]);
    this.count++;
    this.update(left);
  }

  remove(kept: KeptRange): void {
    const left = kept.range.left;
    const starting = this.starting.get(left);
    const at = starting ? starting.indexOf(kept) : -1;
    if (!starting || at === -1) return;
    starting.splice(at, 1);
    if (starting.length === 0) this.starting.delete(left);
    this.count--;
    this.update(left);
  }

  private update(left: number): void {
    const nodes = this.nodes;
    let node = RangesByColumn.LEAVES + left - 1;
    nodes[node] = (this.starting.get(left) ?? []).reduce<KeptRange | undefined>((best, kept) => RangesByColumn.better(best, kept), undefined);
    for (node >>= 1; node >= 1; node >>= 1) {
      const best = RangesByColumn.better(nodes[2 * node], nodes[2 * node + 1]);
      if (nodes[node] === best) break;
      nodes[node] = best;
    }
  }

  /**
   * The range that holds this column, if one does. Of the ranges that start at or before it, the one
   * that reaches furthest holds it if any does (ranges of an array formula do not overlap in Excel).
   */
  at(column: number): ArrayRange | undefined {
    if (this.count === 0) return undefined;
    const nodes = this.nodes;
    let best: KeptRange | undefined;
    let low = RangesByColumn.LEAVES;
    let high = RangesByColumn.LEAVES + Math.min(column, RangesByColumn.LEAVES);
    while (low < high) {
      if (low & 1) best = RangesByColumn.better(best, nodes[low++]);
      if (high & 1) best = RangesByColumn.better(best, nodes[--high]);
      low >>= 1;
      high >>= 1;
    }
    return best && best.range.right >= column ? best.range : undefined;
  }
}

/** The first place in `list`, sorted by `key`, whose key is more than `value`. */
function placeAfter(list: readonly KeptRange[], key: (range: ArrayRange) => number, value: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (key(list[middle]!.range) <= value) low = middle + 1;
    else high = middle;
  }
  return low;
}

const topOf = (range: ArrayRange) => range.top;
const bottomOf = (range: ArrayRange) => range.bottom;

/**
 * The array formulas of one sheet whose range is kept (since 0.99.15), for the cached zeros of
 * their other cells. A sheet keeps up to `MAX_ARRAY_FORMULAS`, and each cached zero of a workbook
 * calculated when opened is looked up: not one range after another (4,096 checks a cell took
 * longer than an ingest's 2 minutes), but in a tree, by column, of the ranges that hold the row
 * being read (`RangesByColumn`). No row sorts the ranges again: a range goes into the tree at its
 * first row and out after its last, each in about 15 steps (round 3: re-sorting them all on each
 * row where that set changed, or on every row once a row number went down, made a sheet slow again).
 *
 * While row numbers only go up, a range is `pending` until its first row, `active` from it to its
 * last (two heaps: by first row, and by last), then `done`: it no longer counts toward the cap, and
 * frees room for the next. The latest `MAX_ARRAY_FORMULAS` done are still kept: once a row number
 * goes down (rows out of order, which Excel never writes), they are looked up again with the
 * others, and none is dropped for the rest of the sheet. From then on, the cap counts the ranges
 * active or pending at that point and those added after, not the remembered done ones. The ranges
 * are then kept sorted by first row and by last row, and going from one row to the next takes in or
 * out only the ranges with a first or last row between the two. That move waits for the first
 * cached zero looked up in a row (round 4): rows with none, empty rows too, cost nothing, however
 * far their numbers jump. A workbook not calculated when opened keeps no range (`sheetReader`).
 */
class ArrayRanges {
  private readonly holding = new RangesByColumn();
  private ordered = true;
  private row = 0;
  /** Out of order: the row the tree was last moved to (`move`), which the row being read may not be yet. */
  private applied = 0;
  private order = 0;
  /** In order: by first row, the ranges still to come; by last row, those that hold the row. */
  private readonly pending = new LowestFirst<KeptRange>((kept) => kept.range.top);
  private readonly active = new LowestFirst<KeptRange>((kept) => kept.range.bottom);
  private done: KeptRange[] = [];
  /** Out of order: all the ranges kept, by first row and by last row, and how many count toward the cap. */
  private byTop: KeptRange[] = [];
  private byBottom: KeptRange[] = [];
  private counted = 0;

  /** Whether a range is kept: if none is, no cell is looked up. */
  get empty(): boolean {
    return this.ordered ? this.active.size === 0 && this.pending.size === 0 : this.byTop.length === 0;
  }

  /** A row starts, with this number. */
  startRow(row: number): void {
    if (this.ordered && row < this.row) this.unorder();
    this.row = row;
    // Out of order, the tree moves to this row at its first cached zero looked up (`at`), or when a range is added.
    if (!this.ordered) return;
    for (let first = this.active.peek(); first && first.range.bottom < row; first = this.active.peek()) {
      this.active.pop();
      this.release(first);
      this.done.push(first);
    }
    for (let first = this.pending.peek(); first && first.range.top <= row; first = this.pending.peek()) {
      this.pending.pop();
      if (first.range.bottom >= row) this.take(first);
      else this.done.push(first);
    }
    // The latest done are kept, at most twice the cap at a time.
    if (this.done.length >= 2 * MAX_ARRAY_FORMULAS) this.done = this.done.slice(-MAX_ARRAY_FORMULAS);
  }

  /** The first cell of an array formula closed, in the row being read: its range is kept, if it has rows still to come and there is room. */
  add(range: ArrayRange): void {
    if (range.bottom < this.row) return;
    if (this.ordered ? this.active.size + this.pending.size >= MAX_ARRAY_FORMULAS : this.counted >= MAX_ARRAY_FORMULAS) return;
    const kept: KeptRange = { range, order: this.order++, holds: false };
    if (this.ordered) {
      if (range.top <= this.row) this.take(kept);
      else this.pending.push(kept);
      return;
    }
    this.counted++;
    this.catchUp();
    this.byTop.splice(placeAfter(this.byTop, topOf, range.top), 0, kept);
    this.byBottom.splice(placeAfter(this.byBottom, bottomOf, range.bottom), 0, kept);
    if (range.top <= this.row) this.take(kept);
  }

  /** The array formula whose range holds this column of the row being read, if one does. */
  at(column: number): ArrayRange | undefined {
    if (!this.ordered) this.catchUp();
    return this.holding.at(column);
  }

  /** Out of order: the tree moved to the row being read, if it is not there yet. */
  private catchUp(): void {
    if (this.applied === this.row) return;
    this.move(this.applied, this.row);
    this.applied = this.row;
  }

  private take(kept: KeptRange): void {
    kept.holds = true;
    this.holding.add(kept);
    if (this.ordered) this.active.push(kept);
  }

  private release(kept: KeptRange): void {
    kept.holds = false;
    this.holding.remove(kept);
  }

  /** A row number went down: from now on, all the ranges kept are looked up, and none is dropped. */
  private unorder(): void {
    this.ordered = false;
    // The tree holds the ranges of the last row read in order.
    this.applied = this.row;
    this.counted = this.active.size + this.pending.size;
    const all = [...this.done, ...this.active.items, ...this.pending.items];
    this.done = [];
    this.byTop = all.slice().sort((one, other) => one.range.top - other.range.top);
    this.byBottom = all.sort((one, other) => one.range.bottom - other.range.bottom);
  }

  /** Out of order, from row `from` to row `to`: the ranges with a first or last row between the two go in or out of the tree. */
  private move(from: number, to: number): void {
    if (to > from) {
      // Out: those whose last row is in [from, to). In: those whose first row is in (from, to] and that reach `to`.
      for (let at = placeAfter(this.byBottom, bottomOf, from - 1); at < this.byBottom.length && this.byBottom[at]!.range.bottom < to; at++) {
        const kept = this.byBottom[at]!;
        if (kept.holds) this.release(kept);
      }
      for (let at = placeAfter(this.byTop, topOf, from); at < this.byTop.length && this.byTop[at]!.range.top <= to; at++) {
        const kept = this.byTop[at]!;
        if (!kept.holds && kept.range.bottom >= to) this.take(kept);
      }
    } else if (to < from) {
      // Out: those whose first row is in (to, from]. In: those whose last row is in [to, from) and that start by `to`.
      for (let at = placeAfter(this.byTop, topOf, to); at < this.byTop.length && this.byTop[at]!.range.top <= from; at++) {
        const kept = this.byTop[at]!;
        if (kept.holds) this.release(kept);
      }
      for (let at = placeAfter(this.byBottom, bottomOf, to - 1); at < this.byBottom.length && this.byBottom[at]!.range.bottom < from; at++) {
        const kept = this.byBottom[at]!;
        if (!kept.holds && kept.range.top <= to) this.take(kept);
      }
    }
  }
}

/**
 * Reads the rows of one sheet, a piece at a time. Each row with a value is offered to `sink.keep`,
 * from the first, until one is not kept (or `sink.holding` says the row being read cannot be): from
 * there on, the rows are only counted, as they are when `countOnly`. Its hidden columns, autoFilter
 * and merged cells are read in either way. Empty rows are left out.
 */
function sheetReader(workbook: Workbook, strings: string[], sink: RowSink, countOnly: boolean, found: SheetFindings, tableTotals: ReadonlyMap<number, [from: number, to: number]> = new Map()): { xml: XmlStream; rows: SheetRow[]; facts: SheetFacts } {
  const rows: SheetRow[] = [];
  const facts: SheetFacts = { dimensionStart: undefined, hiddenColumns: [], autoFilter: undefined, merges: [], notRead: { rows: 0, first: undefined, last: undefined } };
  let counting = countOnly;
  let inRow = false;
  let row: Map<number, string> | undefined;
  /** In a row counted: whether it has a value. */
  let rowFilled = false;
  let rowNumber = 0;
  let rowHidden = false;
  /** The cells of the row being read that hold a SUM or SUBTOTAL of the cells above them (`totalFormulaOf`, TOOLS-1): their columns, and whether one is a sum. */
  let totalFormula: { from: number; to: number; sum: boolean } | undefined;
  /** The characters of the row being read: the text of its cells in the XML, and the shared strings they name. */
  let held = 0;
  const toCounting = () => {
    counting = true;
    row = undefined;
    rowFilled = true;
  };
  const hold = (characters: number) => {
    held += characters;
    if (!counting && !sink.holding(held)) toCounting();
  };
  let nextColumn = 1;
  let cell: CellReading | undefined;
  /** Which text of the cell is being read: its value, its formula, or the text of an inline string. */
  let reading: "value" | "formula" | "inline" | undefined;
  let inInline = false;
  let inPhonetic = 0;
  let inAutoFilter = false;
  let inCustomView = 0;
  /** The first cell of each shared formula of the sheet, by its group (`si`): its formula, row and column (TXT-10). */
  const sharedFormulas = new Map<string, { formula: string; row: number; column: number }>();
  /**
   * The array formulas over more than one cell (`<f t="array" ref="B2:B4">`) whose range has rows
   * still to come, with their formula. Only the first cell has the `<f>`: XlsxWriter writes zeros in
   * the others, and asks Excel to calculate when opening (since 0.99.15).
   */
  const arrayFormulas = new ArrayRanges();
  /** The cells of the row being read that are a number stored as text, or a cached zero (since 0.99.15). */
  let marks: Array<[column: number, kind: "text" | "zero"]> = [];
  /** The value of a cell other than a shared string, as Excel shows it. */
  const valueOf = (reading: CellReading): string => {
    const raw = reading.value.join("");
    switch (reading.type) {
      case "inlineStr": return decodeEscapes(reading.inline.join(""));
      case "str": return decodeEscapes(raw);
      case "b": return raw === "1" ? "TRUE" : raw === "0" ? "FALSE" : raw;
      case "e": return raw;
      case "d": return raw.replace("T", " ").replace(/(?::00)?(?:\.0+)?Z?$/, "");
    }
    /** The cell's formula, as `=…`, or "" when it has none. */
    const formulaOf = (array?: { formula: string }) => {
      const formula = reading.formula.join("");
      if (formula) return `=${decodeEscapes(formula)}`;
      // Another cell of a shared formula, with no value: the first cell's formula, moved (TXT-10).
      const first = reading.shared !== undefined ? sharedFormulas.get(reading.shared) : undefined;
      if (first) return `=${decodeEscapes(shiftFormula(first.formula, rowNumber - first.row, reading.column - first.column))}`;
      // Another cell of an array formula: the one formula of its range, as Excel shows it in each.
      return array?.formula ? `=${decodeEscapes(array.formula)}` : "";
    };
    if (raw === "") return formulaOf();
    const number = Number(raw);
    if (!Number.isFinite(number)) return raw;
    // A cached 0 of a formula, in a workbook that asks to be calculated when opened (since 0.99.15):
    // of the cell's own formula, or of the array formula whose range holds the cell.
    const array = workbook.fullCalcOnLoad && number === 0 && !reading.hasFormula && !arrayFormulas.empty ? arrayFormulas.at(reading.column) : undefined;
    const formulaZero = workbook.fullCalcOnLoad && number === 0 && (reading.hasFormula || array !== undefined);
    const style = workbook.styles[reading.style];
    const kind = style?.kind ?? "number";
    if (kind === "date" || kind === "time" || kind === "duration") {
      // A cached 0 of a formula in a workbook that asks to be calculated when opened is no date
      // (1899-12-31) and no time: the formula is written, which no date reader takes (since 0.99.15).
      if (formulaZero) return formulaOf(array);
      return kind === "duration" ? excelDuration(number) : excelDate(number, kind, workbook.date1904);
    }
    if (formulaZero) marks.push([reading.column, "zero"]);
    const text = kind === "percent" ? `${numberText(number * 100)}%` : formattedCell(style?.format, number, numberText(number));
    if (found.formats) {
      let formats = found.formats.get(reading.column);
      if (!formats) found.formats.set(reading.column, (formats = new Map()));
      tallyFormat(formats, style?.format, number);
    }
    return text;
  };
  const local = (name: string) => name.slice(name.indexOf(":") + 1);
  const xml = new XmlStream({
    open(name, attributes: XmlAttributes, empty) {
      const tag = local(name);
      if (tag === "dimension") {
        const range = rangeAt(attributes.ref);
        if (range) facts.dimensionStart = range.left;
      } else if (tag === "row") {
        rowNumber = Number(attributes.r) || rowNumber + 1;
        rowHidden = isTrue(attributes.hidden);
        // Only a workbook calculated when opened looks up a cached zero among the ranges, and so keeps them.
        if (workbook.fullCalcOnLoad) arrayFormulas.startRow(rowNumber);
        totalFormula = undefined;
        marks = [];
        nextColumn = 1;
        held = 0;
        rowFilled = false;
        inRow = !empty;
        row = inRow && !counting ? new Map() : undefined;
      } else if (tag === "c" && inRow) {
        const at = cellAt(attributes.r);
        const column = at ? at.column : nextColumn;
        nextColumn = column + 1;
        // Past Excel's last column there is no cell: a row of millions of them is not kept.
        cell = empty || column > MAX_COLUMN ? undefined : { column, type: attributes.t ?? "n", style: Number(attributes.s ?? 0), value: [], formula: [], inline: [], filled: false };
      } else if (cell) {
        if (tag === "v" && !empty) reading = "value";
        else if (tag === "f") {
          cell.hasFormula = true;
          if (attributes.t === "shared" && attributes.si !== undefined) cell.shared = attributes.si;
          if (attributes.t === "array") {
            const range = rangeAt(attributes.ref);
            if (range && (range.bottom > range.top || range.right > range.left)) cell.array = range;
          }
          if (!empty) reading = "formula";
        }
        else if (tag === "is" && !empty) inInline = true;
        else if (tag === "rPh" && !empty) inPhonetic++;
        else if (tag === "t" && inInline && !empty) reading = "inline";
      } else if (tag === "col") {
        if (isTrue(attributes.hidden) && facts.hiddenColumns.length < MAX_HIDDEN_RANGES) {
          const from = Math.max(1, Number(attributes.min) || 0);
          const to = Math.min(MAX_COLUMN, Number(attributes.max) || from);
          const previous = facts.hiddenColumns.at(-1);
          if (from > to || from > MAX_COLUMN) {
            // Not a range.
          } else if (previous && from <= previous[1] + 1 && to >= previous[0] - 1) {
            previous[0] = Math.min(previous[0], from);
            previous[1] = Math.max(previous[1], to);
          } else {
            facts.hiddenColumns.push([from, to]);
          }
        }
      } else if (tag === "customSheetView") {
        // A view saved by name has a filter of its own, which is not the sheet's.
        if (!empty) inCustomView++;
      } else if (tag === "autoFilter" && inCustomView === 0 && !facts.autoFilter) {
        const range = rangeAt(attributes.ref);
        if (range) facts.autoFilter = { range: `${columnName(range.left)}${range.top}:${columnName(range.right)}${range.bottom}`, filtering: [] };
        inAutoFilter = !empty && range !== undefined;
      } else if (tag === "filterColumn" && inAutoFilter && facts.autoFilter) {
        // The column by its place in the filter's range, from 0.
        const first = rangeAt(facts.autoFilter.range)!.left;
        const column = first + (Number(attributes.colId) || 0);
        if (column <= MAX_COLUMN && facts.autoFilter.filtering.length < 1_024 && !facts.autoFilter.filtering.includes(column)) facts.autoFilter.filtering.push(column);
      } else if (tag === "mergeCell" && facts.merges.length < MAX_MERGES) {
        const range = rangeAt(attributes.ref);
        if (range && (range.bottom > range.top || range.right > range.left)) facts.merges.push(range);
      }
    },
    close(name) {
      const tag = local(name);
      if (tag === "v" || tag === "f" || tag === "t") {
        reading = undefined;
      } else if (tag === "is") {
        inInline = false;
      } else if (tag === "rPh") {
        if (inPhonetic > 0) inPhonetic--;
      } else if (tag === "autoFilter") {
        inAutoFilter = false;
      } else if (tag === "customSheetView") {
        if (inCustomView > 0) inCustomView--;
      } else if (tag === "c" && cell) {
        if (counting) {
          if (cell.type === "s") {
            const index = cell.value.join("").trim();
            if (/^\d+$/.test(index) && (strings[Number(index)] ?? "") !== "") rowFilled = true;
          } else if (cell.filled) {
            rowFilled = true;
          }
        } else if (row) {
          let text: string;
          if (cell.type === "s") {
            // A shared string counts at its length each time a cell names it, before the row keeps
            // it: in a few bytes each, one row can name a string of a million characters thousands
            // of times. It was made a cell's text when it was read, and is kept, not copied.
            // The cell names it by its number, in digits. A cell without one (`<c t="s"></c>`, an
            // empty `<v>`) is empty: read as a number, no digits are 0, the first string.
            const index = cell.value.join("").trim();
            text = /^\d+$/.test(index) ? strings[Number(index)] ?? "" : "";
            hold(text.length);
            if (text !== "" && found.numberString(Number(index))) marks.push([cell.column, "text"]);
          } else {
            // The first cell of a shared formula: kept, for its other cells (TXT-10).
            if (cell.shared !== undefined && cell.formula.length > 0 && !sharedFormulas.has(cell.shared) && sharedFormulas.size < MAX_SHARED_FORMULAS) {
              sharedFormulas.set(cell.shared, { formula: cell.formula.join(""), row: rowNumber, column: cell.column });
            }
            // The first cell of an array formula over more than one cell: its range kept, for the others.
            if (cell.array && workbook.fullCalcOnLoad) arrayFormulas.add({ ...cell.array, formula: cell.formula.join("") });
            text = cellText(valueOf(cell));
            // A number stored as text: an inline string, or a formula's text result (since 0.99.15).
            if ((cell.type === "inlineStr" || cell.type === "str") && text !== "" && parseNumber(text) !== undefined) marks.push([cell.column, "text"]);
          }
          if (text !== "" && row) row.set(cell.column, text);
          else if (text !== "" && counting) rowFilled = true;
          // The formula of a number tells a total row, though the cell is written with its value (TOOLS-1, 0.99.15).
          if (cell.type === "n" && cell.formula.length > 0) {
            const mark = totalFormulaOf(cell.formula.join(""), cell.column, rowNumber);
            if (mark) totalFormula = { from: Math.min(totalFormula?.from ?? cell.column, cell.column), to: Math.max(totalFormula?.to ?? cell.column, cell.column), sum: (totalFormula?.sum ?? false) || mark.sum };
          }
        }
        cell = undefined;
      } else if (tag === "row" && inRow) {
        inRow = false;
        if (!counting && row && row.size > 0) {
          let first = MAX_COLUMN;
          let last = 0;
          for (const column of row.keys()) {
            if (column < first) first = column;
            if (column > last) last = column;
          }
          const cells: string[] = [];
          for (let column = first; column <= last; column++) cells.push(row.get(column) ?? "");
          const table = tableTotals.get(rowNumber);
          const total = table ? "table" : totalFormula ? "formula" : undefined;
          const totalColumns: [number, number] | undefined = table ?? (totalFormula ? [totalFormula.from, totalFormula.to] : undefined);
          const rowMarks = marks.filter(([column]) => row!.has(column));
          const read: SheetRow = {
            number: rowNumber, hidden: rowHidden, start: first, cells,
            ...(total ? { total, ...(totalColumns ? { totalColumns } : {}), ...(!table && totalFormula && !totalFormula.sum ? { totalNotSum: true } : {}) } : {}),
            ...(rowMarks.length > 0 ? { marks: rowMarks } : {}),
          };
          if (sink.keep(read)) rows.push(read);
          else toCounting();
        }
        if (counting && rowFilled) {
          facts.notRead.rows++;
          facts.notRead.first ??= rowNumber;
          facts.notRead.last = rowNumber;
          sink.counted?.();
        }
        row = undefined;
      }
    },
    text(text) {
      if (!cell || reading === undefined) return;
      if (counting) {
        // Only whether the cell holds something, and a shared string's number, are kept.
        if (cell.type === "s" && reading === "value") {
          if (cell.value.length < 4) cell.value.push(text);
        } else if (reading !== "inline" || inPhonetic === 0) {
          if (/\S/.test(text)) cell.filled = true;
        }
        return;
      }
      // What a row holds is counted before the row ends: one cell can be megabytes of text.
      hold(text.length);
      if (counting) {
        if (/\S/.test(text)) cell.filled = true;
        return;
      }
      if (reading === "inline") {
        if (inPhonetic === 0) cell.inline.push(text);
      } else {
        cell[reading].push(text);
      }
    },
  });
  return { xml, rows, facts };
}

/** Written after the last row kept of a sheet read in part, and under the heading of a sheet not read. */
const NOT_READ = "[Not read:";
/** Starts the block of a sheet's notes and comments, after its rows. */
const NOTES_HEADING = "Notes:";
/** How long the rows of the sheets after a cut may be counted, in all; past it they are not counted. */
const COUNT_LATER_MS = 5_000;
/** The notes of one sheet kept, at most. */
const MAX_NOTES = 10_000;
/** The cells a sheet's merged ranges may fill, at most, all ranges together. */
const MAX_FILL_STEPS = 4_000_000;
/** A merged label longer than this is not written again in the rows its range covers: a paragraph, not a label. */
const MAX_FILLED_LABEL = 1_000;

/** Thrown to stop counting the rows of the sheets after a cut when their time is up. */
class CountTimeUp extends Error {}

/** The UTF-8 bytes of a text. */
const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");
/**
 * The line breaks ingest adds to a line it splits at 2,000 characters, at most: it cuts after a
 * space near the end of each piece, so a piece has at least four fifths of them.
 */
const splitBreaks = (length: number) => (length > MAX_LINE_CHARACTERS ? Math.ceil(length / (MAX_LINE_CHARACTERS * 0.8)) : 0);

/** A row's line, its cells written from column `first` (empty cells before its own first one). */
function rowLine(row: SheetRow, first: number): string {
  const lead = row.start > first ? `${Array.from({ length: row.start - first }, () => "").join(" | ")} | ` : "";
  return `Row ${row.number}${row.hidden ? " (hidden)" : ""}: | ${lead}${row.cells.join(" | ")} |`;
}

/** The `Columns:` line of the columns `first` to `last`. */
function columnsLine(first: number, last: number): string | undefined {
  const count = last - first + 1;
  if (count <= 0) return undefined;
  return count <= MAX_LISTED_COLUMNS
    ? `Columns: | ${Array.from({ length: count }, (_, index) => columnName(first + index)).join(" | ")} |`
    : `Columns: ${columnName(first)} to ${columnName(last)}`;
}

/** Columns as a list of ranges: "D", "D, F to H". At most 50 ranges are named. */
function columnRanges(columns: number[]): string {
  const sorted = [...new Set(columns)].sort((left, right) => left - right);
  const ranges: string[] = [];
  for (let at = 0; at < sorted.length;) {
    let end = at;
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end]! + 1) end++;
    ranges.push(end === at ? columnName(sorted[at]!) : `${columnName(sorted[at]!)} to ${columnName(sorted[end]!)}`);
    at = end + 1;
  }
  return ranges.length > 50 ? `${ranges.slice(0, 50).join(", ")}, …` : ranges.join(", ");
}

/** Ranges of columns sorted, those that overlap or touch joined, the empty ones left out. */
function joinedRanges(ranges: Array<[from: number, to: number]>): Array<[number, number]> {
  const sorted = ranges.filter(([from, to]) => from <= to).sort((left, right) => left[0] - right[0]);
  const joined: Array<[number, number]> = [];
  for (const [from, to] of sorted) {
    const previous = joined.at(-1);
    if (previous && from <= previous[1] + 1) previous[1] = Math.max(previous[1], to);
    else joined.push([from, to]);
  }
  return joined;
}

/** Ranges of columns, sorted and apart, as `columnRanges` names them: at most 50 are named. */
function rangesText(ranges: Array<[from: number, to: number]>): string {
  const named = ranges.slice(0, 50).map(([from, to]) => (from === to ? columnName(from) : `${columnName(from)} to ${columnName(to)}`));
  return ranges.length > 50 ? `${named.join(", ")}, …` : named.join(", ");
}

/**
 * Fills vertical merges of labels (TOOLS-3, TXT-1, decision 38 M3): the cell a merged range
 * starts with, when it holds a label (`isMergedLabel`), is written again in each row the range
 * covers below it, in its own column; the other columns of a range are not filled, a number is
 * never written again, nor is a cell that holds a value of its own. Ranges that overlap (Excel
 * writes none) take the label of a cell as the file wrote it, never one filled. Gives the cells
 * filled, by row and column. Each label written is first offered to `room` (its characters and
 * bytes): a cell it has no room for is left as the file wrote it, and counted (`leftOut`), so that
 * labels never take the place of rows. A label longer than `MAX_FILLED_LABEL` is not written again.
 */
function fillMerges(rows: SheetRow[], merges: CellRange[], room: (characters: number, bytes: number) => boolean = () => true): { filled: Array<[row: SheetRow, column: number]>; leftOut: number } {
  if (merges.length === 0 || rows.length === 0) return { filled: [], leftOut: 0 };
  const byNumber = new Map(rows.map((row) => [row.number, row]));
  const last = rows.at(-1)!.number;
  const written = (row: SheetRow | undefined, column: number) => (row && column >= row.start ? row.cells[column - row.start] ?? "" : "");
  // The labels as the file wrote them, before any is filled.
  const labels = merges.map((range) => {
    const label = range.bottom > range.top ? written(byNumber.get(range.top), range.left) : "";
    return isMergedLabel(label) ? label : undefined;
  });
  const filled: Array<[SheetRow, number]> = [];
  const done = new Set<string>();
  let steps = 0;
  let leftOut = 0;
  merges.forEach((range, index) => {
    const label = labels[index];
    if (label === undefined || label.length > MAX_FILLED_LABEL) return;
    const labelBytes = bytesOf(label);
    // The breaks ingest may add to a line made longer by the label.
    const breaks = Math.ceil(label.length / (MAX_LINE_CHARACTERS * 0.8));
    for (let number = range.top + 1; number <= Math.min(range.bottom, last); number++) {
      if (++steps > MAX_FILL_STEPS) return;
      const row = byNumber.get(number);
      if (!row || written(row, range.left) !== "") continue;
      const key = `${number}:${range.left}`;
      if (done.has(key)) continue;
      done.add(key);
      // The cells the row gains, each with its " | ", besides the label: counted before it is written.
      const added = range.left < row.start ? row.start - range.left : Math.max(0, range.left - (row.start + row.cells.length) + 1);
      if (!room(label.length + 3 * added + breaks, labelBytes + 3 * added + breaks)) {
        leftOut++;
        continue;
      }
      if (range.left < row.start) {
        row.cells = [label, ...Array.from({ length: row.start - range.left - 1 }, () => ""), ...row.cells];
        row.start = range.left;
      } else {
        while (row.start + row.cells.length <= range.left) row.cells.push("");
        row.cells[range.left - row.start] = label;
      }
      filled.push([row, range.left]);
    }
  });
  return { filled, leftOut };
}

/**
 * The notes and comments of a sheet, as lines for its `Notes:` block: the threaded comments of
 * Excel first, each `Note C3 (comment): …` and its replies `Note C3 (reply): …`, then the notes,
 * `Note C3: …`. A threaded comment is also kept as a note, behind Excel's "[Threaded comment]"
 * notice: that copy is left out when its comment is read, and its notice taken off otherwise.
 * Empty when the sheet has none, or its parts cannot be read within the limits.
 */
async function readNotes(read: OfficeParts, part: string): Promise<string[]> {
  const folder = part.slice(0, part.lastIndexOf("/"));
  const file = part.slice(part.lastIndexOf("/") + 1);
  const relationships = readRelationships(await read.small(`${folder}/_rels/${file}.rels`, undefined, true), folder);
  let legacy: string | undefined;
  let threaded: string | undefined;
  for (const { target, type, external } of relationships.values()) {
    if (external) continue;
    if (/\/comments$/i.test(type)) legacy ??= target;
    else if (/\/threadedComment$/i.test(type)) threaded ??= target;
  }
  const lines: string[] = [];
  const commented = new Set<string>();
  const add = (line: string) => {
    if (lines.length < MAX_NOTES) lines.push(line);
  };
  const threadedXml = threaded ? await read.small(threaded, undefined, true) : undefined;
  if (threadedXml) {
    let current: { ref: string; reply: boolean; text: string[] } | undefined;
    let inText = false;
    readXml(threadedXml, {
      open(name, attributes, empty) {
        const tag = name.slice(name.indexOf(":") + 1);
        if (tag === "threadedComment" && !empty) current = { ref: (attributes.ref ?? "").toUpperCase(), reply: attributes.parentId !== undefined, text: [] };
        else if (tag === "text" && current && !empty) inText = true;
      },
      close(name) {
        const tag = name.slice(name.indexOf(":") + 1);
        if (tag === "text") inText = false;
        else if (tag === "threadedComment" && current) {
          const text = cellText(decodeEscapes(current.text.join("")));
          if (cellAt(current.ref) && text) {
            commented.add(current.ref);
            add(`Note ${current.ref} (${current.reply ? "reply" : "comment"}): ${text}`);
          }
          current = undefined;
        }
      },
      text(text) {
        if (current && inText) current.text.push(text);
      },
    });
  }
  const legacyXml = legacy ? await read.small(legacy, undefined, true) : undefined;
  if (legacyXml) {
    let current: { ref: string; text: string[] } | undefined;
    let inText = 0;
    let inPhonetic = 0;
    readXml(legacyXml, {
      open(name, attributes, empty) {
        const tag = name.slice(name.indexOf(":") + 1);
        if (tag === "comment" && !empty) current = { ref: (attributes.ref ?? "").toUpperCase(), text: [] };
        else if (tag === "rPh" && !empty) inPhonetic++;
        else if (tag === "t" && current && !empty) inText++;
      },
      close(name) {
        const tag = name.slice(name.indexOf(":") + 1);
        if (tag === "t") inText = Math.max(0, inText - 1);
        else if (tag === "rPh") inPhonetic = Math.max(0, inPhonetic - 1);
        else if (tag === "comment" && current) {
          const raw = decodeEscapes(current.text.join(""));
          const notice = raw.trimStart().startsWith("[Threaded comment]");
          if (cellAt(current.ref) && !(notice && commented.has(current.ref))) {
            // Excel's notice, then "Comment:" and the comment, and "Reply:" before each reply.
            const at = notice ? raw.search(/(^|\n)\s*Comment:/) : -1;
            const text = cellText(notice ? (at === -1 ? raw.replace(/^\s*\[Threaded comment\]/, "") : raw.slice(at).replace(/^\s*Comment:/, "")) : raw);
            if (text) add(`Note ${current.ref}: ${text}`);
          }
          current = undefined;
        }
      },
      text(text) {
        if (current && inText > 0 && inPhonetic === 0) current.text.push(text);
      },
    });
  }
  return lines;
}

/** A sheet as it was read, before its text is written. */
type SheetRead = {
  heading: string;
  /** The rows read and held, and how many of them are kept: those after are not read. */
  rows: SheetRow[];
  keep: number;
  facts: SheetFacts;
  /** Whether every row of the sheet with a value is among `rows`, or counted in `facts.notRead`. */
  counted: boolean;
  /** Its notes, for a sheet read whole; undefined when they were not read. */
  notes: string[] | undefined;
  /** Notes the text had no room for. */
  notesLeftOut: number;
  /** The cells its merged ranges filled, and those the text had no room to fill. */
  filled: Array<[row: SheetRow, column: number]>;
  fillsLeftOut: number;
  /** Whether its notes were not read whole: the most XML read from one file was reached. */
  notesLost: boolean;
  /** The number formats of its columns, by column number, when the workbook names formats (TXT-2). */
  formats: Map<number, ColumnFormats> | undefined;
};

/** What `sheetLines` tells of the lines it writes, each line as its index among them (from 1). */
type SheetLineFacts = {
  /** Each cell filled by a merged range: its line, and its index in the row written. */
  filled: Array<[line: number, column: number]>;
  /** Each row line the workbook marks as a total (TOOLS-1), as its hint with the line among them. */
  totals: TotalHint[];
  /** Each cell of a number stored as text, and each cached zero of a formula: its line and index in the row written (since 0.99.15). */
  textNumbers: Array<[line: number, column: number]>;
  formulaZeros: Array<[line: number, column: number]>;
};

/** The rows of a sheet that were not read: null when not all of them were counted. */
const rowsNotRead = (sheet: SheetRead): number | null => (sheet.counted ? sheet.rows.length - sheet.keep + sheet.facts.notRead.rows : null);
const firstNotRead = (sheet: SheetRead): number | undefined => (sheet.keep < sheet.rows.length ? sheet.rows[sheet.keep]!.number : sheet.facts.notRead.first);
const lastNotRead = (sheet: SheetRead): number | undefined => sheet.facts.notRead.last ?? (sheet.keep < sheet.rows.length ? sheet.rows.at(-1)!.number : undefined);
/** Whether rows of the sheet were not read, or may not have been. */
const isPartial = (sheet: SheetRead) => rowsNotRead(sheet) !== 0;

const count = (value: number) => value.toLocaleString("en-US");

/** The line written where the rows of a sheet stop being read (TXT-6). */
function notReadLine(sheet: SheetRead, why: string): string {
  const missing = rowsNotRead(sheet);
  const first = firstNotRead(sheet);
  const last = lastNotRead(sheet);
  if (sheet.keep > 0) {
    if (missing === null) return `${NOT_READ} the rest of this sheet, after row ${count(sheet.rows[sheet.keep - 1]!.number)}, ${why}; its rows were not counted]`;
    return `${NOT_READ} ${count(missing)} more ${missing === 1 ? "row" : "rows"} of this sheet, ${first === last ? `row ${count(first!)}` : `rows ${count(first!)} to ${count(last!)}`}, ${why}]`;
  }
  if (missing === null) return `${NOT_READ} this sheet, ${why}; its rows were not counted]`;
  return `${NOT_READ} this sheet's ${count(missing)} ${missing === 1 ? "row" : "rows"} with values, ${first === last ? `row ${count(first!)}` : `rows ${count(first!)} to ${count(last!)}`}, ${why}]`;
}

/**
 * The lines of a sheet's section after its heading, as kept: its `Columns:` line from the widest
 * row kept, its rows, where its rows stop being read, its hidden columns, its autoFilter and its
 * notes. The `Columns:` line names the number formats of the columns (TXT-2, decision 33). `facts`
 * gets the lines of the cells filled, of the total rows, of the numbers stored as text and of the
 * cached zeros, with the cell's index in its row.
 */
function sheetLines(sheet: SheetRead, why: string, facts?: SheetLineFacts): string[] {
  const kept = sheet.rows.slice(0, sheet.keep);
  if (kept.length === 0) return [isPartial(sheet) ? notReadLine(sheet, why) : NO_VALUES];
  let first = sheet.facts.dimensionStart ?? 1;
  let last = 0;
  for (const row of kept) {
    if (row.start < first) first = row.start;
    if (row.start + row.cells.length - 1 > last) last = row.start + row.cells.length - 1;
  }
  const lines: string[] = [];
  const columns = columnsLine(first, last);
  // The formats of the columns, on the sheet's `Columns:` line (TXT-2, decision 33): no line moves.
  const formats = sheet.formats && sheet.formats.size > 0 ? new Map([...sheet.formats].sort(([left], [right]) => left - right).map(([column, tally]) => [columnName(column), tally])) : undefined;
  if (columns) lines.push(formats ? columnsLineWithFormats(columns, formats) : columns);
  const filledRows = new Map<SheetRow, number[]>();
  for (const [row, column] of sheet.filled) filledRows.set(row, [...filledRows.get(row) ?? [], column]);
  for (const row of kept) {
    const at = filledRows.get(row);
    if (facts) {
      if (at) for (const column of at) facts.filled.push([lines.length + 1, column - first]);
      if (row.total) {
        // The columns that mark it, as indexes in the row written.
        const columns: [number, number] | undefined = row.totalColumns ? [Math.max(0, row.totalColumns[0] - first), Math.max(0, row.totalColumns[1] - first)] : undefined;
        facts.totals.push({ line: lines.length + 1, kind: row.total, ...(columns ? { columns } : {}), ...(row.totalNotSum ? { notSum: true as const } : {}) });
      }
      for (const [column, kind] of row.marks ?? []) (kind === "text" ? facts.textNumbers : facts.formulaZeros).push([lines.length + 1, column - first]);
    }
    lines.push(rowLine(row, first));
  }
  if (isPartial(sheet)) lines.push(notReadLine(sheet, why));
  if (sheet.fillsLeftOut > 0) lines.push(`${NOT_READ} the label of ${count(sheet.fillsLeftOut)} merged ${sheet.fillsLeftOut === 1 ? "cell" : "cells"}, not written again in the ${sheet.fillsLeftOut === 1 ? "row" : "rows"} its range covers, past the most text kept from one file]`);
  // From the ranges, clipped to the columns written and joined: never one entry per column.
  const hidden = joinedRanges(sheet.facts.hiddenColumns.map(([from, to]): [number, number] => [Math.max(from, first), Math.min(to, last)]));
  if (hidden.length > 0) lines.push(`Hidden columns: ${rangesText(hidden)}`);
  const filter = sheet.facts.autoFilter;
  if (filter) lines.push(`AutoFilter: ${filter.range}${filter.filtering.length > 0 ? `, filtering by ${filter.filtering.length === 1 ? "column" : "columns"} ${columnRanges(filter.filtering)}` : ""}`);
  if (!isPartial(sheet) && sheet.notes && (sheet.notes.length > 0 || sheet.notesLeftOut > 0 || sheet.notesLost)) {
    lines.push(NOTES_HEADING, ...sheet.notes);
    if (sheet.notesLeftOut > 0) lines.push(`${NOT_READ} ${count(sheet.notesLeftOut)} more ${sheet.notesLeftOut === 1 ? "note" : "notes"}, past the most text kept from one file]`);
    if (sheet.notesLost) lines.push(`${NOT_READ} ${sheet.notes.length > 0 ? "the rest of " : ""}this sheet's notes and comments, past the most XML read from one file]`);
  }
  return lines;
}

/**
 * What the Excel tables (ListObjects) of a sheet say, from `xl/tables/tableN.xml`: the rows that are
 * a table's totals row, the last `totalsRowCount` rows of its range (Excel writes
 * `SUBTOTAL(109,[Amount])` there; the table part says so whatever the formula, TOOLS-1), and the
 * filter of the first table that filters rows (`<autoFilter>` with `<filterColumn>`): filtering a
 * table made with Ctrl+T is the most common way rows get hidden, and it is stored there, not in the
 * sheet (TXT-5). New in 0.99.15. Read softly: past the most XML read from one file, nothing is.
 */
async function sheetTables(read: OfficeParts, sheetPart: string, names: ReadonlySet<string>): Promise<{ totals: Map<number, [from: number, to: number]>; autoFilter?: { range: string; filtering: number[] } }> {
  /** The totals rows, each with the first and last column of its table. */
  const rows = new Map<number, [number, number]>();
  let autoFilter: { range: string; filtering: number[] } | undefined;
  const slash = sheetPart.lastIndexOf("/");
  const folder = sheetPart.slice(0, slash);
  const relationshipsPart = `${folder}/_rels/${sheetPart.slice(slash + 1)}.rels`;
  if (!names.has(relationshipsPart) || read.spent()) return { totals: rows };
  const relationships = readRelationships(await read.small(relationshipsPart, undefined, true), folder);
  let tables = 0;
  for (const relationship of relationships.values()) {
    if (relationship.external || !relationship.type.endsWith("/table") || !names.has(relationship.target)) continue;
    if (++tables > MAX_SHEET_TABLES) break;
    let filter: { range: CellRange; filtering: number[] } | undefined;
    readXml(await read.small(relationship.target, undefined, true) ?? "", {
      open(name, attributes) {
        const tag = name.slice(name.indexOf(":") + 1);
        if (tag === "table") {
          const count = Number(attributes.totalsRowCount ?? 0);
          const range = rangeAt(attributes.ref);
          if (!range || range.bottom === range.top || !Number.isSafeInteger(count) || count < 1) return;
          for (let row = Math.max(1, range.bottom - Math.min(count, 16) + 1); row <= range.bottom; row++) rows.set(row, [range.left, range.right]);
        } else if (tag === "autoFilter" && !filter) {
          const range = rangeAt(attributes.ref);
          if (range) filter = { range, filtering: [] };
        } else if (tag === "filterColumn" && filter) {
          const column = filter.range.left + (Number(attributes.colId) || 0);
          if (column <= filter.range.right && filter.filtering.length < 1_024 && !filter.filtering.includes(column)) filter.filtering.push(column);
        }
      },
    });
    if (!autoFilter && filter && filter.filtering.length > 0) {
      const { range } = filter;
      autoFilter = { range: `${columnName(range.left)}${range.top}:${columnName(range.right)}${range.bottom}`, filtering: filter.filtering };
    }
  }
  return { totals: rows, ...(autoFilter ? { autoFilter } : {}) };
}

export const xlsx: Extractor = async (bytes, input) => {
  input?.signal?.throwIfAborted();
  const archive = await openOffice(bytes, "XLSX");
  input?.signal?.throwIfAborted();
  const read = officeReader(archive, "XLSX", bytes.byteLength, input);
  const workbook = await readWorkbook(read, Object.keys(archive.files));
  const partNames = new Set(Object.keys(archive.files));
  if (workbook.sheets.length === 0) throw new Error("This XLSX does not contain any sheets with cells.");
  // A part that says it unpacks to more than is read from one file is refused before any of it is
  // unpacked (TXT-6): its size is named, and nothing is read for seconds first. The directory gives
  // UTF-8 bytes and the limit counts characters: a part of Hebrew text declared a little over the
  // limit is refused too, as the spec of TXT-6 asks (a 200 MB part over the 128 MB is refused).
  for (const part of [workbook.sharedStrings, ...workbook.sheets.map((sheet) => sheet.part)]) {
    const declared = part ? read.declaredSize(part) : undefined;
    if (declared !== undefined && declared > read.unpackLimit) {
      throw new Error(`This XLSX has a part that unpacks to ${megabytes(declared)} of XML, more than the ${megabytes(read.unpackLimit)} read from ${read.unpackLimit < MAX_OFFICE_XML ? "a file of its size" : "one file"}. Save the sheet you need as CSV, or split the workbook, and attach that.`);
    }
  }
  const strings = workbook.sharedStrings ? await readSharedStrings(read, workbook.sharedStrings) : [];
  /** Whether each shared string is a number, worked out the first time a cell names it: 1 yes, 2 no (since 0.99.15). */
  const numberStrings = new Uint8Array(strings.length);
  const numberString = (index: number): boolean => {
    if (index >= strings.length) return false;
    if (numberStrings[index] === 0) numberStrings[index] = parseNumber(strings[index]!) !== undefined ? 1 : 2;
    return numberStrings[index] === 1;
  };
  /** Whether a format worth naming on a `Columns:` line is in the workbook at all: else no cell is tallied (TXT-2). */
  const namesFormats = workbook.styles.some((style) => style.format?.shown);
  const tooMuch = () => new Error(read.limits.byTextLimit
    ? "This XLSX holds more text than is kept from one file. Split it, and attach the part you need."
    : "This XLSX holds more text than is read from one file. Split it, and attach the part you need.");
  // The text kept is counted in characters (the most held in memory) and in UTF-8 bytes with the
  // line breaks ingest adds to long lines (the most kept, `maxTextBytes`), with a little room left
  // for what ingest's cleaning may add. Past either, the rest is not read (TXT-6).
  const maxBytes = read.limits.maxBytes ?? Number.POSITIVE_INFINITY;
  const byteLimit = Number.isFinite(maxBytes) ? maxBytes - Math.min(4_096, Math.ceil(maxBytes / 1_000)) : Number.POSITIVE_INFINITY;
  const charLimit = read.limits.maxCharacters;
  /** Room kept free while rows are read, for the lines written after them. */
  const reserve = Math.min(1_024, Math.floor(Math.min(byteLimit, charLimit) / 8));
  let usedBytes = 0;
  let usedCharacters = 0;
  const fits = (characters: number, bytes: number) => usedCharacters + characters <= charLimit - reserve && usedBytes + bytes <= byteLimit - reserve;
  const use = (characters: number, bytes: number) => {
    usedCharacters += characters;
    usedBytes += bytes;
  };
  /** Why rows were not read: the text limit, or the most XML unpacked from one file. */
  let why: string | undefined;
  let countingSince: number | undefined;
  const sheets: SheetRead[] = [];
  for (const [index, sheet] of workbook.sheets.entries()) {
    // The heading is text kept, as a row is: a workbook can have thousands of empty sheets.
    const heading = `## Sheet ${index + 1}: ${sheet.name.replace(/\s+/g, " ")}${sheet.hidden ? " (hidden sheet)" : ""}`;
    const headingBytes = bytesOf(heading) + 1 + (index > 0 ? 2 : 0);
    if (why === undefined) {
      if (fits(heading.length + 3, headingBytes)) use(heading.length + 3, headingBytes);
      else why = "past the most text kept from one file";
    }
    const later = why !== undefined;
    if (later) countingSince ??= Date.now();
    const entry: SheetRead = { heading, rows: [], keep: 0, facts: { dimensionStart: undefined, hiddenColumns: [], autoFilter: undefined, merges: [], notRead: { rows: 0, first: undefined, last: undefined } }, counted: false, notes: undefined, notesLeftOut: 0, filled: [], fillsLeftOut: 0, notesLost: false, formats: namesFormats && !later ? new Map() : undefined };
    sheets.push(entry);
    // The sheets after a cut are counted while the unpacking and the time allow; past that, not.
    if (later && (read.spent() || Date.now() - countingSince! > COUNT_LATER_MS)) continue;
    // The totals rows of the sheet's Excel tables (TOOLS-1): only for a sheet whose rows may be kept.
    const tables = later ? { totals: new Map<number, [number, number]>() } : await sheetTables(read, sheet.part, partNames);
    const tableTotals = tables.totals;
    const reader = sheetReader(workbook, strings, {
      keep(row) {
        if (why !== undefined) return false;
        const line = rowLine(row, Math.min(entry.facts.dimensionStart ?? 1, row.start));
        const breaks = 1 + splitBreaks(line.length);
        if (fits(line.length + breaks, bytesOf(line) + breaks)) {
          use(line.length + breaks, bytesOf(line) + breaks);
          return true;
        }
        why = "past the most text kept from one file";
        return false;
      },
      holding(characters) {
        if (why === undefined && fits(characters, characters)) return true;
        why ??= "past the most text kept from one file";
        return false;
      },
      ...(later ? { counted() { if (Date.now() - countingSince! > COUNT_LATER_MS) throw new CountTimeUp(); } } : {}),
    }, later, { ...(entry.formats ? { formats: entry.formats } : {}), numberString }, tableTotals);
    entry.facts = reader.facts;
    entry.rows = reader.rows;
    try {
      await read.stream(sheet.part, (piece) => reader.xml.write(piece), { soft: true });
      entry.counted = true;
    } catch (error) {
      if (error instanceof UnpackLimitReached) why ??= "past the most XML read from one file";
      else if (!(error instanceof CountTimeUp)) throw error;
    }
    entry.facts = reader.facts;
    // A sheet with no filter of its own shows the filter of its Excel table.
    if (!entry.facts.autoFilter && tables.autoFilter) entry.facts.autoFilter = tables.autoFilter;
    entry.keep = entry.rows.length;
    // The notes of a sheet read whole, while there is room for them.
    if (!isPartial(entry) && entry.rows.length > 0 && !read.spent()) {
      const notes = await readNotes(read, sheet.part);
      entry.notes = [];
      for (const [at, note] of notes.entries()) {
        const breaks = 1 + splitBreaks(note.length);
        const size = (at === 0 ? NOTES_HEADING.length + 1 : 0) + note.length + breaks;
        const noteBytes = (at === 0 ? NOTES_HEADING.length + 1 : 0) + bytesOf(note) + breaks;
        if (!fits(size, noteBytes)) {
          entry.notesLeftOut = notes.length - at;
          break;
        }
        use(size, noteBytes);
        entry.notes.push(note);
      }
      // The notes reached the most XML read from one file: those of their parts not read are said
      // to be missing, and the sheets after this one are not read, as after rows cut the same way.
      if (read.spent()) {
        entry.notesLost = true;
        why ??= "past the most XML read from one file";
      }
    }
    input?.onProgress?.({ done: index + 1, total: workbook.sheets.length, unit: "parts" });
  }
  // The merged labels are written again once every sheet's rows were read (TOOLS-3), each counted
  // against the same limits first: what has no room is left as the file wrote it, and said so.
  for (const entry of sheets) {
    if (entry.keep === 0 || entry.facts.merges.length === 0) continue;
    const fills = fillMerges(entry.rows, entry.facts.merges, (characters, bytes) => {
      if (!fits(characters, bytes)) return false;
      use(characters, bytes);
      return true;
    });
    entry.filled = fills.filled;
    entry.fillsLeftOut = fills.leftOut;
  }
  if (why !== undefined && !sheets.some((sheet) => sheet.keep > 0)) {
    // Nothing of the file could be kept: refused, as a file over the limits always was.
    if (why.includes("XML")) throw new Error(read.unpackRefusal);
    throw tooMuch();
  }
  // Written, then checked whole: the lines written after the rows and the empty cells before a
  // row's own first one were not counted as the rows were read. While the text is past a limit,
  // rows are left out from the end of the last sheet with rows kept; the sheets after it are then
  // not read. Each sheet's section is measured once, and again only when its rows change, so a
  // workbook of many sheets is not written whole again for each one.
  const sectionSize = (sheet: SheetRead) => {
    let characters = 0;
    let bytes = 0;
    for (const line of [sheet.heading, ...sheetLines(sheet, why ?? "past the most text kept from one file")]) {
      const breaks = 1 + splitBreaks(line.length);
      characters += line.length + breaks;
      bytes += bytesOf(line) + breaks;
    }
    return { characters, bytes };
  };
  const sizes = sheets.map(sectionSize);
  for (;;) {
    // Sections are joined by an empty line, of one break each.
    let excessCharacters = sheets.length - 1 - charLimit;
    let excessBytes = sheets.length - 1 - byteLimit;
    for (const size of sizes) {
      excessCharacters += size.characters;
      excessBytes += size.bytes;
    }
    if (excessCharacters <= 0 && excessBytes <= 0) break;
    why ??= "past the most text kept from one file";
    const last = sheets.findLastIndex((sheet) => sheet.keep > 0);
    if (last === -1) throw tooMuch();
    const sheet = sheets[last]!;
    // Every sheet after it is not read, whatever was read of it.
    for (let after = last + 1; after < sheets.length; after++) {
      if (sheets[after]!.keep === 0 && sheets[after]!.notes === undefined) continue;
      sheets[after]!.keep = 0;
      sheets[after]!.notes = undefined;
      sizes[after] = sectionSize(sheets[after]!);
    }
    // Rows left out from the end until what they took is gone, the line that says so counted.
    let room = Math.max(excessCharacters, excessBytes) + 200;
    let first = sheet.facts.dimensionStart ?? 1;
    for (let at = 0; at < sheet.keep; at++) first = Math.min(first, sheet.rows[at]!.start);
    while (sheet.keep > 0 && room > 0) {
      const line = rowLine(sheet.rows[sheet.keep - 1]!, first);
      room -= bytesOf(line) + 1 + splitBreaks(line.length);
      sheet.keep--;
    }
    sizes[last] = sectionSize(sheet);
  }
  if (why !== undefined && !sheets.some((sheet) => sheet.keep > 0)) {
    if (why.includes("XML")) throw new Error(read.unpackRefusal);
    throw tooMuch();
  }
  // The text, with the line of each cell filled, and what was not read. The cells are listed as
  // runs down their column (`CellListBuilder`), so a whole column costs one entry.
  const filledCells = new CellListBuilder();
  // The rows the workbook marks as totals, by their line in the text (TOOLS-1).
  const totalHints: TotalHint[] = [];
  // The cells of numbers stored as text, and the cached zeros of formulas (since 0.99.15).
  // Past the cap, the cells of numbers stored as text are kept by column and sheet too (`unlistedSpans`).
  const textNumbers = new CellListBuilder({ spans: true });
  const formulaZeros = new CellListBuilder();
  const sections: string[] = [];
  let line = 1;
  for (const sheet of sheets) {
    const facts: SheetLineFacts = { filled: [], totals: [], textNumbers: [], formulaZeros: [] };
    const lines = sheetLines(sheet, why ?? "past the most text kept from one file", facts);
    textNumbers.section();
    for (const [list, found] of [[filledCells, facts.filled], [textNumbers, facts.textNumbers], [formulaZeros, facts.formulaZeros]] as const) {
      // In the order of the text, line by line, as runs are built.
      found.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
      for (const [at, column] of found) list.add(line + at, column);
    }
    for (const hint of facts.totals) if (totalHints.length < MAX_TOTAL_HINTS) totalHints.push({ ...hint, line: line + hint.line });
    sections.push(`${sheet.heading}\n${lines.join("\n")}`);
    line += lines.length + 2;
  }
  const filledList = filledCells.list();
  const textNumberList = textNumbers.list();
  const formulaZeroList = formulaZeros.list();
  const partial = sheets.flatMap((sheet, index) => {
    const missing = rowsNotRead(sheet);
    if (missing === 0) return [];
    const first = firstNotRead(sheet);
    return [{ sheet: index + 1, rowsRead: sheet.keep, rowsNotRead: missing, ...(first !== undefined ? { firstRowNotRead: first } : {}) }];
  });
  return {
    text: sections.join("\n\n"),
    pages: workbook.sheets.length,
    ...(filledList ? { filledCells: filledList } : {}),
    ...(partial.length > 0 ? { partial: { sheets: partial.slice(0, MAX_PARTIAL_PARTS) } } : {}),
    ...(totalHints.length > 0 ? { totalHints } : {}),
    ...(textNumberList ? { textNumberCells: textNumberList } : {}),
    ...(formulaZeroList ? { formulaZeros: formulaZeroList } : {}),
    // The order of the workbook's custom date formats, as counts (TOOLS-2, since 0.99.15).
    ...(workbook.dateFormats ? { dateFormats: workbook.dateFormats } : {}),
  };
};

/** `decodeEscapes`, for tests. */
export const decodeEscapesForTest = decodeEscapes;
