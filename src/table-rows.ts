// The rows of a table, as `aggregate_table` reads them from the stored text: which table is which
// (a CSV file, the sheets of a workbook, the `| cell |` tables of other documents), which one was
// asked for, and the cells of each of its rows with their line. Split out of src/aggregate.ts in
// 0.99.15 with no change of behavior. The hooks the 0.99.15 areas fill:
// - `LineJoiner`: the pieces of a line split at 2,000 characters (`DocumentMeta.lineSplits`) joined
//   back into one line before it is read (TOOLS-13);
// - `TableJoins` (src/table-joins.ts): the lines between two parts of a PDF table joined across
//   pages, skipped so that the table goes on (TOOLS-7);
// - `chooseTable`: the sheet or table a request names (TOOLS-4);
// - `TableRow.hidden`: a workbook row the extractor marks "Row N (hidden):" (TXT-5).
import type { DocumentMeta } from "./types.js";
import { scanSource, type DocumentSource } from "./search.js";
import { parseNumber, valueKey } from "./table-numbers.js";
import type { TableJoins } from "./table-joins.js";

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

/** A sheet's heading, as src/xlsx.ts writes it: `## Sheet 2: Sales`, with " (hidden sheet)" after a hidden one. */
export const SHEET_HEADING = /^## Sheet (\d+): (.*?)(?: \(hidden sheet\))?$/;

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
 * holds. The hook of TOOLS-4 (a sheet chosen by its exact name first).
 */
