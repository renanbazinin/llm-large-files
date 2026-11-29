// `read_document`: its declaration, its handler and the error of a read past the end. Moved out of
// src/tools.ts in 0.99.16 with no change of a byte, so that a workbook's sheet and rows (CIT-11,
// unit u2) change one file. The tool set (`createDocumentTools`) hands the handler what it needs of
// itself (`ReadTool`).
//
// With u2 on (0.99.16, decisions 57-60), a workbook's lines are shown without "N|" (src/workbook-view.ts),
// and a read can name a sheet and rows (`sheet`, `start_row`, `end_row`), which win over
// `start_line` and `end_line`. They are declared only when a workbook is in the question.
import { DocumentTextError } from "./errors.js";
import { partialEndNote, partialSheets, partialSummary } from "./partial-read.js";
import { CONTINUED_NOTE, pageLabelsOf, piecesIn, placeOfStart } from "./result-places.js";
import { numberLines, scanSource, type DocumentSource } from "./search.js";
import { chooseSheet } from "./table-rows.js";
import { plural, sliceWhole } from "./text.js";
import { olderTextNote } from "./text-versions.js";
import { documentId, integer } from "./tool-args.js";
import { TOOL_NAMES } from "./tool-names.js";
import type { DocumentMeta, ToolCallLimits, ToolDeclaration, ToolResult } from "./types.js";
import type { Units } from "./units.js";
import { isPiece, piecesOf, presentedLineList, showsRows } from "./workbook-view.js";

/** The lines a `read_document` call reads when it names no end, and the most it may ask for. */
export const DEFAULT_READ_LINES = 200;
export const MAX_READ_LINES = 600;

/**
 * u8 (E7, since 0.99.17): the cap `askWithFiles` gives a read in place of the tool set's own, when
 * the application gave no `toolResultCharacters` (an eighth of the room left, at most
 * `MOST_READ_CHARACTERS`). A registered symbol on `ToolCallLimits`, not part of the public types.
 */
export const READ_CAP = Symbol.for("llm-large-files.readCap");
/** The most characters a read's cap grows to with the room left (u8). */
export const MOST_READ_CHARACTERS = 64_000;

/** The cap `askWithFiles` gave a read (`READ_CAP`), when it gave one. */
export function readCapOf(limits: ToolCallLimits): number | undefined {
  const cap: unknown = (limits as { [READ_CAP]?: unknown })[READ_CAP];
  return typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? Math.min(cap, MOST_READ_CHARACTERS) : undefined;
}

/** The declaration of `read_document`. */
export const READ_DECLARATION: ToolDeclaration = {
  name: TOOL_NAMES.read,
  description: `Read a range of lines from a large attached file, with line numbers. Up to ${MAX_READ_LINES} lines per call; long results are cut and tell you where to continue.`,
  parameters: {
    type: "object",
    properties: {
      document_id: documentId,
      start_line: { type: "integer", description: "First line to read (1-based)." },
      end_line: { type: "integer", description: `Last line to read. Defaults to start_line + ${DEFAULT_READ_LINES - 1}.` },
    },
    required: ["document_id", "start_line"],
  },
};

/**
 * The declaration of `read_document` when a workbook is in the question and u2 is on (decision 59):
 * a sheet and rows to read by, and `start_line` no longer required (it defaults to 1).
 */
export const READ_ROWS_DECLARATION: ToolDeclaration = {
  name: TOOL_NAMES.read,
  description: `Read a range of lines from a large attached file, with line numbers; a workbook shows its rows as "Row R:" lines instead, and is read by sheet and start_row. Up to ${MAX_READ_LINES} lines per call; long results are cut and tell you where to continue.`,
  parameters: {
    type: "object",
    properties: {
      document_id: documentId,
      start_line: { type: "integer", description: "First line to read (1-based). Defaults to 1." },
      end_line: { type: "integer", description: `Last line to read. Defaults to start_line + ${DEFAULT_READ_LINES - 1}.` },
      sheet: { type: "string", description: "Workbook: the sheet to read, by its name or number. Without start_row, it is read from its heading." },
      start_row: { type: "integer", description: "Workbook: the first row to read, as its \"Row R:\" shows it. With sheet or start_row, start_line and end_line are not used." },
      end_row: { type: "integer", description: "Workbook: the last row to read. Defaults to the rows that fit." },
    },
    required: ["document_id"],
  },
};

