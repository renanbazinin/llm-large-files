// A workbook as the model sees it once "N|" is gone (CIT-11, unit u2; decisions 57, 58, 62): the
// stored text, one shown line per stored line, with no line number. A piece of a row split at 2,000
// characters reads "Row R (continued): <piece>"; headings, `Columns:`, notes and blank lines are
// shown as stored. Whole-file read parts and previews keep "N|". Also how a stored round of an
// earlier version is shown again (OLD-ROUNDS). New in 0.99.16.
//
// No runtime import but the tool names: model.ts reads this file, and the adapters read model.ts.
import type { ToolCall } from "./model.js";
import type { DocumentSource } from "./search.js";
import { TOOL_NAMES } from "./tool-names.js";
import type { DocumentMeta, ToolResult } from "./types.js";
import type { Units } from "./units.js";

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

/** Whether a document's lines are shown as rows, without "N|": a workbook, with u2 on. */
export const showsRows = (meta: Pick<DocumentMeta, "format">, units: Units): boolean => units.u2 && meta.format === "xlsx";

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

/** A match of an exact or regex search, as `presentAround` reads it: its line, its text (cut by `clip`), and its row when U3 gave one. */
export type AroundMatch = { line: number; text: string; row?: unknown };

/**
 * The lines an exact or regex search shows around a match of a workbook (`context_lines`), as the
 * reads show them (u2; review F11 of 0.99.16): stored lines `before` (up to the match's line) and
 * `after` (from the line after it), cut from their start, without "N|", a piece of a row with the
 * row's mark. The match's own text may be cut at its start ("…"), and then says nothing of its row:
 * its `row` field (U3) does, else the pieces ingest recorded.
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
 * "12| text") as the model is shown them with u2 (`presentAround`), a piece at the start marked by
 * the row read above it. `row`: the match's row, when U3 gave it; else, when the match's text is cut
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
 * Whether a read's text shows a workbook's rows without "N|" (u2): no line numbered, and a row or a
 * sheet heading among its lines. What a stand-in of the read reads to word its note in rows.
 */
export function showsRowsText(text: unknown): boolean {
  if (typeof text !== "string" || text === "" || /^\s*\d{1,9}\| /m.test(text)) return false;
  return /^(?:Row \d+(?: \((?:hidden|continued)\))?: |## Sheet \d+: )/m.test(text);
}

// Stored rounds (OLD-ROUNDS, decision 62).

/** A line numbered as the tools number them ("12| text"), as the source tracker reads it. */
const NUMBERED_LINE = /^\s*(\d{1,9})\| ?(.*)$/s;
/** A numbered line of a workbook's text, of a kind no other file writes. */
const NUMBERED_WORKBOOK_LINE = /^\s*\d{1,9}\| (?:Row \d+(?: \(hidden\))?: \||## Sheet \d+: |Columns: \|)/m;
/** A numbered line anywhere in a text. */
const ANY_NUMBERED_LINE = /^\s*\d{1,9}\| /m;
/** The file name of a workbook. */
const WORKBOOK_NAME = /\.(?:xlsx|xlsm|xltx|xltm)$/i;
/**
 * The file name of a file that is no workbook: its extension names another format, and at ingest the
 * extension wins over the MIME type and the bytes. Kept in step with `EXTENSION_FORMATS`
 * (src/extract.ts); copied, as that file reads the extractors. Not ".txt": that extension names no
 * format there, so the MIME type decides ("export.txt" sent as xlsx is a workbook; review R3-workbook-1).
 */
const OTHER_FORMAT_NAME = /\.(?:log|out|err|md|markdown|json|jsonl|ndjson|csv|tsv|pdf|docx|docm|pptx|pptm|html|htm|xhtml)$/i;
/** An outline entry as the overview of 0.99.15 wrote it: "L12 Sheet 2: Sales". */
const OUTLINE_LINE = /^L\d+ /;

/** The stored lines of a text of numbered lines, when every line is numbered and the numbers run on by one; else undefined. */
function numberedLines(text: string): { from: number; lines: string[] } | undefined {
  if (text === "") return { from: 1, lines: [] };
  const lines: string[] = [];
  let from = 0;
  for (const [index, line] of text.split("\n").entries()) {
    const match = NUMBERED_LINE.exec(line);
    if (!match) return undefined;
    const number = Number(match[1]);
    if (index === 0) from = number;
    else if (number !== from + index) return undefined;
    lines.push(match[2]!);
  }
  return { from, lines };
}

/** A text of numbered workbook lines shown as rows; undefined when it is not all numbered lines. */
function rePresentText(text: string): string | undefined {
  const numbered = numberedLines(text);
  if (!numbered) return undefined;
  return presentWorkbookLines(numbered.lines, numbered.from, { wrapped: true }).join("\n");
}

/** Every string of a value, but the notes (the library's own words). */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === "object") for (const [key, item] of Object.entries(value)) if (!key.endsWith("note")) strings(item, out);
  return out;
}

/**
 * A stored match of an exact or regex search with the lines around it numbered ("12| text"), shown
 * as rows (`presentAround`, pieces by the text rule); the same match when none is numbered;
 * "unknown" when they are numbered in a way the search never wrote (not each its own line's number).
 */
