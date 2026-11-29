// A workbook as the model sees it once "N|" is gone (CIT-11; decisions 57, 58, 62): the
// stored text, one shown line per stored line, with no line number. A piece of a row split at 2,000
// characters reads "Row R (continued): <piece>"; headings, `Columns:`, notes and blank lines are
// shown as stored. Whole-file read parts and previews keep "N|". Also which stored result of an
// earlier version is replaced by a stand-in (`needsStandIn`). New in 0.99.16.
//
// No runtime import but the tool names: model.ts reads this file, and the adapters read model.ts.
import type { ToolCall } from "./model.js";
import type { DocumentSource } from "./search.js";
import { TOOL_NAMES } from "./tool-names.js";
import type { DocumentMeta, ToolResult } from "./types.js";

/** A row line of the stored text: "Row 7: | … |", "Row 7 (hidden): | … |". */
const ROW_LINE = /^Row (\d+)(?: \(hidden\))?: \|/;

/** The mark of a piece of a split row, as the model sees it. */
export const CONTINUED_MARK = /^Row (\d+) \(continued\): /;

/** The mark put before a piece of row `row`. */
export const continuedMark = (row: number): string => `Row ${row} (continued): `;

/** A shown line without the mark of a piece: the stored line. */
export const withoutContinuedMark = (text: string): string => text.replace(CONTINUED_MARK, "");

/**
 * A line the XLSX extractor writes that is no piece of a row: a heading, the `Columns:` line, a
 * row, the lines after a sheet's rows, an empty line. Kept in step with `isSheetLine`
 * (src/table-rows.ts) and `isSheetOnlyLine` (src/locators.ts); copied, as those files read the store.
 */
function isSheetLine(text: string): boolean {
  return text === "" || text.startsWith("## Sheet ") || text.startsWith("Columns: ") || /^Row \d+(?: \(hidden\))?: /.test(text)
    || text.startsWith("[No values on this sheet]") || text.startsWith("[Not read:") || text.startsWith("Hidden columns: ")
    || text.startsWith("AutoFilter: ") || text === "Notes:" || /^Note \$?[A-Z]{1,3}\$?\d+(?: \((?:comment|reply)\))?: /.test(text);
}

/** Whether a document's lines are shown as rows, without "N|": a workbook. */
export const showsRows = (meta: Pick<DocumentMeta, "format">): boolean => meta.format === "xlsx";

/**
 * How the pieces of split rows are told: by the lines ingest recorded (`DocumentMeta.lineSplits`),
 * else, when some line was split, by the text rule of `locatorOfLine` (a line that is no sheet line
 * continues the one above). No piece when no line was split.
 */
export type Pieces = { known?: ReadonlySet<number>; wrapped: boolean };

export function piecesOf(meta: Pick<DocumentMeta, "lineSplits" | "wrappedLines">): Pieces {
  const wrapped = typeof meta.wrappedLines === "number" ? meta.wrappedLines > 0 : true;
  if (!wrapped || !Array.isArray(meta.lineSplits)) return { wrapped };
  return { known: new Set(meta.lineSplits.filter((line) => Number.isSafeInteger(line))), wrapped };
}

/** Whether line `n`, whose text is `text`, is a piece of the line above it. */
export function isPiece(n: number, text: string, pieces: Pieces): boolean {
  if (!pieces.wrapped) return false;
  if (pieces.known) return pieces.known.has(n);
  return !isSheetLine(text);
}

/**
 * Stored lines `from`, `from + 1`, … as the model is shown them: as stored, a piece of a row with
 * the row's mark. `rowBefore` is the row the line before `from` belongs to, for pieces at the start.
 * A piece of a line that is no row (a long `Columns:` line or note) is shown as stored.
 */
export function presentWorkbookLines(lines: readonly string[], from: number, pieces: Pieces, rowBefore?: number): string[] {
  return presentTracked(lines, from, pieces, rowBefore).shown;
}

/** `presentWorkbookLines`, and the row the last line belongs to (undefined when it is no row or piece of one). */
function presentTracked(lines: readonly string[], from: number, pieces: Pieces, rowBefore?: number): { shown: string[]; row: number | undefined } {
  let row = rowBefore;
  const shown = lines.map((text, index) => {
    if (isPiece(from + index, text, pieces)) return row !== undefined ? continuedMark(row) + text : text;
    const own = ROW_LINE.exec(text);
    row = own ? Number(own[1]) : undefined;
    return text;
  });
  return { shown, row };
}

/** A match of an exact or regex search, as `presentAround` reads it: its line, its text (cut by `clip`), and its row when the search gave one. */
export type AroundMatch = { line: number; text: string; row?: unknown };