/** `older_version_note` of a document whose text an older version of the library wrote (decision 10, since 0.99.15), or nothing. */
function olderNote(meta: DocumentMeta): { older_version_note?: string } {
  const note = olderTextNote(meta);
  return note ? { older_version_note: note } : {};
}

/** Sheets, and lines that hold a row asked for, named at most in the error of a read past the end of a workbook. */
const MOST_SHEETS_NAMED = 20;

/** A range of rows or lines, as an error names it: "rows 1–1048", "line 7". */
const span = (word: string, from: number, to: number) => (from === to ? `${word} ${from}` : `${word}s ${from}–${to}`);

/**
 * The error of a `read_document` call whose `start_line` is past the last line, worded as
 * `search_document`'s for a `from_line` past the end. A workbook's lines are not its rows, and a
 * model often passes a row it saw ("Row 400") as a line: the error then says which line holds that
 * row in each sheet that has it, and each sheet's rows with the lines they are on. Those name the
 * sheets, which are text of the document: events, steps and SSE get only the first sentence
 * (`DocumentTextError`). New in 0.99.13; before, the read was clamped to the last line, and gave a
 * row of another sheet with no error.
 */
async function pastTheEnd(document: DocumentSource, start: number, signal: AbortSignal | undefined, rows = false, fromEndHint = false): Promise<Error> {
  const total = document.lineCount;
  const refusal = `start_line ${start} is past the end of the file, which has ${total} ${plural(total, "line")}.`;
  // u8 (E27, 0.99.17): how to read the end, on this failure path only; the declaration stays as it was.
  const plainRefusal = fromEndHint ? `${refusal} ${FROM_THE_END}` : refusal;
  if (document.meta.format !== "xlsx") return new Error(plainRefusal);
  // The sheets as the XLSX extractor writes them: a "## Sheet N: name" heading, then "Row R: | … |" lines.
  type Sheet = { name: string; rows?: [number, number]; lines?: [number, number]; asked?: number };
  const sheets: Sheet[] = [];
  await scanSource(document, (chunk) => {
    const count = chunk.lines.lineCount;
    for (let local = 1; local <= count; local++) {
      const text = chunk.lines.line(local);
      const line = chunk.firstLine + local - 1;
      const heading = /^## Sheet \d+: (.*?)(?: \(hidden sheet\))?$/.exec(text);
      if (heading) {
        sheets.push({ name: heading[1]! });
        continue;
      }
      const row = /^Row (\d+)(?: \(hidden\))?: /.exec(text);
      const sheet = sheets.at(-1);
      if (!row || !sheet) continue;
      const number = Number(row[1]);
      sheet.rows = [sheet.rows?.[0] ?? number, number];
      sheet.lines = [sheet.lines?.[0] ?? line, line];
      if (number === start) sheet.asked ??= line;
    }
  }, signal);
  const withRows = sheets.filter((sheet) => sheet.rows && sheet.lines);
  if (withRows.length === 0) return new Error(plainRefusal);
  const found = withRows.filter((sheet) => sheet.asked !== undefined);
  // With u2 on, the model sees rows and no lines: the error names rows only, and how to read them.
  if (rows) {
    // A workbook read in part (TXT-6): a row no sheet read has may be among those not read (review F14 of 0.99.16).
    const summary = partialSummary(document.meta);
    const where = found.length === 0
      ? summary ? `No sheet read has a Row ${start}.` : `No sheet has a Row ${start}.`
      : `Row ${start} is in ${found.slice(0, MOST_SHEETS_NAMED).map((sheet) => `sheet ${JSON.stringify(sheet.name)}`).join(", and in ")}${found.length > MOST_SHEETS_NAMED ? `, and in ${found.length - MOST_SHEETS_NAMED} more sheets` : ""}.`;
    const ranges = withRows.slice(0, MOST_SHEETS_NAMED).map((sheet) => `sheet ${JSON.stringify(sheet.name)}, ${span("row", ...sheet.rows!)}`).join("; ");
    const more = withRows.length > MOST_SHEETS_NAMED ? `; and ${withRows.length - MOST_SHEETS_NAMED} more sheets` : "";
    return new DocumentTextError(`${refusal} To read a workbook's rows, give sheet and start_row. ${where} Its sheets: ${ranges}${more}.${summary ? ` ${summary}` : ""}`, refusal);
  }
  const where = found.length === 0
    ? `no sheet has a Row ${start}.`
    : `Row ${start} is ${found.slice(0, MOST_SHEETS_NAMED).map((sheet) => `on line ${sheet.asked} (sheet ${JSON.stringify(sheet.name)})`).join(", and ")}${found.length > MOST_SHEETS_NAMED ? `, and in ${found.length - MOST_SHEETS_NAMED} more sheets` : ""}.`;
  const ranges = withRows.slice(0, MOST_SHEETS_NAMED).map((sheet) => `sheet ${JSON.stringify(sheet.name)}, ${span("row", ...sheet.rows!)} on ${span("line", ...sheet.lines!)}`).join("; ");
  const more = withRows.length > MOST_SHEETS_NAMED ? `; and ${withRows.length - MOST_SHEETS_NAMED} more sheets` : "";
  return new DocumentTextError(`${refusal} A line of a workbook is not its row: ${where} Its sheets: ${ranges}${more}.`, refusal);
}

