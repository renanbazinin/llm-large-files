// What the model is told of a workbook read in part (TXT-6, new in 0.99.15): the XLSX reader keeps
// rows up to the most text kept from one file, writes "[Not read: …]" where it stops and under each
// later sheet's heading, and records what it left out in `DocumentMeta.partial`. Every path that
// gives the model counts or says "the end" says so too, each only for such a file, so that the model
// never reports a partial sum or count as complete: `aggregate_table` (its `coverage`, in
// src/table-rows.ts), `search_document`, `read_document`'s end, `get_document_overview`, the card,
// the frame of a file sent whole, `analyze_whole_document`, the stand-ins that replace dropped
// results (src/evidence.ts) and the step summaries. The notes hold sheet numbers, row numbers and
// counts, never text of the file (principle 9).
import type { DocumentMeta, PartialRead } from "./types.js";

/** The sheets named one by one in a note, at most; the rest are counted. */
const NAMED_SHEETS = 4;

const count = (value: number) => value.toLocaleString("en-US");
const rows = (value: number) => `${count(value)} ${value === 1 ? "row" : "rows"}`;

/** What `DocumentMeta.partial` lists, when the document was read in part and it can be read; else undefined. */
export function partialSheets(meta: DocumentMeta): PartialRead["sheets"] | undefined {
  const sheets = meta.partial?.sheets;
  return Array.isArray(sheets) && sheets.length > 0 ? sheets : undefined;
}

/**
 * One sentence of what was not read: "This file was read in part, as it holds more than is kept
 * from one file: 895 rows of sheet 1, from row 2,107 and sheet 2 (5 rows) were not read." Undefined
 * for a document read whole.
 */
export function partialSummary(meta: DocumentMeta): string | undefined {
  const sheets = partialSheets(meta);
  if (!sheets) return undefined;
  const parts = sheets.slice(0, NAMED_SHEETS).map((entry) => {
    const from = entry.firstRowNotRead !== undefined ? `, from row ${count(entry.firstRowNotRead)}` : "";
    if (entry.rowsRead > 0) return entry.rowsNotRead === null ? `the rows of sheet ${entry.sheet}${from} on (not counted)` : `${rows(entry.rowsNotRead)} of sheet ${entry.sheet}${from}`;
    return entry.rowsNotRead === null ? `sheet ${entry.sheet} (its rows not counted)` : `sheet ${entry.sheet} (${rows(entry.rowsNotRead)})`;
  });
  const more = sheets.length - NAMED_SHEETS;
  if (more > 0) parts.push(`${count(more)} more ${more === 1 ? "sheet" : "sheets"}`);
  const list = `${parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`} ${parts.length === 1 && sheets[0]!.rowsRead === 0 && sheets[0]!.rowsNotRead !== null ? "was" : "were"}`;
  return `This file was read in part, as it holds more than is kept from one file: ${list} not read.`;
}

/** The note of a search of a document read in part (`partial_note`), or undefined. */
export function partialSearchNote(meta: DocumentMeta): string | undefined {
  const summary = partialSummary(meta);
  return summary && `${summary} The counts and lines found cover only the text read: say so when you answer from them.`;
}

/** What `read_document` says at the end of the text of a document read in part, in place of "End of file.", or undefined. */
export function partialEndNote(meta: DocumentMeta): string | undefined {
  const summary = partialSummary(meta);
  return summary && `End of the text kept, not of the file. ${summary}`;
}

/** The line the card of a document read in part has, or undefined. */
export function partialCardLine(meta: DocumentMeta): string | undefined {
  const summary = partialSummary(meta);
  return summary && `Read in part. ${summary} Counts, sums and searches cover only the rows read: say so when you answer from them.`;
}

/** The note of a whole-document read of a document read in part, or undefined. */
export function partialAnalysisNote(meta: DocumentMeta): string | undefined {
  const summary = partialSummary(meta);
  return summary && `${summary} This answer covers only the text read: tell the user so.`;
}

/** What the frame of a document sent whole says of it, when it was read in part, or undefined. */
export function partialFrameNote(meta: DocumentMeta): string | undefined {
  return partialSheets(meta) ? "read in part, see the [Not read] lines" : undefined;
}
