// The locator fields of tool results (CIT-12, unit u3): where a hit, a read or a keyword passage
// is in the file as a person finds it there. A workbook hit's row, the section a read or passage
// starts in and the header rows of the table it is in, a PDF page's printed label, the lines that
// continue a line split at 2,000 characters (HL2), and the rows of the lines `aggregate_table`
// lists. Each is given only when it is certain, by the rules of src/locators.ts: never from the
// line before, a nearby heading or a default. New in 0.99.16.
import type { AggregateResult } from "./aggregate.js";
import { CSV_LINE_START, csvQuoteAfter, KNOWN_TEXT_VERSIONS, pageLabelsKnownThrough } from "./locators.js";
import { scanSource, type DocumentSource } from "./search.js";
import { csvSeparatorOf, locationsOf } from "./search-sections.js";
import type { DocumentMeta } from "./types.js";

/** A workbook row line, as src/locators.ts reads it: "Row 7: |", "Row 7 (hidden): |", the start of a split row too. */
const ROW_LINE = /^Row (\d+)(?: \(hidden\))?: \|/;

/** Whether the version of a document's text is one the locators know. */
const knownText = (meta: DocumentMeta): boolean => (typeof meta.textVersion === "number" ? meta.textVersion : 1) <= (KNOWN_TEXT_VERSIONS[meta.format] ?? 1);

/** The lines that continue a line split at 2,000 characters, when ingest recorded all of them; undefined when that is not known. */
function splitsOf(meta: DocumentMeta): ReadonlySet<number> | undefined {
  if (!(typeof meta.wrappedLines === "number" && meta.wrappedLines > 0)) return new Set();
  return Array.isArray(meta.lineSplits) ? new Set(meta.lineSplits.filter((line) => Number.isSafeInteger(line) && line > 1)) : undefined;
}

/**
 * The line where the line `line` starts, when `line` is a piece that continues a line split at
 * 2,000 characters; undefined when it is no piece, or when that is not known.
 */
export function startOfPiece(meta: DocumentMeta, line: number): number | undefined {
  const splits = splitsOf(meta);
  if (!splits?.has(line)) return undefined;
  let start = line;
  while (splits.has(start) && start > 1) start--;
  return start;
}

/** The lines from `from` to `to` that continue a line split at 2,000 characters, in order: empty when there are none, or when that is not known. */
export function piecesIn(meta: DocumentMeta, from: number, to: number): number[] {
  const splits = splitsOf(meta);
  if (!splits || splits.size === 0) return [];
  return [...splits].filter((line) => line >= from && line <= to).sort((one, other) => one - other);
}

/** What a result with continued lines adds once, to say what they are. */
export const CONTINUED_NOTE = "Each of continued_lines is the rest of the line above it: a line longer than 2,000 characters is shown in pieces.";

/** The label printed on a PDF's page, where it is not the page's number (`DocumentMeta.pageLabels`). */
export function pageLabelOf(meta: DocumentMeta, page: number | undefined): string | undefined {
  if (page === undefined || !Array.isArray(meta.pageLabels)) return undefined;
  const found = meta.pageLabels.find((entry) => Array.isArray(entry) && entry[0] === page);
  return found && typeof found[1] === "string" ? found[1] : undefined;
}

/**
 * The labels of the pages "4" or "3-5", where either end has one: "iv", "iii–v", "ii–3". Undefined
 * when neither has one, or when an end is past the pages whose labels were kept (`MAX_PAGE_LABELS`):
 * its label is not known, and is never taken as its number.
 */
export function pageLabelsOf(meta: DocumentMeta, pages: string | undefined): string | undefined {
  const range = pages ? /^(\d+)(?:-(\d+))?$/.exec(pages) : null;
  if (!range) return undefined;
  const from = Number(range[1]);
  const to = range[2] === undefined ? from : Number(range[2]);
  if (Math.max(from, to) > pageLabelsKnownThrough(meta.pageLabels)) return undefined;
  const first = pageLabelOf(meta, from);
  const last = pageLabelOf(meta, to);
  if (first === undefined && last === undefined) return undefined;
  return to === from ? first : `${first ?? from}–${last ?? to}`;
}

/**
 * The Excel row of each workbook line of `lines`, read from the stored text: a row line's own
 * "Row R:", a piece of a split row the row it continues. A line that is no row, or whose row is not
 * certain (a piece, when the pieces are not recorded; text of a newer extractor), has none.
 * `known` holds the text of lines already in hand (a hit's own), which are then not read again,
 * unless that text does not start with the row (a hit in a long line shows the text around its match).
 */