/** The sentence of the refusal of a start past the end that tells how to read the end (E27, u8). New in 0.99.17. */
const FROM_THE_END = "A negative start_line counts from the end: -50 reads the last 50 lines.";

/** A line or row the model gave (a number, or one sent as text), as a whole number; undefined when it gave none that is one. */
function wholeArgument(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(number) ? Math.trunc(number) : undefined;
}

/** Whether a `read_document` call counts a line from the end (E26): a negative start_line or end_line. */
export function readsFromEnd(args: Record<string, unknown>): boolean {
  return (wholeArgument(args.start_line) ?? 1) < 0 || (wholeArgument(args.end_line) ?? 1) < 0;
}

/**
 * The lines a `read_document` call asks for, as its handler reads them. With the file's `total`
 * lines (since 0.99.17, OQ-2/E26), a negative line counts from the end: -k is line total - k + 1,
 * at least line 1; with a negative start, the end defaults to the last line, at most 600 lines on.
 * Without the total, a negative line is kept as it was given (the end left out as 0), so a call
 * that counts from the end is never taken for one that starts at line 1.
 */
export function requestedLines(args: Record<string, unknown>, total?: number): [number, number] {
  const fromEnd = readsFromEnd(args);
  if (fromEnd && total === undefined) return [wholeArgument(args.start_line) ?? 1, wholeArgument(args.end_line) ?? 0];
  const resolved = (value: unknown): unknown => {
    const line = wholeArgument(value);
    return fromEnd && line !== undefined && line < 0 ? total! + line + 1 : value;
  };
  const start = integer(resolved(args.start_line), 1, 1, Number.MAX_SAFE_INTEGER);
  const lastByDefault = fromEnd && (wholeArgument(args.start_line) ?? 1) < 0;
  return [start, integer(resolved(args.end_line), lastByDefault ? total! : start + DEFAULT_READ_LINES - 1, start, start + MAX_READ_LINES - 1)];
}

/** Whether a call gave an argument: not left out, null or empty. */
const given = (value: unknown): boolean => value !== undefined && value !== null && value !== "";

/** Whether a `read_document` call names a sheet or rows (`sheet`, `start_row`, `end_row`; decision 60). */
export const readsRows = (args: Record<string, unknown>): boolean => given(args.sheet) || given(args.start_row) || given(args.end_row);

/**
 * A row the model gave (as a number or as text), from 1; undefined when it gave none. A negative
 * row counts from the end of its sheet (E28, since 0.99.17), and is kept negative here.
 */
function rowArgument(args: Record<string, unknown>, name: "start_row" | "end_row"): number | undefined {
  const value = args[name];
  if (!given(value)) return undefined;
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(number)) throw new Error(`${name} must be a row number, as "Row R:" shows it.`);
  const row = Math.trunc(number);
  return row < 0 ? row : Math.max(1, row);
}

