// `read_document`: its declaration, its handler and the error of a read past the end. Moved out of
// src/tools.ts in 0.99.16 with no change of a byte, so that a workbook's sheet and rows (CIT-11,
// unit u2) change one file. The tool set (`createDocumentTools`) hands the handler what it needs of
// itself (`ReadTool`).
import { DocumentTextError } from "./errors.js";
import { partialEndNote } from "./partial-read.js";
import { CONTINUED_NOTE, pageLabelsOf, piecesIn, placeOfStart } from "./result-places.js";
import { numberLines, scanSource, type DocumentSource } from "./search.js";
import { plural, sliceWhole } from "./text.js";
import { olderTextNote } from "./text-versions.js";
import { documentId, integer } from "./tool-args.js";
import { TOOL_NAMES } from "./tool-names.js";
import type { DocumentMeta, ToolCallLimits, ToolDeclaration, ToolResult } from "./types.js";
import type { Units } from "./units.js";

/** The lines a `read_document` call reads when it names no end, and the most it may ask for. */
export const DEFAULT_READ_LINES = 200;
export const MAX_READ_LINES = 600;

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
async function pastTheEnd(document: DocumentSource, start: number, signal: AbortSignal | undefined): Promise<Error> {
  const total = document.lineCount;
  const refusal = `start_line ${start} is past the end of the file, which has ${total} ${plural(total, "line")}.`;
  if (document.meta.format !== "xlsx") return new Error(refusal);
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
  if (withRows.length === 0) return new Error(refusal);
  const found = withRows.filter((sheet) => sheet.asked !== undefined);
  const where = found.length === 0
    ? `no sheet has a Row ${start}.`
    : `Row ${start} is ${found.slice(0, MOST_SHEETS_NAMED).map((sheet) => `on line ${sheet.asked} (sheet ${JSON.stringify(sheet.name)})`).join(", and ")}${found.length > MOST_SHEETS_NAMED ? `, and in ${found.length - MOST_SHEETS_NAMED} more sheets` : ""}.`;
  const ranges = withRows.slice(0, MOST_SHEETS_NAMED).map((sheet) => `sheet ${JSON.stringify(sheet.name)}, ${span("row", ...sheet.rows!)} on ${span("line", ...sheet.lines!)}`).join("; ");
  const more = withRows.length > MOST_SHEETS_NAMED ? `; and ${withRows.length - MOST_SHEETS_NAMED} more sheets` : "";
  return new DocumentTextError(`${refusal} A line of a workbook is not its row: ${where} Its sheets: ${ranges}${more}.`, refusal);
}

/** The lines a `read_document` call asks for, as its handler reads them, before the end of the file is known. */
export function requestedLines(args: Record<string, unknown>): [number, number] {
  const start = integer(args.start_line, 1, 1, Number.MAX_SAFE_INTEGER);
  return [start, integer(args.end_line, start + DEFAULT_READ_LINES - 1, start, start + MAX_READ_LINES - 1)];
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
  /** The question's prompt units (src/units.ts): u3 gives the locator fields of a read (0.99.16). */
  units: Units;
};

/** A `read_document` call. `signal` is the call's. */
export async function readDocument(tool: ReadTool, args: Record<string, unknown>, limits: ToolCallLimits, signal: AbortSignal | undefined): Promise<ToolResult> {
  const limit = tool.limitOf(limits);
  const document = await tool.documentFor(args, signal);
  const total = document.lineCount;
  // A start past the last line is refused, as search_document refuses a from_line past it
  // (since 0.99.13): clamped, it read the last line, of another sheet in a workbook, with no error.
  const [asked] = requestedLines(args);
  if (asked > total && total > 0) throw await pastTheEnd(document, asked, signal);
  const start = integer(args.start_line, 1, 1, total);
  const end = integer(args.end_line, start + DEFAULT_READ_LINES - 1, start, Math.min(total, start + MAX_READ_LINES - 1));
  // One read for the range asked; trimming to the size limit works on what was read.
  const read = await document.readLines(start, end);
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
  let body = numberLines(read, start);
  // The limit is on the result as it is sent, as JSON: quotes, tabs and line breaks each take two characters there.
  const fits = (text: string) => JSON.stringify(text).length <= room;
  while (!fits(body) && to > start) {
    to = start + Math.max(0, Math.floor((to - start) * 0.7));
    body = numberLines(read.slice(0, to - start + 1), start);
  }
  const pages = tool.viewable.has(document.meta.id) || (u3 && document.meta.format === "pdf") ? document.pagesOfLines(start, to) : undefined;
  const labels = u3 ? pageLabelsOf(document.meta, pages) : undefined;
  const pieces = splitPieces.filter((line) => line <= to);
  const cut = !fits(body);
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
    ...(to < total ? { next_start_line: to + 1 } : { note: partialEndNote(document.meta) ?? "End of file." }),
    // Read from the text an older version of the library wrote (decision 10, since 0.99.15).
    ...olderNote(document.meta),
  };
  // Cut short of the range asked by the size limit: the way to all of the file, when there is
  // one. Left out when it would take the result past its cap.
  const hint = to < end ? tool.wholeFileHint(document, start, to - start + 1, cut, limits) : undefined;
  if (!hint) return result;
  const hinted = { ...result, whole_file: hint };
  return JSON.stringify(hinted).length <= limit ? hinted : result;
}
