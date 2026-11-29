// The rows a keyword search's passage marks (U6, decision 81, new in 0.99.16): a keyword passage
// over a table is a block of about 40 rows, and Flash-Lite took an amount four rows up. Each passage
// of a file that holds a table says which of its rows hold the query, as `rows_with_terms`: a
// workbook's as its sheet and Excel row, any other file's as line numbers (a CSV line is its row).
// The passage's text is not changed.
import { holdsTable } from "./plan.js";
import { linesWithTerms } from "./search.js";
import { SHEET_HEADING } from "./table-rows.js";
import type { DocumentMeta } from "./types.js";

/** A row of a workbook: its sheet's name, when it is known, and its row in Excel. */
export type SheetRow = { sheet?: string; row: number };

/** The start of a row line of a workbook, as stored ("Row 7: | … |", "Row 8 (hidden): …"), whole or the first piece of a split one. */
const ROW_LINE = /^Row (\d+)(?: \(hidden\))?: /;
/** The label before a workbook row's cells ("Row 7: ", "Row 8 (hidden): "): no text of the file, so never a hit (since 0.99.16's review). */
const ROW_LABEL = /^Row \d+(?: \((?:hidden|continued)\))?: /;
/** A sheet heading of a workbook's outline ("Sheet 2: Sales", the heading without its "## "). */
const OUTLINE_SHEET = /^Sheet \d+: (.*?)(?: \(hidden sheet\))?$/;

/**
 * The rows of a passage (its `lines`, the first of them line `firstLine`, of the document `meta`)
 * that hold the query (`linesWithTerms`). For a workbook, each row once, with its sheet: the sheet
 * of the heading above it, in the passage or in the document's outline. A line of a workbook that is
 * no row (a heading, `Columns:`, a note) is left out; so is a piece of a split row, whose row line
 * holds the start of it. Undefined when no row holds them. A workbook row's label is not searched,
 * and the column names of the document's table profile tell its headers and column names apart.
 */
export function rowsWithTerms(query: string, lines: readonly string[], firstLine: number, meta: Pick<DocumentMeta, "format" | "outline"> & { tableProfile?: DocumentMeta["tableProfile"] }): number[] | SheetRow[] | undefined {
  const tables = Array.isArray(meta.tableProfile?.tables) ? meta.tableProfile.tables : [];
  const columns = tables.map((table) => (Array.isArray(table?.columns) ? table.columns.flatMap((column) => (typeof column?.name === "string" ? [column.name] : [])) : []));
  const searched = meta.format === "xlsx" ? lines.map((line) => line.replace(ROW_LABEL, "")) : lines;
  const found = linesWithTerms(query, searched, firstLine, columns);
  if (found.length === 0) return undefined;
  if (meta.format !== "xlsx") return found;
  // The sheet each line of the passage is in: the outline's heading above the passage, then those in it.
  const outline = Array.isArray(meta.outline) ? meta.outline : [];
  let sheet: string | undefined;
  for (const entry of outline) {
    if (entry.line > firstLine) break;
    const named = OUTLINE_SHEET.exec(entry.title);
    if (named) sheet = named[1];
  }
  const sheets: Array<string | undefined> = lines.map((line) => {
    const heading = SHEET_HEADING.exec(line);
    if (heading) sheet = heading[2];
    return sheet;
  });
  const rows: SheetRow[] = [];
  for (const line of found) {
    const start = ROW_LINE.exec(lines[line - firstLine]!);
    if (!start) continue;
    const row = Number(start[1]);
    const name = sheets[line - firstLine];
    if (!rows.some((kept) => kept.row === row && kept.sheet === name)) rows.push({ ...(name !== undefined ? { sheet: name } : {}), row });
  }
  return rows.length > 0 ? rows : undefined;
}

/**
 * `rows_with_terms` of a passage (`rowsWithTerms`) of a document that holds a table (`holdsTable`),
 * or nothing: for a file of prose or a log, or when no row holds the query.
 */
export function rowsWithTermsField(query: string, lines: readonly string[], firstLine: number, meta: Pick<DocumentMeta, "format" | "outline" | "hasTable"> & { tableProfile?: DocumentMeta["tableProfile"] }): { rows_with_terms?: number[] | SheetRow[] } {
  if (!holdsTable(meta)) return {};
  const rows = rowsWithTerms(query, lines, firstLine, meta);
  return rows ? { rows_with_terms: rows } : {};
}
