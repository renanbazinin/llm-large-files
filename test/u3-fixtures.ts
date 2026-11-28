// Documents for the tests of unit u3 (locators in tool results, CIT-12, and the not-read words of
// search notes, NOT-READ-WORDS): stored texts written as the extractors write them, held in memory,
// and a tool set over them with the units given.
import { createLargeFiles, MemoryDocumentStore } from "../src/index.js";
import { SearchableDocument } from "../src/search.js";
import { createDocumentTools } from "../src/tools.js";
import { ALL_UNITS_ON, withUnits, type Units } from "../src/units.js";
import type { ToolOptions } from "../src/library.js";
import type { DocumentFormat, DocumentMeta, ToolSet } from "../src/types.js";

export const UNITS_ON = ALL_UNITS_ON;
export const U3_OFF: Units = Object.freeze({ ...ALL_UNITS_ON, u3: false });

/** Tool options that carry the units. */
export const withUnitsOption = (units: Units): ToolOptions => withUnits<ToolOptions>({}, units);

const budget = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() }).budget;

/** The metadata of a stored text, as ingest would write the fields the tools read. */
export function metaOf(id: string, name: string, format: DocumentFormat, text: string, extra: Partial<DocumentMeta> = {}): DocumentMeta {
  const lines = text.split("\n").length;
  return {
    id,
    name,
    format,
    mimeType: "",
    bytes: text.length,
    characters: text.length,
    lines,
    estimatedTokens: Math.ceil(text.length / 4),
    outline: [],
    createdAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
    ...extra,
  } as DocumentMeta;
}

/** A tool set over one stored text, with the units given (every unit on by default). */
export function toolsOver(meta: DocumentMeta, text: string, units: Units = UNITS_ON, extra: { viewable?: boolean } = {}): ToolSet {
  const document = new SearchableDocument({ meta, text });
  return createDocumentTools({
    load: async () => document,
    documentIds: [meta.id],
    budget,
    units,
    ...(extra.viewable ? { viewableIds: [meta.id], loadOriginal: async () => undefined } : {}),
  });
}

/** A contract in Markdown: a title, a heading "Payments", and `count` numbered clauses that each name a fee. */
export function contract(count: number): string {
  const clauses = Array.from({ length: count }, (_, index) => `${index + 1}. Clause ${index + 1} sets a fee of ${100 + index} shekels.`);
  return ["# Service agreement", "", "## Payments", "", ...clauses].join("\n");
}

/** A diary in Markdown: one heading per day, and a meeting each day. */
export function diary(days: number): string {
  return Array.from({ length: days }, (_, index) => [`## Day ${index + 1}`, "", `A meeting with the team on day ${index + 1}.`, "Notes of the day.", ""].join("\n")).join("\n");
}

/** A workbook's stored text: one sheet "Ledger" with a header row and `count` rows, each with a "sale". */
export function salesWorkbook(count: number, name = "Ledger"): string {
  const rows = Array.from({ length: count }, (_, index) => `Row ${index + 2}: | sale ${index + 1} | ${10 * (index + 1)} |`);
  return [`## Sheet 1: ${name}`, "Columns: A, B", "Row 1: | Item | Amount |", ...rows].join("\n");
}

/** A deck's stored text: `count` slides that each say "revenue". */
export function deck(count: number): string {
  return Array.from({ length: count }, (_, index) => [`## Slide ${index + 1}`, `Revenue for part ${index + 1}.`].join("\n")).join("\n\n");
}

/** A PDF's stored text: `count` pages, each "--- Page N ---" and a line with a "total". */
export function pdfText(count: number): string {
  return Array.from({ length: count }, (_, index) => [`--- Page ${index + 1} ---`, `The total of page ${index + 1}.`].join("\n")).join("\n\n");
}
