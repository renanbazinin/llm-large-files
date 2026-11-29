// Where the hits of a search sit (SEARCH-SECTION, new in 0.99.15): the section of each hit and the
// header rows of the tables they are rows of. Moved out of src/tools.ts. Until 0.99.14 the section
// came from the outline, which holds at most 400 headings, sampled evenly past that: a hit in sheet
// 9 of a workbook of 450 sheets was labelled sheet 8. And a table's "header" was its first row, a
// title row as often as not. Now the sections come from a list known to be complete, and the header
// from the rule `aggregate_table` decides it by; each is left out when it is not known.
import { MAX_OUTLINE_ENTRIES } from "./analyze.js";
import { scanSource, type DocumentSource, type LineMatch } from "./search.js";
import { csvSeparator, filledCells, hasNumber, pipeCells, SEPARATOR_ROW, sheetRowOf, splitCsvLine, tableKindOf, type TableKind } from "./table-rows.js";
import { sliceWhole } from "./text.js";
import type { DocumentMeta, OutlineEntry } from "./types.js";
import { SHEET_HEADING_START } from "./workbook-lines.js";

/** The most tables whose header rows one search result gives. */
const MAX_TABLE_HEADERS = 5;
/** Lines read at a time above a row of a `| cell |` table, to find the table's first row; and the most read in all. */
const HEADER_SEARCH_LINES = 500;
const MAX_HEADER_LOOKBACK = 20_000;
/** A section's title is given up to this many characters. */
const MAX_SECTION = 80;
/** The rows of a table held to decide its header, as `aggregate_table` holds them. */
const HEADER_ROWS_HELD = 20;
/** A header row is shown up to this many characters. */
const MAX_HEADER_TEXT = 400;

/** A row of a table, as the header is decided from it: its cells and its line. */
export type HeaderRow = { cells: string[]; line: number };

/**
 * The header rows of a table, from its first rows (up to 20), by the rule of `aggregate_table`
 * (`decideHeader` in src/aggregate.ts, with no `header_rows` given): a first row with one value
 * over a row of more is a title, and left out; a CSV file has one header row; a sheet or a
 * `| cell |` table has as header the rows above its first row with a number, up to 3, and none
 * when its first row has a number. Empty when the table has no header. A test holds this rule to
 * aggregate's (test/search-sections.test.ts): change both together.
 */
export function headerRowsOf(rows: readonly HeaderRow[], kind: TableKind): HeaderRow[] {
  return headerSplit(rows, kind).header;
}

/** `headerRowsOf`, and the index of the first row of data among `rows`: past the header, and past a title row above it. */
export function headerSplit(rows: readonly HeaderRow[], kind: TableKind): { header: HeaderRow[]; dataFrom: number } {
  let start = 0;
  if (rows.length > 1 && filledCells(rows[0]!.cells) === 1 && filledCells(rows[1]!.cells) > 1) start = 1;
  let count: number;
  if (kind === "csv") {
    count = 1;
  } else {
    const firstData = rows.findIndex((row, index) => index >= start && hasNumber(row.cells, index === start));
    count = firstData === -1 ? 1 : Math.min(3, firstData - start);
  }
  count = Math.max(0, Math.min(count, rows.length - start));
  return { header: rows.slice(start, start + count), dataFrom: start + count };
}

/** A heading of a workbook's sheet or a deck's slide, as the extractors write them. */
const PART_HEADINGS = {
  xlsx: { marker: "## Sheet ", pattern: SHEET_HEADING_START, word: "Sheet" },
  pptx: { marker: "## Slide ", pattern: /^## Slide (\d+)(?:\s|$)/, word: "Slide" },
} as const;

/** A workbook's or deck's outline lists exactly `meta.pages` sheets or slides, numbered 1 to N (as `outlineNumbersParts` in src/locators.ts checks). */
function outlineListsParts(meta: DocumentMeta, word: string): boolean {
  if (typeof meta.pages !== "number" || meta.outline.length !== meta.pages) return false;
  return meta.outline.every((entry, index) => new RegExp(`^${word} ${index + 1}(?::|$| )`).test(entry.title));
}

/**
 * The headings of a workbook's sheets or a deck's slides up to `lastLine`, from the stored text:
 * "## Sheet N: …" lines that count up from 1, each first or after a blank line, and not the piece
 * of a line split at 2,000 characters (`DocumentMeta.lineSplits`), as src/locators.ts reads them.
 * Reads the text up to `lastLine` only.
 */
async function partHeadings(document: DocumentSource, lastLine: number, format: "xlsx" | "pptx", signal?: AbortSignal): Promise<OutlineEntry[]> {
  const { marker, pattern } = PART_HEADINGS[format];
  const splits = new Set(Array.isArray(document.meta.lineSplits) ? document.meta.lineSplits : []);
  const found: OutlineEntry[] = [];
  let before = "";
  await scanSource(document, (chunk) => {
    const { text, lines, firstLine } = chunk;
    for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + marker.length)) {
      if (at > 0 && text[at - 1] !== "\n") continue;
      const local = lines.lineAt(at);
      const line = firstLine + local - 1;
      if (line > lastLine) return true;
      const heading = lines.line(local);
      const match = pattern.exec(heading);
      const previous = local > 1 ? lines.line(local - 1) : before;
      if (!match || Number(match[1]) !== found.length + 1 || (line > 1 && previous !== "") || splits.has(line)) continue;
      found.push({ line, level: 2, title: heading.slice(3) });
    }
    before = lines.line(lines.lineCount);
    return firstLine + lines.lineCount - 1 >= lastLine;
  }, signal);
  return found;
}

