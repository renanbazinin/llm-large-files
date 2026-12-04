// The rows of a table, as `aggregate_table` reads them from the stored text: which table is which
// (a CSV file, the sheets of a workbook, the `| cell |` tables of other documents), which one was
// asked for, and the cells of each of its rows with their line. Split out of src/aggregate.ts in
// 0.99.15 with no change of behavior. Since 0.99.17 the lines are read by one class, `TableLines`,
// for `aggregate_table` and for the card's profile and `get_document_overview` too
// (src/table-profile.ts), which read them with code of their own before. The hooks the 0.99.15
// areas fill:
// - `LineJoiner`: the pieces of a line split at 2,000 characters (`DocumentMeta.lineSplits`) joined
//   back into one line before it is read (TOOLS-13);
// - `TableJoins` (src/table-joins.ts): the lines between two parts of a PDF table joined across
//   pages, skipped so that the table goes on (TOOLS-7);
// - `chooseTable`: the sheet or table a request names (TOOLS-4);
// - `TableRow.hidden`: a workbook row the extractor marks "Row N (hidden):" (TXT-5);
// - `TableSplitter` (src/table-splits.ts): a new `| cell |` table of a PDF where a label-only row or
//   a gap is followed by a repeated header (decisions 39 and 46).
import { DocumentTextError } from "./errors.js";
import type { DocumentMeta } from "./types.js";
import { scanSource, type DocumentSource } from "./search.js";
import { MAX_LINE_CHARACTERS, sliceWhole } from "./text.js";
import { NumberSum, parseNumber, tidy, valueKey } from "./table-numbers.js";
import type { TableJoins } from "./table-joins.js";
import { splitResultFields, tableSplitterFor, type SplitReport, type SplitRow, type TableSplit, type TableSplitter } from "./table-splits.js";
import { HIDDEN_SHEET_MARK, isSheetLine, ROW_PREFIX, SHEET_HEADING, SHEET_TITLE } from "./workbook-lines.js";

// `isSheetLine` was written in this file before 0.99.17, and is still read from it.
export { isSheetLine };

/** Columns a row may have, at most: past it, the rest are left out. */
export const MAX_COLUMNS = 1_024;
/** A CSV record may span this many lines, at most (a quoted field with line breaks). */
export const MAX_RECORD_LINES = 1_000;

/** How the tables of a document are written: a CSV file, the sheets of a workbook, or `| cell |` rows. */
export type TableKind = "csv" | "sheets" | "pipes";

/** The kind of tables a document of this format holds. */
export const tableKindOf = (format: DocumentMeta["format"]): TableKind => (format === "csv" ? "csv" : format === "xlsx" ? "sheets" : "pipes");

/**
 * One row of the table read: its cells, and the stored line it starts on (the line cited for it).
 * `sheetRow` is a workbook row's number in Excel ("Row 7:"), and `hidden` is true when the
 * extractor marked the row hidden ("Row 7 (hidden):", from 0.99.15's XLSX text). New in 0.99.15.
 */
export type TableRow = { cells: string[]; line: number; sheetRow?: number; hidden?: boolean };

/** Splits a `| a | b |` row into its cells, honouring `\|` inside a cell. */
export function pipeCells(line: string): string[] {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  // No backslash, so no `\|` to read: the cells are the pieces between the bars. Most rows are so,
  // and the card of a sheet of 300,000 rows reads every one of them at upload.
  if (!body.includes("\\")) {
    const pieces = body.split("|", MAX_COLUMNS);
    for (let index = 0; index < pieces.length; index++) pieces[index] = pieces[index]!.trim();
    return pieces;
  }
  const cells: string[] = [];
  let current = "";
  for (let at = 0; at < body.length; at++) {
    const character = body[at]!;
    if (character === "\\" && body[at + 1] === "|") {
      current += "|";
      at++;
    } else if (character === "|") {
      cells.push(current.trim());
      current = "";
      if (cells.length >= MAX_COLUMNS) return cells;
    } else {
      current += character;
    }
  }
  cells.push(current.trim());
  return cells;
}

/** A Markdown separator row: `| --- | :---: |`. */
export const SEPARATOR_ROW = /^\|(?:\s*:?-{3,}:?\s*\|)+\s*$/;

/**
 * A workbook row line, as src/xlsx.ts writes it: `Row 7: | a | b |`, or from 0.99.15
 * `Row 7 (hidden): | a | b |` for a hidden row, which is row 7 all the same. Undefined for any
 * other line, a row cut by a split at 2,000 characters among them (its line does not end in "|").
 */
export function sheetRowOf(text: string): { row: number; hidden: boolean; cells: string } | undefined {
  const row = /^Row (\d+)( \(hidden\))?: (\|.*\|)\s*$/.exec(text);
  return row ? { row: Number(row[1]), hidden: row[2] !== undefined, cells: row[3]! } : undefined;
}