/**
 * The lines an exact or regex search shows around a match of a workbook (`context_lines`), as the
 * reads show them (review F11 of 0.99.16): stored lines `before` (up to the match's line) and
 * `after` (from the line after it), cut from their start, without "N|", a piece of a row with the
 * row's mark. The match's own text may be cut at its start ("…"), and then says nothing of its row:
 * its `row` field does, else the pieces ingest recorded.
 */
export function presentAround(match: AroundMatch, before: readonly string[], after: readonly string[], pieces: Pieces, rowBefore?: number): { before: string[]; after: string[] } {
  const head = presentTracked(before, match.line - before.length, pieces, rowBefore);
  const own = ROW_LINE.exec(match.text);
  const given = typeof match.row === "number" && Number.isSafeInteger(match.row) ? match.row : undefined;
  const rowOfMatch = own
    ? Number(own[1])
    : match.text.startsWith("…")
      ? given ?? (pieces.wrapped && pieces.known?.has(match.line) ? head.row : undefined)
      : isPiece(match.line, match.text, pieces) ? head.row : undefined;
  return { before: head.shown, after: presentTracked(after, match.line + 1, pieces, rowOfMatch).shown };
}

/** A line around a match as the search wrote it ("12| text"), without its number when it is that line's. */
const unnumbered = (text: string, line: number): string => (text.startsWith(`${line}| `) ? text.slice(`${line}| `.length) : text);

/**
 * The lines around a match of `document` (`match.before`, `match.after`, as the search wrote them,
 * "12| text") as the model is shown them (`presentAround`), a piece at the start marked by
 * the row read above it. `row`: the match's row, when the search gave it; else, when the match's text is cut
 * at its start and says nothing of its row, the row its line belongs to, read from the document
 * (review R2-workbook-2 of 0.99.16).
 */
export async function presentedAround(document: DocumentSource, match: { line: number; text: string; before?: readonly string[]; after?: readonly string[] }, row?: number): Promise<{ before: string[]; after: string[] }> {
  const before = (match.before ?? []).map((text, index, all) => unnumbered(text, match.line - all.length + index));
  const after = (match.after ?? []).map((text, index) => unnumbered(text, match.line + 1 + index));
  const pieces = piecesOf(document.meta);
  const rowBefore = await rowBeforeOf(document, match.line - before.length, before[0] ?? match.text, pieces);
  const rowOfMatch = row ?? (match.text.startsWith("…") && after.length > 0 ? await rowOfLine(document, match.line, pieces) : undefined);
  return presentAround({ line: match.line, text: match.text, ...(rowOfMatch !== undefined ? { row: rowOfMatch } : {}) }, before, after, pieces, rowBefore);
}

/** The row stored line `line` of `document` belongs to: its own, or that of the row its piece continues; undefined when it is no row. */
async function rowOfLine(document: DocumentSource, line: number, pieces: Pieces): Promise<number | undefined> {
  const text = (await document.readLines(line, line))[0];
  if (text === undefined) return undefined;
  const own = ROW_LINE.exec(text);
  if (own) return Number(own[1]);
  return rowBeforeOf(document, line, text, pieces);
}

/** The most lines looked back for the row a piece at the start of a range belongs to. */
const MOST_LINES_BACK = 8_192;

/**
 * The row the line before `from` belongs to, read from the document: undefined when line `from`
 * is no piece, or the line its pieces start at is no row.
 */
async function rowBeforeOf(document: DocumentSource, from: number, first: string, pieces: Pieces): Promise<number | undefined> {
  if (from <= 1 || !isPiece(from, first, pieces)) return undefined;
  let end = from - 1;
  let window = 16;
  while (end >= 1 && from - end <= MOST_LINES_BACK) {
    const start = Math.max(1, end - window + 1);
    const read = await document.readLines(start, end);
    for (let index = read.length - 1; index >= 0; index--) {
      const text = read[index]!;
      if (isPiece(start + index, text, pieces)) continue;
      const own = ROW_LINE.exec(text);
      return own ? Number(own[1]) : undefined;
    }
    end = start - 1;
    window *= 4;
  }
  return undefined;
}

/** Stored lines `from`, … of `document` as the model is shown them (`presentWorkbookLines`), a piece at the start marked by the row read above it. */
export async function presentedLineList(document: DocumentSource, lines: readonly string[], from: number): Promise<string[]> {
  if (lines.length === 0) return [];
  const pieces = piecesOf(document.meta);
  return presentWorkbookLines(lines, from, pieces, await rowBeforeOf(document, from, lines[0]!, pieces));
}

/** `presentedLineList`, joined by "\n". */
export const presentedLines = async (document: DocumentSource, lines: readonly string[], from: number): Promise<string> => (await presentedLineList(document, lines, from)).join("\n");