/**
 * The sections a hit can be placed in, up to `lastLine`, or undefined when they are not known:
 * - a workbook's sheets or a deck's slides: from the outline when it lists every one of them, else
 *   from the stored text;
 * - the headings of any other document: from the outline, when it holds fewer than the 400 it keeps
 *   at most (past that it was sampled, and a hit could be placed under the wrong heading);
 * - none for a log, a JSON or a CSV file.
 */
async function sectionsOf(document: DocumentSource, lastLine: number, signal?: AbortSignal): Promise<OutlineEntry[] | undefined> {
  const { meta } = document;
  // A store of your own may give metadata without an outline.
  if (meta.format === "log" || meta.format === "json" || meta.format === "csv" || !Array.isArray(meta.outline)) return [];
  if (meta.format === "xlsx" || meta.format === "pptx") {
    if (outlineListsParts(meta, PART_HEADINGS[meta.format].word)) return meta.outline;
    if (meta.format === "xlsx" || meta.outline.length >= MAX_OUTLINE_ENTRIES) return partHeadings(document, lastLine, meta.format, signal);
    return meta.outline;
  }
  return meta.outline.length < MAX_OUTLINE_ENTRIES ? meta.outline : undefined;
}

/** The entry of `entries` (by line, in order) at or above `line`, or undefined. */
function entryAbove<T extends { line: number }>(entries: readonly T[], line: number): T | undefined {
  let low = 0;
  let high = entries.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (entries[middle]!.line <= line) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found === -1 ? undefined : entries[found];
}

const isPipeRow = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length > 1 && trimmed.startsWith("|") && trimmed.endsWith("|");
};

/** The first rows of a CSV file, as `aggregate_table` reads them: its separator from its first 20 lines that are not blank, a quoted field across lines. */
async function csvFirstRows(document: DocumentSource, count: number): Promise<HeaderRow[]> {
  const lines = await document.readLines(1, 200);
  const separator = csvSeparator(lines.filter((line) => line.trim()).slice(0, 20));
  const rows: HeaderRow[] = [];
  let open: { fields: string[]; field: string; line: number } | undefined;
  for (let index = 0; index < lines.length && rows.length < count; index++) {
    const text = lines[index]!;
    if (!open && !text.trim()) continue;
    const split = splitCsvLine(text, separator, open);
    if (split.open) {
      open = { fields: split.fields, field: split.field, line: open?.line ?? index + 1 };
      continue;
    }
    rows.push({ cells: split.fields, line: open?.line ?? index + 1 });
    open = undefined;
  }
  return rows;
}

/** The separator of a CSV file, as `aggregate_table` finds it: from its first 20 lines that are not blank. */
export async function csvSeparatorOf(document: DocumentSource): Promise<string> {
  const lines = await document.readLines(1, 200);
  return csvSeparator(lines.filter((line) => line.trim()).slice(0, 20));
}

/** The rows of a `| cell |` table from its first row on, up to 20, the separator rows of Markdown skipped. */
async function pipeFirstRows(document: DocumentSource, first: number): Promise<HeaderRow[]> {
  const lines = await document.readLines(first, first + HEADER_ROWS_HELD * 2);
  const rows: HeaderRow[] = [];
  for (let index = 0; index < lines.length && rows.length < HEADER_ROWS_HELD; index++) {
    const text = lines[index]!;
    if (!isPipeRow(text)) break;
    if (SEPARATOR_ROW.test(text.trim())) continue;
    rows.push({ cells: pipeCells(text), line: first + index });
  }
  return rows;
}

/** The rows of a sheet below its heading, up to 20: "Row N:" lines, hidden ones too, to the first line that is no row. */
async function sheetFirstRows(document: DocumentSource, heading: number): Promise<HeaderRow[]> {
  const lines = await document.readLines(heading + 1, heading + 2 + HEADER_ROWS_HELD);
  const rows: HeaderRow[] = [];
  for (let index = 0; index < lines.length && rows.length < HEADER_ROWS_HELD; index++) {
    const row = sheetRowOf(lines[index]!);
    if (row) rows.push({ cells: pipeCells(row.cells), line: heading + 1 + index });
    else if (rows.length > 0) break;
  }
  return rows;
}