/** The separator of a CSV file, from its first lines: the one found the same number of times (above 0) on most of them. */
export function csvSeparator(lines: string[]): string {
  let best = ",";
  let bestScore = -1;
  for (const separator of [",", ";", "\t", "|"]) {
    const counts = lines.map((line) => splitCsvLine(line, separator).fields.length - 1).filter((count) => count > 0);
    if (counts.length === 0) continue;
    const common = mode(counts);
    const score = counts.filter((count) => count === common).length * 1_000 + common;
    if (score > bestScore) {
      best = separator;
      bestScore = score;
    }
  }
  return best;
}

function mode(values: number[]): number {
  const counts = new Map<number, number>();
  let best = values[0]!;
  for (const value of values) {
    const count = (counts.get(value) ?? 0) + 1;
    counts.set(value, count);
    if (count > (counts.get(best) ?? 0)) best = value;
  }
  return best;
}

/**
 * The fields of a CSV line. `open`: the line ends inside a quoted field, which goes on on the next
 * line; `carry` is the field so far, to be joined with it.
 */
export function splitCsvLine(line: string, separator: string, carry?: { fields: string[]; field: string }): { fields: string[]; open: boolean; field: string } {
  const fields = carry ? [...carry.fields] : [];
  let field = carry ? `${carry.field}\n` : "";
  let quoted = carry !== undefined;
  for (let at = 0; at < line.length; at++) {
    const character = line[at]!;
    if (quoted) {
      if (character === "\"") {
        if (line[at + 1] === "\"") {
          field += "\"";
          at++;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
    } else if (character === "\"" && field.trim() === "") {
      quoted = true;
      field = "";
    } else if (character === separator) {
      fields.push(field.trim());
      field = "";
      if (fields.length >= MAX_COLUMNS) return { fields, open: false, field: "" };
    } else {
      field += character;
    }
  }
  if (quoted) return { fields, open: true, field };
  fields.push(field.trim());
  return { fields, open: false, field: "" };
}

/**
 * Whether the table numbered `number`, titled `title` (a sheet's name, or "table 3"), is the one a
 * request names: the first when it names none; by its number when it gives digits; else by its
 * name, ignoring case and a "Sheet 2:" before it, or a name of 3 characters or more that its name
 * holds. Since 0.99.15 a workbook's sheet is chosen by `chooseSheet` first; this is what the
 * `| cell |` tables of other documents are chosen by.
 */
export function chooseTable(wanted: string | number | undefined, number: number, title: string): boolean {
  if (wanted === undefined || wanted === "") return number === 1;
  const given = String(wanted).trim();
  if (/^\d+$/.test(given)) return Number(given) === number;
  const name = valueKey(given.replace(/^sheet\s*\d*\s*:?\s*/i, ""));
  return valueKey(title) === name || valueKey(title).includes(name) && name.length >= 3;
}

/** The sheets an error lists by "N: name", at most. */
const LISTED_SHEETS = 60;

/** What events, steps and SSE say of an error that names a workbook's sheets: a count, no name. New in 0.99.15. */
export function noSuchSheet(sheets: number, ambiguous = false): string {
  const count = `${sheets.toLocaleString("en-US")} ${sheets === 1 ? "sheet" : "sheets"}`;
  return ambiguous ? `Ambiguous sheet: the name given matches more than one of the ${count} of this workbook.` : `No such sheet in this workbook, which has ${count}.`;
}

/**
 * The number of the sheet a request names (TOOLS-4, decision 22), from the names of the sheets in
 * order: a sheet whose name is the one given, ignoring case, with " (hidden sheet)" after it or not;
 * "Sheet N" (with its name after a colon, or not); a number only when no sheet has that name ("2" is the sheet named "2" when there is one,
 * else the second); a part of a name only when exactly one sheet's name holds it. Otherwise an error
 * that lists the sheets as "N: name" for the model, and says only how many there are to events,
 * steps and SSE (`DocumentTextError`, principle 9). New in 0.99.15.
 */
export function chooseSheet(wanted: string | number, names: string[]): number {
  const given = String(wanted).trim();
  const key = valueKey(given);
  const keys = names.map(valueKey);
  const exact = keys.indexOf(key);
  if (exact !== -1) return exact + 1;
  // A name as aggregate_table's result gives it, with the mark of a hidden sheet after it (since
  // 0.99.15's decision 45): found without the mark, when no sheet is named with it.
  const unmarked = given.replace(/\s*\(hidden sheet\)$/i, "");
  if (unmarked !== given && unmarked !== "") return chooseSheet(unmarked, names);
  const sheet = /^sheet\s*(\d+)\s*(?::\s*(.*))?$/i.exec(given);
  if (sheet) {
    const number = Number(sheet[1]);
    const name = sheet[2] === undefined ? undefined : valueKey(sheet[2]);
    if (number >= 1 && number <= names.length && (!name || keys[number - 1] === name)) return number;
    if (name) {
      const named = keys.indexOf(name);
      if (named !== -1) return named + 1;
    }
  }
  if (/^\d+$/.test(given) && Number(given) >= 1 && Number(given) <= names.length) return Number(given);
  const listed = (numbers: number[]) => numbers.slice(0, LISTED_SHEETS).map((number) => `${number}: ${names[number - 1]}`).join(", ") + (numbers.length > LISTED_SHEETS ? `, … ${numbers.length - LISTED_SHEETS} more` : "");
  const quoted = JSON.stringify(sliceWhole(given, 80));
  if (key.length >= 3) {
    const holding = keys.flatMap((name, index) => (name.includes(key) ? [index + 1] : []));
    if (holding.length === 1) return holding[0]!;
    if (holding.length > 1) throw new DocumentTextError(`${quoted} is part of the names of ${holding.length} sheets: ${listed(holding)}. Name one of them in full, or give its number.`, noSuchSheet(names.length, true));
  }
  throw new DocumentTextError(`No sheet ${quoted} in this workbook. Its sheets are: ${listed(names.map((_, index) => index + 1))}. Name one of them, or give its number.`, noSuchSheet(names.length));
}

/** The names of a workbook's sheets from its outline, when it lists every sheet in order (it does unless the workbook has more than 400). */
function sheetNamesOfOutline(meta: DocumentMeta): string[] | undefined {
  if (!Array.isArray(meta.outline) || typeof meta.pages !== "number" || meta.outline.length !== meta.pages) return undefined;
  const names: string[] = [];
  for (const [index, entry] of meta.outline.entries()) {
    const sheet = SHEET_TITLE.exec(entry.title);
    if (!sheet || Number(sheet[1]) !== index + 1) return undefined;
    names.push(sheet[2]!);
  }
  return names;
}

/** The names of a workbook's sheets, in order: from its outline, or from its text. */
async function sheetNames(source: DocumentSource, signal: AbortSignal | undefined): Promise<string[]> {
  const known = sheetNamesOfOutline(source.meta);
  if (known) return known;
  const names: string[] = [];
  await scanSource(source, (chunk) => {
    const count = chunk.lines.lineCount;
    for (let local = 1; local <= count; local++) {
      const text = chunk.lines.line(local);
      if (!text.startsWith("## Sheet ")) continue;
      const sheet = SHEET_HEADING.exec(text);
      if (sheet && Number(sheet[1]) === names.length + 1) names.push(sheet[2]!);
    }
  }, signal);
  return names;
}

/**
 * Whether a row holds a value that is a number: a row of data. A year (1900-2100) in the first row
 * of a header is a name, not data.
 */
export const hasNumber = (row: string[], first: boolean): boolean => row.some((cell) => {
  const number = parseNumber(cell);
  return number !== undefined && !(first && Number.isInteger(number) && number >= 1900 && number <= 2100 && /^\d{4}$/.test(cell.trim()));
});

/** How many cells of a row hold something. */
export const filledCells = (row: string[]): number => row.filter((cell) => cell.trim() !== "").length;

/**
 * The names of the columns of a header of one or more rows: joined column by column with " / ",
 * a cell of an upper row left empty by a merged cell taking the one to its left ("Q1" over
 * "January | February").
 */
export function joinHeaderRows(rows: string[][]): string[] {
  const width = Math.max(...rows.map((row) => row.length));
  const upper = rows.slice(0, -1).map((row) => {
    let left = "";
    return Array.from({ length: width }, (_, index) => {
      const cell = (row[index] ?? "").trim();
      if (cell) left = cell;
      return cell || left;
    });
  });
  return Array.from({ length: width }, (_, index) => {
    const parts = [...upper.map((row) => row[index]!), (rows.at(-1)![index] ?? "").trim()].filter(Boolean);
    return [...new Set(parts)].join(" / ");
  });
}

/** Splits a stored line has, at most, to be joined back (`MAX_RECORD_LINES`): a row of 2 MB. */
const MAX_PIECES = MAX_RECORD_LINES;
/** A piece of a line split at 2,000 characters, before its last, has at least four fifths of them (`wrapLongLines`). */
const LEAST_PIECE = Math.floor(MAX_LINE_CHARACTERS * 0.8);

/** The "|" of a `| cell |` row that separate cells (not `\|` inside one). */
function pipeCount(text: string): number {
  let count = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] === "\\" && text[at + 1] === "|") at++;
    else if (text[at] === "|") count++;
  }
  return count;
}