/**
 * Whether a read's text shows a workbook's rows without "N|": no line numbered, and a row or a
 * sheet heading among its lines. What a stand-in of the read reads to word its note in rows.
 */
export function showsRowsText(text: unknown): boolean {
  if (typeof text !== "string" || text === "" || /^\s*\d{1,9}\| /m.test(text)) return false;
  return /^(?:Row \d+(?: \((?:hidden|continued)\))?: |## Sheet \d+: )/m.test(text);
}

// Stored rounds of an earlier version.

/** A numbered line of a workbook's text, of a kind no other file writes: how the tools showed a workbook until 0.99.15. */
const NUMBERED_WORKBOOK_LINE = /^\s*\d{1,9}\| (?:Row \d+(?: \(hidden\))?: \||## Sheet \d+: |Columns: \|)/m;
/** A sheet in an overview's outline as 0.99.15 wrote it, with its line: "L12 Sheet 2: Sales". This version writes "Sheet 2: Sales". */
const OLD_OUTLINE_SHEET = /^L\d+ Sheet \d+: /;
/** The table of an `aggregate_table` result that is a workbook's sheet, as src/table-result.ts reads it: "Sheet 2: Sales". No other table is named so. */
const SHEET_TABLE = /^Sheet \d+: (.*?)(?: \(hidden sheet\))?$/;

/** Every string of a value, but the notes (the library's own words). */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === "object") for (const [key, item] of Object.entries(value)) if (!key.endsWith("note")) strings(item, out);
  return out;
}

/**
 * Whether a stored result shows a workbook as the tools showed it until 0.99.15, which this version
 * shows otherwise. Such a result is replaced by a stand-in, whatever its size, so that no request
 * shows a workbook both ways. It holds one of three things:
 * - a numbered workbook line ("12| Row 7: | East | 5 |", "3| ## Sheet 1: Sales", "4| Columns: | A |")
 *   in a string that is no note: a read, the passages of a keyword search, the lines around a
 *   match, the first and last lines of an overview;
 * - in a workbook's overview (`format` "xlsx"), an outline entry with its line ("L12 Sheet 2: Sales");
 * - in an `aggregate_table` result of a sheet, a `cite` sentence that names lines ("L3, L4") with no
 *   `sheet` field next to its `table`. This version gives every result of a sheet its `sheet` and
 *   0.99.15 gave none, so the result itself tells the two apart, and a CSV file's table is no sheet.
 * Nothing is asked of the file's name: stored rounds carry no format, and a workbook's name need not
 * end in ".xlsx". Errors, stand-ins, whole-file reads and page views are left as they are, and so is
 * every result this version writes for a workbook, whose rows have no "N|". A numbered read or
 * search of another file whose own lines are written as a workbook's (a Markdown heading
 * "## Sheet 1: Inputs") is taken for an old one too, and the model reads it again; an overview is
 * not, as it says its format. `laterResult` and `compactToolTurns` read it.
 */
export function needsStandIn(result: ToolResult, call: Pick<ToolCall, "name">): boolean {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return false;
  if (typeof result.error === "string" || result.dropped === true || result.removed === true || call.name === TOOL_NAMES.analyze || call.name === TOOL_NAMES.view) return false;
  // An overview says its file's format: one of a file that is no workbook is left as it is.
  if (call.name === TOOL_NAMES.overview && result.format !== "xlsx") return false;
  if (strings(result).some((text) => NUMBERED_WORKBOOK_LINE.test(text))) return true;
  if (call.name === TOOL_NAMES.overview) return Array.isArray(result.outline) && result.outline.some((entry) => typeof entry === "string" && OLD_OUTLINE_SHEET.test(entry));
  if (call.name === TOOL_NAMES.aggregate) return typeof result.cite === "string" && /\bL\d+\b/.test(result.cite) && typeof result.table === "string" && SHEET_TABLE.test(result.table) && result.sheet === undefined;
  return false;
}

/**
 * What `laterResult` sends for a stored result that `needsStandIn`: which document and lines it
 * showed, and that it is left out. `dropped`, as a stand-in of src/evidence.ts is: no evidence, no
 * pointer to it. Written here, not with those stand-ins: model.ts reads this file, and
 * src/evidence.ts reads the tools.
 */
export function storedStandIn(result: ToolResult): ToolResult {
  return {
    ...(typeof result.document === "string" ? { document: result.document } : {}),
    dropped: true,
    ...(typeof result.lines === "string" ? { lines: result.lines } : {}),
    ...(typeof result.total_lines === "number" ? { total_lines: result.total_lines } : {}),
    note: "This result was shown to you in an earlier question, in a form that is no longer sent. Call the tool again if you need it.",
  };
}