function aroundAgain(match: unknown): unknown {
  if (match === null || typeof match !== "object" || Array.isArray(match)) return match;
  const { line, text, before, after, row } = match as Record<string, unknown>;
  const around = [...(Array.isArray(before) ? before : []), ...(Array.isArray(after) ? after : [])];
  if (!around.some((one) => typeof one === "string" && ANY_NUMBERED_LINE.test(one))) return match;
  if (typeof line !== "number" || !Number.isSafeInteger(line) || typeof text !== "string") return "unknown";
  const stored = (lines: unknown, first: number): string[] | undefined => {
    if (lines === undefined) return [];
    if (!Array.isArray(lines)) return undefined;
    const out: string[] = [];
    for (const [index, one] of lines.entries()) {
      const numbered = typeof one === "string" ? NUMBERED_LINE.exec(one) : null;
      if (!numbered || Number(numbered[1]) !== first + index) return undefined;
      out.push(numbered[2]!);
    }
    return out;
  };
  const shownBefore = stored(before, line - (Array.isArray(before) ? before.length : 0));
  const shownAfter = stored(after, line + 1);
  if (!shownBefore || !shownAfter) return "unknown";
  const shown = presentAround({ line, text, row }, shownBefore, shownAfter, { wrapped: true });
  return { ...(match as Record<string, unknown>), ...(before !== undefined ? { before: shown.before } : {}), ...(after !== undefined ? { after: shown.after } : {}) };
}

/**
 * Whether a stored result is of a workbook: its file name says so, or its text holds numbered lines
 * only a workbook's text has. Stored rounds carry no format, and this runs before the question's
 * documents are looked up. A workbook's name need not end in ".xlsx": its format may come from its
 * MIME type or its bytes ("sales", "Budget Q3"; review F12 of 0.99.16). A name whose extension names
 * another format ("guide.md") is no workbook's, whatever its text holds (review R2-workbook-1).
 */
function isWorkbookResult(result: ToolResult): boolean {
  if (typeof result.document === "string" && WORKBOOK_NAME.test(result.document.trim())) return true;
  if (typeof result.document === "string" && OTHER_FORMAT_NAME.test(result.document.trim())) return false;
  return strings(result).some((text) => NUMBERED_WORKBOOK_LINE.test(text));
}

/**
 * A stored result of a workbook as this version shows it (OLD-ROUNDS, decision 62): a read, the
 * passages of a keyword search and an overview without "N|" (a piece of a row marked by the text
 * rule, as the stored round has no metadata), the overview's outline without "L12", and an
 * `aggregate_table` result without its "(file L7)" cite sentence. The same result when it needs
 * nothing; "unknown" when it still holds numbered lines in a shape this does not know: the caller
 * sends a stand-in for it. Errors, stand-ins and whole-file reads are left as they are. Pure: no
 * field is added, nothing is read.
 */
export function rePresentStoredResult(result: ToolResult, call: Pick<ToolCall, "name">): ToolResult | "unknown" {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return result;
  // The removed stand-in of 0.99.17 (E11) is a stand-in too.
  if (typeof result.error === "string" || result.dropped === true || result.removed === true || call.name === TOOL_NAMES.analyze || call.name === TOOL_NAMES.view) return result;
  if (!isWorkbookResult(result)) return result;
  let changed = false;
  let unknown = false;
  const again = (text: unknown): unknown => {
    if (typeof text !== "string" || !ANY_NUMBERED_LINE.test(text)) return text;
    const shown = rePresentText(text);
    if (shown === undefined) {
      unknown = true;
      return text;
    }
    changed = true;
    return shown;
  };
  const out: ToolResult = { ...result };
  if (call.name === TOOL_NAMES.read) out.text = again(result.text);
  else if (call.name === TOOL_NAMES.search && Array.isArray(result.passages)) {
    out.passages = result.passages.map((passage) => (passage !== null && typeof passage === "object" && !Array.isArray(passage) ? { ...passage, text: again((passage as ToolResult).text) } : passage));
  } else if (call.name === TOOL_NAMES.search && Array.isArray(result.matches)) {
    // The lines around each match (`context_lines`), numbered as 0.99.15 wrote them (review F11).
    out.matches = result.matches.map((match) => {
      const shown = aroundAgain(match);
      if (shown === "unknown") unknown = true;
      else if (shown !== match) changed = true;
      return shown === "unknown" ? match : shown;
    });
  } else if (call.name === TOOL_NAMES.overview) {
    out.first_lines = again(result.first_lines);
    out.last_lines = again(result.last_lines);
    if (Array.isArray(result.outline) && result.outline.some((entry) => typeof entry === "string" && OUTLINE_LINE.test(entry))) {
      out.outline = result.outline.map((entry) => (typeof entry === "string" ? entry.replace(OUTLINE_LINE, "") : entry));
      changed = true;
    }
  } else if (call.name === TOOL_NAMES.aggregate && typeof result.cite === "string" && /\bL\d+\b/.test(result.cite)) {
    delete out.cite;
    changed = true;
  }
  // Fields that were left out above must not keep a key that was not there.
  for (const key of ["text", "first_lines", "last_lines"]) if (out[key] === undefined && !(key in result)) delete out[key];
  if (unknown || strings(out).some((text) => ANY_NUMBERED_LINE.test(text))) return "unknown";
  return changed ? out : result;
}

/**
 * What `laterResult` sends for a stored result `rePresentStoredResult` calls "unknown": which
 * document and lines it showed, and that it is left out. `dropped`, as a stand-in of src/evidence.ts
 * is: no evidence, no pointer to it. Written here, not with those stand-ins: model.ts reads this
 * file, and src/evidence.ts reads the tools.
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

/**
 * Whether a stored result must be replaced by its stand-in, whatever its size: one of a workbook that
 * holds numbered lines in a shape the re-render does not know (decision 62). `compactToolTurns` reads it.
 */
export const needsStandIn = (result: ToolResult, call: Pick<ToolCall, "name">): boolean => rePresentStoredResult(result, call) === "unknown";
