// The version of the text each built-in extractor writes (`DocumentMeta.textVersion`), and the note
// a tool adds when it reads a document stored by an older one (decision 10). New in 0.99.15; in
// 0.99.14 one `TEXT_VERSION` (1) stood for every format.
import type { DocumentFormat, DocumentMeta } from "./types.js";

/**
 * The version of the text the extractors of this library write, per format. A format's version
 * goes up whenever its extractor writes other text for the same file, or records a new field of
 * the metadata that the tools read; the others stay. 0.99.15:
 * - XLSX 2: merged label cells filled down, hidden rows marked "Row N (hidden):", hidden columns,
 *   notes, values as Excel formats them, files read in part (`partial`), `filledCells`,
 *   `totalHints`, `textNumberCells` and `formulaZeros`;
 * - DOCX 2: the cells of a table's vertical merges filled down (`filledCells`);
 * - PDF 2: tables joined across pages (`tableJoins`) and the table rows below a gap on their page
 *   (`tableGaps`, decision 39), its text unchanged.
 * src/locators.ts keeps its own table of the versions it knows (`KNOWN_TEXT_VERSIONS`), which a
 * test holds equal to this one: a format's version is raised there once its locators read the new text.
 */
export const TEXT_VERSIONS: Readonly<Record<DocumentFormat, number>> = {
  text: 1,
  markdown: 1,
  log: 1,
  json: 1,
  csv: 1,
  pdf: 2,
  docx: 2,
  pptx: 1,
  xlsx: 2,
  html: 1,
};

/** The version of the text this library writes for a format (1 for a format it does not know). */
export const textVersionOf = (format: DocumentFormat): number => TEXT_VERSIONS[format] ?? 1;

/** The version of a stored document's text: its `textVersion`, 1 when absent (stored before 0.99.14). */
export const storedTextVersion = (meta: DocumentMeta): number => (typeof meta.textVersion === "number" && Number.isSafeInteger(meta.textVersion) && meta.textVersion >= 1 ? meta.textVersion : 1);

/** What 0.99.15 reads that an older text of each format lacks, for the note of `olderTextNote`. */
const WHAT_IS_NEW: Partial<Record<DocumentFormat, string>> = {
  xlsx: "fill merged cells, mark hidden rows or show values as Excel formats them",
  docx: "fill merged table cells",
  pdf: "join tables that run across pages",
};

/**
 * The note of a tool that read a document whose text an older version of this library wrote
 * (decision 10): the file is not read again, and uploading it again gives the new reading.
 * Undefined for a document of the current version, or a newer one. It holds no text of the
 * document, so it may reach events and steps as it is. New in 0.99.15.
 */
export function olderTextNote(meta: DocumentMeta): string | undefined {
  if (storedTextVersion(meta) >= textVersionOf(meta.format)) return undefined;
  const what = WHAT_IS_NEW[meta.format];
  return `This file was read by an older version of the library${what ? `, which did not ${what}` : ""}. Uploading it again reads it as this version does.`;
}