/** Whether a stored line may be a piece of a line split at 2,000 characters, before its last: as long as one, and cut where `wrapLongLines` cuts. */
const mayBePiece = (text: string): boolean => text.length === MAX_LINE_CHARACTERS || (text.length > LEAST_PIECE && text.length < MAX_LINE_CHARACTERS && /[ ,;}]$/.test(text));

/**
 * The lines of a document as the table reader reads them (TOOLS-13, since 0.99.15): a line that
 * ingest split at 2,000 characters is given to the reader once, joined, at the line it starts on.
 * The pieces are those `DocumentMeta.lineSplits` names (the stored lines that continue a split
 * line), joined as they were cut, with nothing between. When the pieces were too many to record
 * (more than 4,096), a workbook's text tells them by its own lines (`isSheetLine`); a `| cell |`
 * row by its cells, a piece being as long as one and cut where `wrapLongLines` cuts (often right
 * after a " | "), and the joined row as wide as the rows before it; a CSV record by its fields: a
 * piece and the lines after it are joined only when together they make one record as wide as the
 * records before it. A line that may be a piece but cannot be joined so is left out and counted
 * (`rowsNotJoined`), so that no row is read in pieces; a whole record is never swallowed.
 */
export class LineJoiner {
  private readonly kind: TableKind;
  private readonly continued: ReadonlySet<number> | undefined;
  private readonly unlisted: boolean;
  private held: { text: string; line: number; pieces: number } | undefined;
  /** Rows given joined from pieces, and rows left out because their pieces could not be told. */
  private joined = 0;
  private notJoined = 0;
  /** CSV with unlisted pieces: whether the line before may have been a piece, and with no width known. */
  private inPieces = false;
  /** Pipes and CSV with unlisted pieces: the cells (fields) of the last whole row read, and a CSV file's separator. */
  private width: number | undefined;
  private separator: string | undefined;