export async function workbookRowsOf(document: DocumentSource, lines: readonly number[], known: ReadonlyMap<number, string> = new Map()): Promise<Map<number, number>> {
  const rows = new Map<number, number>();
  const { meta } = document;
  if (meta.format !== "xlsx" || !knownText(meta)) return rows;
  const splits = splitsOf(meta);
  for (const line of [...new Set(lines)].sort((one, other) => one - other)) {
    if (!(Number.isSafeInteger(line) && line >= 1 && line <= document.lineCount)) continue;
    // A piece is read by the line it continues, never by its own text: a cell can start with "Row 3: |".
    let start = line;
    if (splits?.has(line)) start = startOfPiece(meta, line) ?? line;
    else if (!splits && line > 1) {
      // Pieces not recorded: a line is a row by its text only when the line above ends a row, as a piece could start like one.
      const [above] = await document.readLines(line - 1, line - 1);
      if (above !== undefined && ROW_LINE.test(above) && !above.trimEnd().endsWith("|")) continue;
    }
    // A hit's own text is taken only when it shows the row: a long line's hit text is clipped around the match.
    const held = known.get(start);
    const text = held !== undefined && ROW_LINE.test(held) ? held : (await document.readLines(start, start))[0];
    const row = text === undefined ? null : ROW_LINE.exec(text);
    if (row) rows.set(line, Number(row[1]));
  }
  return rows;
}

/**
 * The row of each line of `lines` of a CSV file as a spreadsheet counts them (src/locators.ts's
 * rule): a line outside a quoted field starts a row, a blank line too; a quoted line break and the
 * piece of a split line do not. A quote opens a field only at its start (`csvQuoteAfter`): an inch
 * mark inside a field opens nothing. Read in one pass over the file. Empty when no row is certain: the
 * file ends inside a quote, its split lines are not recorded, or a newer extractor wrote its text.
 */
export async function csvRowsOf(document: DocumentSource, lines: readonly number[], signal?: AbortSignal): Promise<Map<number, number>> {
  const rows = new Map<number, number>();
  const { meta } = document;
  const splits = splitsOf(meta);
  if (meta.format !== "csv" || !knownText(meta) || !splits || lines.length === 0) return rows;
  const wanted = new Set(lines);
  const found = new Map<number, number>();
  const separator = await csvSeparatorOf(document);
  let state = CSV_LINE_START;
  let row = 0;
  await scanSource(document, (chunk) => {
    const count = chunk.lines.lineCount;
    for (let local = 1; local <= count; local++) {
      const line = chunk.firstLine + local - 1;
      if (line > document.lineCount) return true;
      const text = chunk.lines.line(local);
      const piece = splits.has(line);
      if (!state.quoted && !piece) row++;
      // A line inside a record (a quoted line break, a piece) is in the row of the record.
      if (wanted.has(line)) found.set(line, row);
      state = csvQuoteAfter(text, separator, state.quoted || piece ? state : CSV_LINE_START, splits.has(line + 1));
    }
    return false;
  }, signal);
  // A file that ends inside a quote was not read as a CSV parser reads it: no row is certain.
  return state.quoted ? rows : found;
}

/** The fields a read or a keyword passage from line `from` gains: the section it starts in, and the header rows above it of the table it starts in. */
export async function placeOfStart(document: DocumentSource, from: number, firstText: string | undefined, signal?: AbortSignal): Promise<{ section?: string; headers: Array<{ line: number; text: string }> }> {
  const where = await locationsOf(document, [{ line: from, text: firstText ?? "" }], signal);
  const section = where.section(from);
  return { ...(section ? { section } : {}), headers: where.headers.filter((header) => header.line < from) };
}

/**
 * The rows of the lines an `aggregate_table` result lists (its header, each group's first rows and
 * the rows of its minimums and maximums, total rows, top rows), in a workbook or a CSV file; empty
 * for any other table, and for a line whose row is not certain.
 */
export async function aggregateRows(document: DocumentSource, result: AggregateResult, signal?: AbortSignal): Promise<Map<number, number>> {
  const format = document.meta.format;
  if (format !== "xlsx" && format !== "csv") return new Map();
  const lines = [
    result.headerLine,
    ...result.groups.flatMap((group) => [...group.lines, ...Object.values(group.extremes ?? {}).flat()]),
    ...(result.totals?.totals?.rows ?? []).map((row) => row.line),
    ...(result.totals?.possible?.rows ?? []).map((row) => row.line),
    ...(result.totals?.printed ?? []).map((check) => check.line),
    ...(result.top?.rows ?? []).map((row) => row.line),
  ].filter((line) => Number.isSafeInteger(line) && line > 0);
  return format === "xlsx" ? workbookRowsOf(document, lines) : csvRowsOf(document, lines, signal);
}