/** The sheets an error lists by "N: name", at most (as `chooseSheet`'s). */
const LISTED_SHEETS = 60;

/**
 * A sheet of a workbook as a read by rows needs it: its heading's line, its last line that is not
 * blank, its first and last rows, the line of the first row from `start_row` on, and the line of
 * the first row after `end_row`.
 */
type SheetSpan = { name: string; heading: number; last: number; rows?: [number, number]; from?: number; after?: number };

/**
 * The sheets of a workbook, read in one pass, as the XLSX extractor writes them: a "## Sheet N:
 * name" heading that counts up, first or after a blank line, then its lines. A piece of a split
 * line is never a heading or a row.
 */
async function sheetSpans(document: DocumentSource, startRow: number | undefined, endRow: number | undefined, signal: AbortSignal | undefined): Promise<SheetSpan[]> {
  const pieces = piecesOf(document.meta);
  const sheets: SheetSpan[] = [];
  let previous = "";
  await scanSource(document, (chunk) => {
    const count = chunk.lines.lineCount;
    for (let local = 1; local <= count; local++) {
      const text = chunk.lines.line(local);
      const line = chunk.firstLine + local - 1;
      const before = previous;
      previous = text;
      const piece = isPiece(line, text, pieces);
      const heading = piece ? null : /^## Sheet (\d+): (.*?)(?: \(hidden sheet\))?$/.exec(text);
      if (heading && Number(heading[1]) === sheets.length + 1 && (line === 1 || before === "")) {
        sheets.push({ name: heading[2]!, heading: line, last: line });
        continue;
      }
      const sheet = sheets.at(-1);
      if (!sheet) continue;
      if (text !== "") sheet.last = line;
      if (piece) continue;
      const row = /^Row (\d+)(?: \(hidden\))?: /.exec(text);
      if (!row) continue;
      const number = Number(row[1]);
      sheet.rows = [sheet.rows?.[0] ?? number, number];
      if (startRow !== undefined && number >= startRow) sheet.from ??= line;
      if (endRow !== undefined && number > endRow) sheet.after ??= line;
    }
  }, signal);
  return sheets;
}

/** What a read by rows reads: from `start` to `end` (at most), in a sheet that ends at `sheetEnd`. */
type RowsRange = { start: number; end: number; sheetEnd: number };

/**
 * The lines a read by sheet and rows reads (decision 60): the sheet named (TOOLS-4's order, as
 * `aggregate_table` takes it), the only one when there is one; from the first row from `start_row`
 * on, or from the sheet's heading; to the last line of `end_row`'s row and its pieces, or as far as
 * a read goes, never past the sheet. Errors that name sheets give events a count only.
 */