  constructor(readonly meta: DocumentMeta) {
    this.kind = tableKindOf(meta.format);
    const listed = Array.isArray(meta.lineSplits) ? meta.lineSplits.filter((line) => Number.isSafeInteger(line)) : [];
    this.continued = listed.length > 0 ? new Set(listed) : undefined;
    this.unlisted = !this.continued && (meta.wrappedLines ?? 0) > 0;
  }

  /** Takes the stored line `line`, and gives `read` the lines it completes. */
  push(text: string, line: number, read: (text: string, line: number) => void): void {
    if (this.continued) {
      if (this.held && this.continued.has(line)) {
        this.held.text += text;
        this.held.pieces++;
        if (!this.continued.has(line + 1) || this.held.pieces >= MAX_PIECES) this.give(read);
        return;
      }
      this.give(read);
      if (this.continued.has(line + 1)) this.held = { text, line, pieces: 1 };
      else read(text, line);
      return;
    }
    if (!this.unlisted) {
      read(text, line);
      return;
    }
    if (this.kind === "sheets") {
      if (this.held && !isSheetLine(text) && this.held.pieces < MAX_PIECES) {
        this.held.text += text;
        this.held.pieces++;
        return;
      }
      this.give(read);
      if (ROW_PREFIX.test(text)) this.held = { text, line, pieces: 1 };
      else read(text, line);
    } else if (this.kind === "pipes") {
      this.pushPipe(text, line, read);
    } else {
      this.pushCsv(text, line, read);
    }
  }

  /** A `| cell |` line, when the pieces were not listed. */
  private pushPipe(text: string, line: number, read: (text: string, line: number) => void): void {
    // A piece before the last: as long as one, cut where `wrapLongLines` cuts, and not a whole row
    // (it ends after a space, often right after a " | ", or without a "|").
    const notLast = (piece: string) => mayBePiece(piece) && (piece.endsWith(" ") || !piece.trimEnd().endsWith("|"));
    if (this.held) {
      this.held.text += text;
      this.held.pieces++;
      const wide = this.width !== undefined && pipeCount(this.held.text) > this.width;
      if (wide || !notLast(text) || this.held.pieces >= MAX_PIECES) {
        const joined = this.held.text.trim();
        this.give(read);
        if (joined.endsWith("|")) this.width = pipeCount(joined);
      }
      return;
    }
    const trimmed = text.trim();
    const isRow = trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 1;
    // As wide as the rows before it: a whole row, however it ends.
    const whole = isRow && this.width !== undefined && pipeCount(trimmed) >= this.width;
    if (trimmed.startsWith("|") && !whole && notLast(text)) {
      this.held = { text, line, pieces: 1 };
      return;
    }
    this.width = isRow ? pipeCount(trimmed) : undefined;
    read(text, line);
  }

  /** A CSV line, when the pieces were not listed. */
  private pushCsv(text: string, line: number, read: (text: string, line: number) => void): void {
    const piece = mayBePiece(text);
    const fields = (value: string) => {
      this.separator ??= value.trim() && splitCsvLine(value, csvSeparator([value])).fields.length > 1 ? csvSeparator([value]) : undefined;
      return this.separator === undefined ? 1 : splitCsvLine(value, this.separator).fields.length;
    };
    const width = this.width;
    if (width === undefined) {
      // No record read yet to measure by: a line that may be a piece is left out, with those after it while they may be too.
      if (this.inPieces || piece) {
        if (!this.inPieces) this.notJoined++;
        this.inPieces = piece;
        return;
      }
      const count = fields(text);
      if (count > 1) this.width = count;
      read(text, line);
      return;
    }
    if (this.held) {
      const own = fields(text);
      const joined = this.held.text + text;
      const together = fields(joined);
      if (own === width && together !== width) {
        // A whole record of its own: the line held was no piece of it.
        this.giveOrDrop(read, width, fields);
        read(text, line);
      } else if (together <= width && piece && this.held.pieces < MAX_PIECES) {
        // A piece in the middle: more may come.
        this.held.text = joined;
        this.held.pieces++;
      } else if (together === width) {
        // The last piece: one record as wide as those before it.
        this.held.text = joined;
        this.held.pieces++;
        this.give(read);
      } else {
        // The line held and this one make no record together: this one is read on its own.
        this.giveOrDrop(read, width, fields);
        this.pushCsv(text, line, read);
      }
      return;
    }
    if (piece && fields(text) <= width) {
      this.held = { text, line, pieces: 1 };
      return;
    }
    read(text, line);
  }