/** Where each match sits: see `locationsOf`. */
export type Locations = { section(line: number): string | undefined; headers: Array<{ line: number; text: string }> };

/**
 * Where the matches of a search sit, so a hit can be understood without another read:
 * - `section(line)`: the heading above a line ("2.1 Rent", "Sheet 2: Sales"), from a list of
 *   sections known to be complete (`sectionsOf`), or undefined when it is not known;
 * - `headers`: the header rows of each table a match is a row of, as `aggregate_table` decides them
 *   (`headerRowsOf`): of a CSV file, of a sheet of a workbook, of a `| cell |` table elsewhere. A
 *   table with no header (its first row holds numbers) gives none, and a title row above a header
 *   is not one. A row of `Row 812: | 4,200 |` means little without its header.
 */
export async function locationsOf(document: DocumentSource, matches: LineMatch[], signal?: AbortSignal): Promise<Locations> {
  const { meta } = document;
  const lastLine = matches.reduce((most, match) => Math.max(most, match.line), 0);
  const sections = matches.length > 0 ? await sectionsOf(document, lastLine, signal) : [];
  const section = (line: number): string | undefined => {
    const found = sections ? entryAbove(sections, line) : undefined;
    return found ? sliceWhole(found.title, MAX_SECTION) : undefined;
  };
  const headers = new Map<number, string>();
  const add = async (rows: HeaderRow[], match: number) => {
    if (rows.length === 0 || match <= rows.at(-1)!.line) return;
    for (const row of rows) {
      if (headers.has(row.line) || headers.size >= MAX_TABLE_HEADERS) continue;
      const [text] = await document.readLines(row.line, row.line);
      if (text !== undefined && text.trim()) headers.set(row.line, text.length > MAX_HEADER_TEXT ? `${sliceWhole(text, MAX_HEADER_TEXT)}…` : text);
    }
  };
  if (matches.length > 0) {
    const kind = tableKindOf(meta.format);
    if (kind === "csv") {
      await add(headerRowsOf(await csvFirstRows(document, 2), "csv"), lastLine);
    } else if (kind === "sheets") {
      const sheets = (sections ?? []).filter((entry) => entry.title.startsWith("Sheet "));
      // The header of each sheet, read once; a match on the header itself gives none.
      const decided = new Map<number, HeaderRow[]>();
      for (const match of matches) {
        const sheet = entryAbove(sheets, match.line);
        if (!sheet || headers.size >= MAX_TABLE_HEADERS) continue;
        let rows = decided.get(sheet.line);
        if (!rows) decided.set(sheet.line, (rows = headerRowsOf(await sheetFirstRows(document, sheet.line), "sheets")));
        await add(rows, match.line);
      }
    } else {
      await pipeHeaders(document, matches, add);
    }
  }
  return { section: sections && sections.length > 0 ? section : () => undefined, headers: [...headers].map(([line, text]) => ({ line, text })) };
}

/** The header rows of each `| cell |` table a match is a row of: the table's first row is found by going up from the match. */
async function pipeHeaders(document: DocumentSource, matches: LineMatch[], add: (rows: HeaderRow[], match: number) => Promise<void>): Promise<void> {
  const seen = new Set<number>();
  // The table found last: its first row, and its last line known to be a row. A later match in
  // the same table is known by the rows between, read once, not by another look up the table.
  let known: { first: number; end: number } | undefined;
  for (const match of matches) {
    if (!isPipeRow(match.text) || seen.size >= MAX_TABLE_HEADERS) continue;
    if (known && match.line >= known.first && match.line <= known.end) continue;
    if (known && match.line > known.end && match.line - known.end <= HEADER_SEARCH_LINES) {
      const between = await document.readLines(known.end + 1, match.line);
      if (between.every(isPipeRow)) {
        known.end = match.line;
        continue;
      }
    }
    // Up the table a block at a time, to the first line that is not a row, or the file's start.
    let line: number | undefined = match.line;
    for (let looked = 0; ; ) {
      const from: number = Math.max(1, line - HEADER_SEARCH_LINES);
      const above = await document.readLines(from, line - 1);
      let first = above.length;
      while (first > 0 && isPipeRow(above[first - 1]!)) first--;
      if (first > 0 || from === 1) {
        line = from + first;
        break;
      }
      line = from;
      looked += above.length;
      // A table longer than this: its first row is not looked for.
      if (looked >= MAX_HEADER_LOOKBACK) {
        line = undefined;
        break;
      }
    }
    if (line === undefined) continue;
    known = { first: line, end: match.line };
    if (line === match.line || seen.has(line)) continue;
    seen.add(line);
    await add(headerRowsOf(await pipeFirstRows(document, line), "pipes"), match.line);
  }
}