async function rowsRange(document: DocumentSource, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<RowsRange> {
  let startRow = rowArgument(args, "start_row");
  let endRow = rowArgument(args, "end_row");
  // A negative row counts from the end of the sheet (E28): resolved once the sheet's rows are known.
  const fromEnd = (startRow ?? 1) < 0 || (endRow ?? 1) < 0;
  if (!fromEnd && startRow !== undefined && endRow !== undefined && endRow < startRow) throw new Error(`end_row ${endRow} is before start_row ${startRow}.`);
  let sheets = await sheetSpans(document, fromEnd ? undefined : startRow, fromEnd ? undefined : endRow, signal);
  if (sheets.length === 0) throw new Error("This workbook has no sheet to read by rows. Read it with start_line and end_line.");
  let chosen: SheetSpan;
  if (given(args.sheet)) {
    chosen = sheets[chooseSheet(typeof args.sheet === "number" ? args.sheet : String(args.sheet), sheets.map((sheet) => sheet.name)) - 1]!;
  } else if (sheets.length === 1) {
    chosen = sheets[0]!;
  } else {
    const named = startRow !== undefined ? "start_row" : "end_row";
    const count = `${sheets.length.toLocaleString("en-US")} sheets`;
    const listed = sheets.slice(0, LISTED_SHEETS).map((sheet, index) => `${index + 1}: ${sheet.name}`).join(", ") + (sheets.length > LISTED_SHEETS ? `, … ${sheets.length - LISTED_SHEETS} more` : "");
    throw new DocumentTextError(`${named} needs sheet: this workbook has ${count}: ${listed}. Give sheet, by its name or number.`, `${named} needs sheet: this workbook has ${count}.`);
  }
  if (fromEnd) {
    const rows = chosen.rows;
    if (!rows) throw new DocumentTextError(`Sheet ${JSON.stringify(chosen.name)} has no rows.`, "The sheet has no rows.");
    // Row -k is the sheet's last row number less k - 1, at least its first; a negative start reads to the last row.
    const resolve = (row: number) => (row < 0 ? Math.max(rows[0], rows[1] + row + 1) : row);
    if (startRow !== undefined && startRow < 0 && endRow === undefined) endRow = rows[1];
    startRow = startRow === undefined ? undefined : resolve(startRow);
    endRow = endRow === undefined ? undefined : resolve(endRow);
    if (startRow !== undefined && endRow !== undefined && endRow < startRow) throw new Error(`end_row ${endRow} is before start_row ${startRow}.`);
    const at = sheets.indexOf(chosen);
    sheets = await sheetSpans(document, startRow, endRow, signal);
    chosen = sheets[at]!;
  }
  let start = chosen.heading;
  if (startRow !== undefined) {
    // A sheet of a workbook read in part (TXT-6): the rows past those kept were not read, which the
    // error says (review F14 of 0.99.16). Sheets are numbered from 1 in the order of their headings.
    const notRead = partialSheets(document.meta)?.some((entry) => entry.sheet === sheets.indexOf(chosen) + 1);
    if (chosen.from === undefined && notRead) {
      const summary = partialSummary(document.meta)!;
      throw chosen.rows
        ? new DocumentTextError(`start_row ${startRow} is past the last row read of sheet ${JSON.stringify(chosen.name)}, whose rows read are ${chosen.rows[0] === chosen.rows[1] ? chosen.rows[0] : `${chosen.rows[0]}–${chosen.rows[1]}`}. ${summary} Tell the user that row was not read.`, `start_row ${startRow} is past the last row read of the sheet, as the file was read in part.`)
        : new DocumentTextError(`Sheet ${JSON.stringify(chosen.name)} was not read. ${summary} Tell the user it was not read.`, "The sheet was not read, as the file was read in part.");
    }
    if (chosen.from === undefined) {
      throw chosen.rows
        ? new DocumentTextError(`start_row ${startRow} is past the last row of sheet ${JSON.stringify(chosen.name)}, whose rows are ${chosen.rows[0] === chosen.rows[1] ? chosen.rows[0] : `${chosen.rows[0]}–${chosen.rows[1]}`}.`, `start_row ${startRow} is past the last row of the sheet.`)
        : new DocumentTextError(`Sheet ${JSON.stringify(chosen.name)} has no rows.`, "The sheet has no rows.");
    }
    start = chosen.from;
  }
  // The rows asked for end before the first row after end_row, with their pieces; a sheet ends at its last line that is not blank.
  const asked = endRow !== undefined && chosen.after !== undefined ? Math.max(start, chosen.after - 1) : endRow !== undefined ? chosen.last : start + DEFAULT_READ_LINES - 1;
  return { start, end: Math.min(asked, chosen.last, start + MAX_READ_LINES - 1), sheetEnd: chosen.last };
}

/** The first row that starts after line `to`, up to line `sheetEnd`, from the lines read and a few more: where the next read by rows starts. */
async function nextRowOf(document: DocumentSource, read: readonly string[], start: number, to: number, sheetEnd: number): Promise<number | undefined> {
  const pieces = piecesOf(document.meta);
  const rowAt = (line: number, text: string) => (isPiece(line, text, pieces) ? undefined : /^Row (\d+)(?: \(hidden\))?: /.exec(text)?.[1]);
  for (let line = to + 1; line < start + read.length && line <= sheetEnd; line++) {
    const row = rowAt(line, read[line - start]!);
    if (row) return Number(row);
  }
  const from = start + read.length;
  if (from > sheetEnd) return undefined;
  const more = await document.readLines(from, Math.min(sheetEnd, from + 63));
  for (const [index, text] of more.entries()) {
    const row = rowAt(from + index, text);
    if (row) return Number(row);
  }
  return undefined;
}

/** The room kept in a read's result for its pages' printed labels (U3): two labels of 16 characters and a dash. */
const PAGE_LABELS_ROOM = "x".repeat(33);

/** What `read_document`'s handler needs of the tool set it is in. */
export type ReadTool = {
  /** The document a call names, checked against the tool set's documents, loaded, and kept for `checkRead`. */
  documentFor(args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<DocumentSource>;
  /** The cap on the result of one call. */
  limitOf(limits: ToolCallLimits): number;
  /** The documents whose pages `view_pages` can show: a read of them says its pages. */
  viewable: ReadonlySet<string>;
  /** What a read cut short of its range adds (`whole_file`), when the tool set would read the file whole. */
  wholeFileHint(document: DocumentSource, start: number, shown: number, cut: boolean, limits: ToolCallLimits): string | undefined;
  /** The question's prompt units (src/units.ts): u2 shows a workbook's rows without "N|", and reads by sheet and rows; u3 gives the locator fields of a read (0.99.16). */
  units: Units;
};

/** A `read_document` call. `signal` is the call's. */
export async function readDocument(tool: ReadTool, args: Record<string, unknown>, limits: ToolCallLimits, signal: AbortSignal | undefined): Promise<ToolResult> {
  const limit = tool.limitOf(limits);
  const document = await tool.documentFor(args, signal);
  const total = document.lineCount;
  const rows = showsRows(document.meta, tool.units);
  // A sheet or rows (u2, decision 60): they say what is read, and start_line and end_line are not used.
  const byRows = tool.units.u2 && readsRows(args);
  if (byRows && document.meta.format !== "xlsx") throw new Error("sheet, start_row and end_row read a workbook's rows, and this file is not a workbook. Read it with start_line and end_line.");
  let start: number;
  let end: number;
  let sheetEnd = total;
  if (byRows) {
    ({ start, end, sheetEnd } = await rowsRange(document, args, signal));
  } else {
    // A start past the last line is refused, as search_document refuses a from_line past it
    // (since 0.99.13): clamped, it read the last line, of another sheet in a workbook, with no error.
    // Since 0.99.17 a negative line counts from the end (OQ-2, decision 12): -50 is the last 50 lines.
    const [asked, askedEnd] = requestedLines(args, total);
    if (asked > total && total > 0) throw await pastTheEnd(document, asked, signal, rows, tool.units.u8);
    start = Math.min(asked, total);
    end = Math.min(Math.max(askedEnd, start), Math.min(total, start + MAX_READ_LINES - 1));
  }
  // One read for the range asked; trimming to the size limit works on what was read.
  const read = await document.readLines(start, end);
  // A workbook with u2 on: one shown line per stored line, without "N|" (decision 57).
  const shownLines = rows ? await presentedLineList(document, read, start) : undefined;
  const bodyOf = (to: number) => (shownLines ? shownLines.slice(0, to - start + 1).join("\n") : numberLines(read.slice(0, to - start + 1), start));
  // U3 (CIT-12): pages on every PDF read (FMT-07) with their printed labels (FMT-10), the
  // section the read starts in, the header rows above it of the table it starts in, and the pieces
  // of split lines it shows (HL2). The room they take is kept for them, out of the text's.
  const u3 = tool.units.u3;
  const place = u3 ? await placeOfStart(document, start, read[0], signal) : undefined;
  const splitPieces = u3 && document.meta.format !== "xlsx" ? piecesIn(document.meta, start, end) : [];
  const placeFields = {
    ...(place?.section ? { section: place.section } : {}),
    ...(place && place.headers.length > 0 ? { table_headers: place.headers } : {}),
    ...(splitPieces.length > 0 ? { continued_lines: splitPieces, continued_note: CONTINUED_NOTE } : {}),
    ...(u3 && Array.isArray(document.meta.pageLabels) && document.meta.pageLabels.length > 0 ? { page_labels: PAGE_LABELS_ROOM } : {}),
  };
  const placeRoom = Object.keys(placeFields).length > 0 ? JSON.stringify(placeFields).length : 0;
  const room = limit - 500 - placeRoom;
  let to = end;
  let body = shownLines ? shownLines.join("\n") : numberLines(read, start);
  // The limit is on the result as it is sent, as JSON: quotes, tabs and line breaks each take two characters there.
  const fits = (text: string) => JSON.stringify(text).length <= room;
  if (tool.units.u8) {
    // u8 (E7, since 0.99.17): the most lines that fit, by a binary search.
    if (!fits(body)) {
      let low = start + 1;
      let high = end - 1;
      to = start;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        if (fits(bodyOf(middle))) {
          to = middle;
          low = middle + 1;
        } else {
          high = middle - 1;
        }
      }
      body = bodyOf(to);
    }
  } else {
    while (!fits(body) && to > start) {
      to = start + Math.max(0, Math.floor((to - start) * 0.7));
      body = bodyOf(to);
    }
  }
  // A read by rows that stops inside a row split at 2,000 characters (review F13 of 0.99.16): it
  // stops before that row instead, so that next_start_row shows all of it; a row that starts the
  // read and does not fit alone is said to go on, with the line its rest starts at.
  let goesOn: { row: number; line: number } | undefined;
  if (byRows && to < sheetEnd) {
    const splits = piecesOf(document.meta);
    const textOf = async (line: number) => (line - start < read.length ? read[line - start]! : (await document.readLines(line, line))[0] ?? "");
    if (isPiece(to + 1, await textOf(to + 1), splits)) {
      let rowStart = to;
      while (rowStart > start && isPiece(rowStart, read[rowStart - start]!, splits)) rowStart--;
      if (rowStart > start) {
        to = rowStart - 1;
        body = bodyOf(to);
      } else {
        const row = /^Row (\d+)(?: \(hidden\))?: /.exec(read[rowStart - start]!);
        if (row) goesOn = { row: Number(row[1]), line: to + 1 };
      }
    }
  }
  const pages = tool.viewable.has(document.meta.id) || (u3 && document.meta.format === "pdf") ? document.pagesOfLines(start, to) : undefined;
  const labels = u3 ? pageLabelsOf(document.meta, pages) : undefined;
  const pieces = splitPieces.filter((line) => line <= to);
  const cut = !fits(body);
  const nextRow = byRows && to < sheetEnd ? await nextRowOf(document, read, start, to, sheetEnd) : undefined;
  const result: ToolResult = {
    document: document.meta.name,
    lines: `${start}-${to}`,
    ...(pages ? { pages } : {}),
    ...(labels ? { page_labels: labels } : {}),
    ...(place?.section ? { section: place.section } : {}),
    total_lines: total,
    ...(place && place.headers.length > 0 ? { table_headers: place.headers } : {}),
    text: cut ? sliceWhole(body, Math.floor(room / 2)) : body,
    ...(pieces.length > 0 ? { continued_lines: pieces, continued_note: CONTINUED_NOTE } : {}),
    // One line longer than the room: its text was cut, so the lines are not all shown.
    ...(cut ? { text_cut: true } : {}),
    ...(to < total
      ? {
        next_start_line: to + 1,
        ...(nextRow !== undefined ? { next_start_row: nextRow } : byRows && to >= sheetEnd ? { note: "End of the sheet." } : {}),
        ...(goesOn ? { row_note: `Row ${goesOn.row} goes on past what is shown, as it is longer than one read: read the rest of it with start_line ${goesOn.line}.` } : {}),
      }
      : { note: partialEndNote(document.meta) ?? "End of file." }),
    // Read from the text an older version of the library wrote (decision 10, since 0.99.15).
    ...olderNote(document.meta),
    ...(byRows && (given(args.start_line) || given(args.end_line)) ? { arguments_note: "start_line and end_line were not used: sheet, start_row and end_row say what is read." } : {}),
  };
  // Cut short of the range asked by the size limit: the way to all of the file, when there is
  // one. Left out when it would take the result past its cap.
  const hint = to < end ? tool.wholeFileHint(document, start, to - start + 1, cut, limits) : undefined;
  if (!hint) return result;
  const hinted = { ...result, whole_file: hint };
  return JSON.stringify(hinted).length <= limit ? hinted : result;
}