  /** The line held that no line after it completes: read when it is a whole record, else left out and counted. */
  private giveOrDrop(read: (text: string, line: number) => void, width: number, fields: (value: string) => number): void {
    const held = this.held!;
    if (fields(held.text) === width) {
      this.held = undefined;
      read(held.text, held.line);
      return;
    }
    this.held = undefined;
    this.notJoined++;
  }

  /** Gives `read` the line held, joined, at the line it starts on. */
  private give(read: (text: string, line: number) => void): void {
    const held = this.held;
    if (!held) return;
    this.held = undefined;
    if (held.pieces > 1) this.joined++;
    read(held.text, held.line);
  }

  /** At the end of the text: gives `read` a line still held. */
  flush(read: (text: string, line: number) => void): void {
    if (this.held && this.kind === "csv" && this.unlisted && this.width !== undefined) {
      const separator = this.separator;
      const width = this.width;
      this.giveOrDrop(read, width, (value) => (separator === undefined ? 1 : splitCsvLine(value, separator).fields.length));
      return;
    }
    this.give(read);
  }

  /** What the result says of the rows read: rows joined from pieces, and CSV records left out. */
  report(): RowsReport | undefined {
    if (this.joined === 0 && this.notJoined === 0) return undefined;
    return { ...(this.joined > 0 ? { joinedRows: this.joined } : {}), ...(this.notJoined > 0 ? { rowsNotJoined: this.notJoined } : {}) };
  }
}

/**
 * What the result says of the rows of the table read, past the counts (new in 0.99.15): the sheet
 * read (for what `DocumentMeta.partial` says of it, TXT-6), rows joined from the pieces of a split
 * line and CSV records that could not be (TOOLS-13), the sheet's autoFilter, and the rows matched
 * that Excel hides with the metrics without them (TXT-5). `rowsResultFields` turns it into fields
 * of the tool's result.
 */
export type RowsReport = {
  sheet?: number;
  joinedRows?: number;
  rowsNotJoined?: number;
  /** The columns the sheet's autoFilter filters by ("B, D"), when it has criteria. */
  filtering?: string;
  hidden?: { rows: number; visible: number; values: Record<string, number | string | null> };
  /** The `| cell |` table read starts or ends where a new table starts in its run of rows (decision 39). */
  split?: SplitReport;
};

/**
 * The metrics of the rows matched that Excel does not hide (TXT-5, decision 38): the numbers a
 * person sees in Excel's status bar, or with SUBTOTAL, on a filtered sheet. Hidden rows stay in the
 * metrics themselves, as Excel's SUM counts them (decision 22). Of every group together.
 * `count_distinct` is not given. New in 0.99.15.
 */
export class VisibleRows {
  private hidden = 0;
  private visible = 0;
  private readonly sums: NumberSum[];
  private readonly extremes: Array<number | string | undefined>;

  constructor(private readonly metrics: ReadonlyArray<{ name: string; op: string }>) {
    this.sums = metrics.map(() => new NumberSum());
    this.extremes = metrics.map(() => undefined);
  }

  /** A row matched, and whether Excel hides it. */
  matched(hidden: boolean): void {
    if (hidden) this.hidden++;
    else this.visible++;
  }

  /** The number of metric `index` in a row matched that Excel shows. */
  number(index: number, value: number, raw: string): void {
    this.sums[index]!.add(value, raw);
    const op = this.metrics[index]!.op;
    const current = this.extremes[index];
    if (current === undefined || (typeof current === "number" && (op === "min" ? value < current : value > current))) this.extremes[index] = value;
  }

  /** A text (a date) of a `min` or `max` metric in a row matched that Excel shows. */
  text(index: number, text: string): void {
    const op = this.metrics[index]!.op;
    const current = this.extremes[index];
    if (current === undefined || (typeof current === "string" && (op === "min" ? text < current : text > current))) this.extremes[index] = text;
  }

  /** Undefined when no row matched is hidden. */
  report(): RowsReport["hidden"] {
    if (this.hidden === 0) return undefined;
    const values: Record<string, number | string | null> = {};
    this.metrics.forEach((metric, index) => {
      if (metric.op === "count") values[metric.name] = this.visible;
      else if (metric.op === "sum") values[metric.name] = this.sums[index]!.sum();
      else if (metric.op === "avg") values[metric.name] = this.sums[index]!.average();
      else if (metric.op === "min" || metric.op === "max") {
        const extreme = this.extremes[index];
        values[metric.name] = extreme === undefined ? null : typeof extreme === "number" ? tidy(extreme) : extreme;
      }
    });
    return { rows: this.hidden, visible: this.visible, values };
  }
}

/** The report of the rows read, with what `VisibleRows` says. */
export function withVisibleRows(report: RowsReport | undefined, visible: VisibleRows | undefined): RowsReport | undefined {
  const hidden = visible?.report();
  return hidden ? { ...report, hidden } : report;
}

const count = (value: number) => value.toLocaleString("en-US");