export function chooseTable(wanted: string | number | undefined, number: number, title: string): boolean {
  if (wanted === undefined || wanted === "") return number === 1;
  const given = String(wanted).trim();
  if (/^\d+$/.test(given)) return Number(given) === number;
  const name = valueKey(given.replace(/^sheet\s*\d*\s*:?\s*/i, ""));
  return valueKey(title) === name || valueKey(title).includes(name) && name.length >= 3;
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

/**
 * The lines of a document as the table reader reads them. The hook of TOOLS-13: a line split at
 * 2,000 characters (`DocumentMeta.lineSplits` names its pieces after the first) is to be given to
 * the reader once, joined, at the line it starts on. Today each stored line is given as it is, as
 * 0.99.14 read them: the first piece of a split workbook row is no row, and the row is left out.
 * New in 0.99.15.
 */
export class LineJoiner {
  constructor(readonly meta: DocumentMeta) {}

  /** Takes the stored line `line`, and gives `read` the lines it completes. */
  push(text: string, line: number, read: (text: string, line: number) => void): void {
    read(text, line);
  }

  /** At the end of the text: gives `read` a line still held. Nothing today. */
  flush(_read: (text: string, line: number) => void): void {}

  /** What the result says of the rows read: split rows joined, or left out past the cap. Nothing today. */
  report(): RowsReport | undefined {
    return undefined;
  }
}

/**
 * What the result says of the rows of the table read, past the counts: split rows joined (TOOLS-13),
 * hidden rows among those matched (`without_hidden_rows`, TXT-5). Empty today; `rowsResultFields`
 * turns it into fields of the tool's result, with what `DocumentMeta.partial` says of a file read
 * in part (TXT-6).
 */
export interface RowsReport {}

/** The fields of the tool's result that say how the rows were read, and what of the file was not read. None today. */
export function rowsResultFields(_report: RowsReport | undefined, _meta: DocumentMeta): Record<string, unknown> {
  return {};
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

/**
 * Reads the stored text of a document once, line by line, and gives `sink` the rows of the table
 * `wanted` names (`chooseTable`); every table is gone through, to count them. A CSV file's
 * separator is found from its first 20 lines that are not blank, and a quoted field may hold line
 * breaks, up to `MAX_RECORD_LINES` lines a record.
 */
export async function readTableRows(source: DocumentSource, wanted: string | number | undefined, sink: RowSink, hooks: { joins?: TableJoins | undefined; elsewhere?: ((text: string) => void) | undefined } = {}, signal?: AbortSignal): Promise<TablesRead> {
  const kind = tableKindOf(source.meta.format);
  const joins = hooks.joins;
  /** The rows of the tables not chosen, as text: what the rest of the file proves about dates (TOOLS-2). */
  const elsewhere = hooks.elsewhere;
  let tableNumber = 0;
  let chosenTitle = "";
  let chosen = false;
  /** Pipe tables: whether the lines read are rows of a table (a new table starts after other lines). */
  let inPipeTable = false;
  // CSV: the separator, the first lines read to find it, and a record that spans lines.
  let separator: string | undefined;
  const firstLines: Array<{ line: number; text: string }> = [];
  let open: { fields: string[]; field: string; line: number; lines: number } | undefined;

  const endTable = () => {
    if (chosen) sink.end();
  };

  const pipeLine = (text: string, line: number) => {
    const trimmed = text.trim();
    const isRow = trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 1;
    if (!isRow) {
      // A line between two parts of a table joined across pages: the table goes on (TOOLS-7).
      if (inPipeTable && joins?.bridges(line)) return;
      endTable();
      inPipeTable = false;
      chosen = false;
      return;
    }
    if (!inPipeTable) {
      inPipeTable = true;
      tableNumber++;
      chosen = sink.open() && chooseTable(wanted, tableNumber, `table ${tableNumber}`);
      if (chosen) chosenTitle = `table ${tableNumber}`;
    }
    if (!chosen) {
      elsewhere?.(trimmed);
      return;
    }
    if (SEPARATOR_ROW.test(trimmed)) return;
    sink.row({ cells: pipeCells(trimmed), line });
  };

  const sheetLine = (text: string, line: number) => {
    const sheet = SHEET_HEADING.exec(text);
    if (sheet) {
      endTable();
      tableNumber = Number(sheet[1]);
      const title = `Sheet ${tableNumber}: ${sheet[2]}`;
      chosen = sink.open() && chooseTable(wanted, tableNumber, sheet[2]!);
      if (chosen) chosenTitle = title;
      return;
    }
    if (!chosen) {
      if (elsewhere && text.startsWith("Row ")) elsewhere(text);
      return;
    }
    const row = sheetRowOf(text);
    if (row) sink.row({ cells: pipeCells(row.cells), line, sheetRow: row.row, ...(row.hidden ? { hidden: true } : {}) });
  };

  const readCsv = (text: string, line: number) => {
    if (open) {
      const split = splitCsvLine(text, separator!, open);
      if (split.open && open.lines < MAX_RECORD_LINES) {
        open = { fields: split.fields, field: split.field, line: open.line, lines: open.lines + 1 };
        return;
      }
      const started = open.line;
      open = undefined;
      sink.row({ cells: split.fields, line: started });
      return;
    }
    if (!text.trim()) return;
    const split = splitCsvLine(text, separator!);
    if (split.open) {
      open = { fields: split.fields, field: split.field, line, lines: 1 };
      return;
    }
    sink.row({ cells: split.fields, line });
  };
  const startCsv = () => {
    separator = csvSeparator(firstLines.map((entry) => entry.text));
    tableNumber = 1;
    chosenTitle = "the CSV file";
    chosen = true;
    for (const entry of firstLines.splice(0)) readCsv(entry.text, entry.line);
  };
  const csvLine = (text: string, line: number) => {
    if (separator === undefined) {
      if (text.trim()) firstLines.push({ line, text });
      if (firstLines.length < 20) return;
      startCsv();
      return;
    }
    readCsv(text, line);
  };

  const feedLine = kind === "csv" ? csvLine : kind === "sheets" ? sheetLine : pipeLine;
  const joiner = new LineJoiner(source.meta);
  await scanSource(source, (chunk) => {
    const count = chunk.lines.lineCount;
    for (let local = 1; local <= count; local++) joiner.push(chunk.lines.line(local), chunk.firstLine + local - 1, feedLine);
  }, signal);
  joiner.flush(feedLine);
  if (kind === "csv" && separator === undefined && firstLines.length > 0) startCsv();
  if (kind === "csv" && open) {
    const started = open.line;
    const fields = [...open.fields, open.field];
    open = undefined;
    sink.row({ cells: fields, line: started });
  }
  const report = joiner.report();
  return { kind, tables: tableNumber, title: chosenTitle, ...(report ? { report } : {}) };
}