/**
 * The fields of the tool's result that say how the rows were read and what of the table was not:
 * `coverage` when rows of the sheet were not read (the file was past the text kept, TXT-6) or CSV
 * records could not be joined (TOOLS-13); `hidden_rows_matched`, `without_hidden_rows` and
 * `filter_active` when rows matched are hidden in Excel (TXT-5). None for a table read whole with no
 * hidden row. They hold counts, row numbers and column letters, never text of the file.
 */
export function rowsResultFields(report: RowsReport | undefined, meta: DocumentMeta): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const part = report?.sheet !== undefined && Array.isArray(meta.partial?.sheets) ? meta.partial.sheets.find((entry) => entry.sheet === report.sheet) : undefined;
  if (part) {
    const missing = part.rowsNotRead;
    const from = part.firstRowNotRead !== undefined ? ` from row ${count(part.firstRowNotRead)}` : "";
    fields.coverage = {
      complete: false,
      rows_not_read: missing,
      ...(part.firstRowNotRead !== undefined ? { first_row_not_read: part.firstRowNotRead } : {}),
      note: missing === null
        ? `This sheet was read in part: the file holds more than is kept from one file, so its rows${from} on were not read, nor counted. These numbers cover only the rows read: tell the user so. To read all of it, the user can split the file and attach the part needed.`
        : `This sheet was read in part: the file holds more than is kept from one file, so ${count(missing)} of its rows${from} were not read. These numbers cover only the rows read: tell the user so. To read all of it, the user can split the file and attach the part needed.`,
    };
  } else if (report?.rowsNotJoined) {
    fields.coverage = {
      complete: false,
      rows_not_read: report.rowsNotJoined,
      note: `${count(report.rowsNotJoined)} ${report.rowsNotJoined === 1 ? "row is" : "rows are"} longer than 2,000 characters, and could not be read whole, so ${report.rowsNotJoined === 1 ? "it was" : "they were"} left out of these numbers: tell the user so.`,
    };
  }
  const hidden = report?.hidden;
  if (hidden) {
    fields.hidden_rows_matched = hidden.rows;
    fields.without_hidden_rows = { rows: hidden.visible, values: hidden.values };
    if (report?.filtering) fields.filter_active = report.filtering;
    fields.hidden_note = `${count(hidden.rows)} of the rows matched ${hidden.rows === 1 ? "is" : "are"} hidden in Excel ("(hidden)" in their line)${report?.filtering ? `, by the sheet's filter on column ${report.filtering}` : ""}. They are counted in the metrics, as Excel's SUM counts them; without_hidden_rows gives the numbers without them, as Excel shows them on the sheet (its status bar, SUBTOTAL). Say which one you give.`;
  }
  Object.assign(fields, splitResultFields(report?.split));
  return fields;
}

/**
 * The error of a sheet chosen whose rows give no table: a sheet the file was cut before (TXT-6),
 * said in counts and numbers only; undefined for any other table, which keeps the error it had.
 */
export function unreadSheetError(read: TablesRead, meta: DocumentMeta): Error | undefined {
  const sheet = read.report?.sheet;
  const part = sheet !== undefined && Array.isArray(meta.partial?.sheets) ? meta.partial.sheets.find((entry) => entry.sheet === sheet) : undefined;
  if (!part || part.rowsRead > 0) return undefined;
  const rows = part.rowsNotRead === null ? "its rows were not counted" : `it has ${count(part.rowsNotRead)} ${part.rowsNotRead === 1 ? "row" : "rows"} with values`;
  return new Error(`Sheet ${sheet} was not read: the file holds more than is kept from one file, and the reading stopped before this sheet (${rows}). Tell the user it was not read; they can split the file and attach the part they need.`);
}

/** What the table reader tells the reader of rows. */
export type RowSink = {
  /** Whether a table may still be chosen: no table chosen so far gave the reader a row. */
  open(): boolean;
  /** A row of the table chosen. */
  row(row: TableRow): void;
  /** The table chosen ended: another table, or a line that is no row of it, came next. */
  end(): void;
};

/** Which table was read, and how many the document has; `report`, what the rows read tell (`LineJoiner.report`). */
export type TablesRead = { kind: TableKind; tables: number; title: string; report?: RowsReport };

/** A table as `TableLines` meets it: its number (a sheet's own, else its place among the tables), its name, and the line it starts at. */
export type TableStart = { number: number; title: string; line: number };

/** What `TableLines` tells whoever takes the rows. */
export type TableSink = {
  /** A table starts. True to be given its rows, until `end` or the next `start`. */
  start(table: TableStart): boolean;
  /** A row of the table taken. `to`: the last line of a CSV record written on several lines. */
  row(row: TableRow, to?: number): void;
  /** The table taken ended: another table, or a line that is no row of it, came next. Not told at the end of the text. */
  end(): void;
};

/** The joins of a PDF's tables to read across, and the reader of the rows of the tables not taken. */
export type TableHooks = { joins?: TableJoins | undefined; elsewhere?: ((text: string, table: number, line: number) => void) | undefined };

/**
 * The one reader of the tables of a document's stored text, a line at a time (`push`, then `end`):
 * a CSV file, the sheets of a workbook ("## Sheet N: name", then "Row N:" lines), or the runs of
 * `| cell |` lines of any other document, the separator rows of Markdown skipped. It says where
 * each table starts, and gives `sink` the rows of the tables it takes. `aggregate_table` takes the
 * one table asked for (`readTableRows`); the card's profile and `get_document_overview` take them
 * all (src/table-profile.ts). Until 0.99.17 those two read the lines with code of their own, and
 * a rule written in one and not the other gave a table two counts of rows.
 *
 * A CSV file's separator is found from its first 20 lines that are not blank, and a quoted field
 * may hold line breaks, up to `MAX_RECORD_LINES` lines a record. Lines split at 2,000 characters
 * are joined first (`LineJoiner`, when `meta` is given).
 */
export class TableLines {
  private tableNumber = 0;
  private chosenTitle = "";
  private chosen = false;
  /** Pipe tables: whether the lines read are rows of a table (a new table starts after other lines). */
  private inPipeTable = false;
  // CSV: the separator, the first lines read to find it, and a record that spans lines.
  private separator: string | undefined;
  private readonly firstLines: Array<{ line: number; text: string }> = [];
  private open: { fields: string[]; field: string; line: number; lines: number } | undefined;
  // A PDF's tables: a new table where a label-only row or a gap is followed by a repeated header
  // (decisions 39 and 46), and the splits next to a table taken, for the result.
  private readonly splitter: TableSplitter | undefined;
  private readonly split: SplitReport = {};
  // A workbook: the sheet taken, and the columns its autoFilter filters by.
  private chosenSheet: number | undefined;
  private filtering: string | undefined;
  private readonly joiner: LineJoiner | undefined;
  private readonly feed: (text: string, line: number) => void;

  constructor(readonly kind: TableKind, meta: DocumentMeta | undefined, private readonly sink: TableSink, private readonly hooks: TableHooks = {}) {
    this.splitter = kind === "pipes" ? tableSplitterFor(meta) : undefined;
    this.joiner = meta ? new LineJoiner(meta) : undefined;
    this.feed = kind === "csv" ? this.csvLine : kind === "sheets" ? this.sheetLine : this.pipeLine;
  }

  /** The stored line `line` of the text. */
  push(text: string, line: number): void {
    if (this.joiner) this.joiner.push(text, line, this.feed);
    else this.feed(text, line);
  }

  /** The text ended: the rows still held are given. Which table was taken last, and how many the document has. */
  end(): TablesRead {
    this.joiner?.flush(this.feed);
    this.splitter?.flush(this.pipeRow);
    if (this.kind === "csv" && this.separator === undefined && this.firstLines.length > 0) this.startCsv();
    if (this.kind === "csv" && this.open) {
      const started = this.open.line;
      const fields = [...this.open.fields, this.open.field];
      this.open = undefined;
      this.sink.row({ cells: fields, line: started });
    }
    const joined = this.joiner?.report();
    const splits = this.split.before || this.split.after ? { split: this.split } : {};
    const report: RowsReport | undefined = joined || this.chosenSheet !== undefined || splits.split
      ? { ...joined, ...(this.chosenSheet !== undefined ? { sheet: this.chosenSheet } : {}), ...(this.filtering ? { filtering: this.filtering } : {}), ...splits }
      : undefined;
    return { kind: this.kind, tables: this.tableNumber, title: this.chosenTitle, ...(report ? { report } : {}) };
  }

  private endTable(): void {
    if (this.chosen) this.sink.end();
  }

  private startPipeTable(line: number): void {
    this.tableNumber++;
    const title = `table ${this.tableNumber}`;
    this.chosen = this.sink.start({ number: this.tableNumber, title, line });
    if (this.chosen) this.chosenTitle = title;
  }

  /** A row of a `| cell |` table, and the new table that starts at it (decision 39). */
  private readonly pipeRow = (row: SplitRow, at?: TableSplit): void => {
    if (at) {
      if (this.chosen) this.split.after = { table: this.tableNumber + 1, ...at };
      this.endTable();
      this.startPipeTable(row.line);
      if (this.chosen) this.split.before = { table: this.tableNumber - 1, ...at };
    }
    if (!this.chosen) {
      this.hooks.elsewhere?.(row.text, this.tableNumber, row.line);
      return;
    }
    this.sink.row({ cells: row.cells, line: row.line });
  };

  /** A line of a document of `| cell |` tables. */
  private readonly pipeLine = (text: string, line: number): void => {
    const trimmed = text.trim();
    const isRow = trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 1;
    if (!isRow) {
      // A line between two parts of a table joined across pages: the table goes on (TOOLS-7).
      if (this.inPipeTable && this.hooks.joins?.bridges(line, this.chosen)) {
        this.splitter?.bridge(this.pipeRow);
        return;
      }
      this.splitter?.reset(this.pipeRow);
      this.endTable();
      this.inPipeTable = false;
      this.chosen = false;
      return;
    }
    if (!this.inPipeTable) {
      this.inPipeTable = true;
      this.startPipeTable(line);
    }
    if (SEPARATOR_ROW.test(trimmed)) {
      if (!this.chosen) this.hooks.elsewhere?.(trimmed, this.tableNumber, line);
      return;
    }
    const row = { cells: pipeCells(trimmed), line, text: trimmed };
    if (this.splitter) this.splitter.push(row, this.pipeRow);
    else this.pipeRow(row);
  };

  /** A line of a workbook's text. */
  private readonly sheetLine = (text: string, line: number): void => {
    const sheet = text.startsWith("## Sheet ") ? SHEET_HEADING.exec(text) : null;
    if (sheet) {
      this.endTable();
      this.tableNumber = Number(sheet[1]);
      // A hidden sheet keeps its mark in the table's name (decision 45): with no sheet named, the
      // first is read, hidden or not, and the result says it is hidden.
      const title = `Sheet ${this.tableNumber}: ${sheet[2]}${HIDDEN_SHEET_MARK.test(text) ? " (hidden sheet)" : ""}`;
      this.chosen = this.sink.start({ number: this.tableNumber, title, line });
      if (this.chosen) {
        this.chosenTitle = title;
        this.chosenSheet = this.tableNumber;
      }
      return;
    }
    if (this.tableNumber !== this.chosenSheet) {
      // The rows of the other sheets: what the rest of the file proves about dates (TOOLS-2).
      if (this.hooks.elsewhere && text.startsWith("Row ")) this.hooks.elsewhere(text, this.tableNumber, line);
      return;
    }
    // The sheet's autoFilter, written after its rows: the columns it filters by (TXT-5).
    if (text.startsWith("AutoFilter: ")) {
      const by = / filtering by columns? (.+)$/.exec(text);
      if (by) this.filtering = by[1];
      return;
    }
    if (!this.chosen) {
      if (this.hooks.elsewhere && text.startsWith("Row ")) this.hooks.elsewhere(text, this.tableNumber, line);
      return;
    }
    const row = text.startsWith("Row ") ? sheetRowOf(text) : undefined;
    if (row) this.sink.row({ cells: pipeCells(row.cells), line, sheetRow: row.row, ...(row.hidden ? { hidden: true } : {}) });
  };

  /** A line of a CSV file once its separator is known: a record, or a piece of one that spans lines. */
  private readCsv(text: string, line: number): void {
    const open = this.open;
    if (open) {
      const split = splitCsvLine(text, this.separator!, open);
      if (split.open && open.lines < MAX_RECORD_LINES) {
        this.open = { fields: split.fields, field: split.field, line: open.line, lines: open.lines + 1 };
        return;
      }
      this.open = undefined;
      this.sink.row({ cells: split.fields, line: open.line }, line);
      return;
    }
    if (!text.trim()) return;
    const split = splitCsvLine(text, this.separator!);
    if (split.open) {
      this.open = { fields: split.fields, field: split.field, line, lines: 1 };
      return;
    }
    this.sink.row({ cells: split.fields, line });
  }

  /** The separator of the CSV file, from the first lines held, which are then read. The file is its one table, and is taken. */
  private startCsv(): void {
    this.separator = csvSeparator(this.firstLines.map((entry) => entry.text));
    this.tableNumber = 1;
    this.chosenTitle = "the CSV file";
    this.chosen = true;
    this.sink.start({ number: 1, title: this.chosenTitle, line: this.firstLines[0]?.line ?? 1 });
    for (const entry of this.firstLines.splice(0)) this.readCsv(entry.text, entry.line);
  }

  /** A line of a CSV file. */
  private readonly csvLine = (text: string, line: number): void => {
    if (this.separator === undefined) {
      if (text.trim()) this.firstLines.push({ line, text });
      if (this.firstLines.length < 20) return;
      this.startCsv();
      return;
    }
    this.readCsv(text, line);
  };
}

/**
 * Reads the stored text of a document once, line by line (`TableLines`), and gives `sink` the rows
 * of the table `wanted` names (`chooseTable`); every table is gone through, to count them.
 */
export async function readTableRows(source: DocumentSource, wanted: string | number | undefined, sink: RowSink, hooks: TableHooks = {}, signal?: AbortSignal): Promise<TablesRead> {
  const kind = tableKindOf(source.meta.format);
  // A workbook's sheet asked for is found by its name first (TOOLS-4): the names are known before
  // the rows are read.
  const wantedSheet = kind === "sheets" && wanted !== undefined && wanted !== "" ? chooseSheet(wanted, await sheetNames(source, signal)) : kind === "sheets" ? 1 : undefined;
  const lines = new TableLines(kind, source.meta, {
    start: (table) => kind === "csv" || (sink.open() && (kind === "sheets" ? table.number === wantedSheet : chooseTable(wanted, table.number, table.title))),
    row: (row) => sink.row(row),
    end: () => sink.end(),
  }, hooks);
  await scanSource(source, (chunk) => {
    const count = chunk.lines.lineCount;
    for (let local = 1; local <= count; local++) lines.push(chunk.lines.line(local), chunk.firstLine + local - 1);
  }, signal);
  return lines.end();
}
