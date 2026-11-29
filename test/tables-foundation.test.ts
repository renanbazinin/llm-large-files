// 0.99.15's foundation: the arguments accepted before they are declared, the metadata fields the
// areas fill, the text version of each format and the note of a document an older version read,
// and the hooks of src/table-*.ts, which change nothing yet.
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type DocumentMeta, type ExtractedText } from "llm-large-files";
import { aggregateTable } from "../src/aggregate.js";
import { extractedMetaFields, MAX_META_CELLS, storedLineOf, storedMetaFields } from "../src/meta-fields.js";
import { SearchableDocument } from "../src/search.js";
import { dateSettingsOf } from "../src/table-dates.js";
import { decimalsOf, NumberSum } from "../src/table-numbers.js";
import { sheetRowOf } from "../src/table-rows.js";
import { olderTextNote, TEXT_VERSIONS } from "../src/text-versions.js";
import { aggregateRequest, toolCallKey } from "../src/tools.js";
import type { DocumentFormat } from "../src/types.js";

const doc = (format: DocumentFormat, text: string, meta: Partial<DocumentMeta> = {}) => new SearchableDocument({ meta: { id: "doc_a", name: `t.${format}`, format, ...meta } as never, text });

/** A workbook of one sheet, with the rows given (a number stays a number). */
async function workbook(rows: Array<Array<string | number>>): Promise<Uint8Array> {
  const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const letter = (index: number) => String.fromCharCode(65 + index);
  const cell = (value: string | number, ref: string) => (typeof value === "number" ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`);
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${R}"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  zip.file("xl/worksheets/sheet1.xml", `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cell(value, `${letter(c)}${r + 1}`)).join("")}</row>`).join("")}</sheetData></worksheet>`);
  return zip.generateAsync({ type: "uint8array" });
}

describe("the arguments 0.99.15 accepts before they are declared", () => {
  it("reads aggregate_table's include_total_rows, show_rows, join_pages and date_order, each only when given", () => {
    expect(aggregateRequest({})).toEqual({ orderBy: "metric", limit: 50 });
    expect(aggregateRequest({ include_total_rows: true, show_rows: 5, join_pages: false, date_order: "month-first" })).toMatchObject({ includeTotalRows: true, showRows: 5, joinPages: false, dateOrder: "month-first" });
    // As the other arguments are read: a boolean sent as text, a number as text, clamped.
    expect(aggregateRequest({ include_total_rows: "true", join_pages: "false", show_rows: "500", date_order: " Day-First " })).toMatchObject({ includeTotalRows: true, joinPages: false, showRows: 50, dateOrder: "day-first" });
    expect(aggregateRequest({ show_rows: -3 })).toMatchObject({ showRows: 0 });
    // Null and "" are not given.
    expect(aggregateRequest({ include_total_rows: null, show_rows: "", join_pages: null, date_order: null })).toEqual({ orderBy: "metric", limit: 50 });
    expect(() => aggregateRequest({ date_order: "dmy" })).toThrow('date_order must be "day-first" or "month-first".');
    expect(() => aggregateRequest({ date_order: 1 })).toThrow("date_order must be");
  });

  it("reads a join_pages that is not a boolean as not given, so its default of true holds", () => {
    // join_pages is the one boolean on by default: read as the other flags are, "yes" turned it off.
    for (const value of [true, "true", " TRUE ", 1, "1"]) expect(aggregateRequest({ join_pages: value }), String(value)).toMatchObject({ joinPages: true });
    for (const value of [false, "false", "False", 0, "0"]) expect(aggregateRequest({ join_pages: value }), String(value)).toMatchObject({ joinPages: false });
    // "yes" and "on" are true, "no" and "off" false, since decision 45's rechecks (test/decide-results.test.ts).
    for (const value of ["maybe", "t", 2, [], {}]) expect(aggregateRequest({ join_pages: value }), JSON.stringify(value)).toEqual({ orderBy: "metric", limit: 50 });
    // And keys as the call without it.
    const base = { document_id: "doc_a", metrics: ["sum:Amount"] };
    expect(toolCallKey("aggregate_table", { ...base, join_pages: "maybe" })).toBe(toolCallKey("aggregate_table", base));
    // The other booleans are read as before: anything but true, "true" or 1 is off.
    expect(aggregateRequest({ include_total_rows: "yes" })).toMatchObject({ includeTotalRows: false });
  });

  it("keys a repeated call by them, and a call without them keeps the key it had", () => {
    const base = { document_id: "doc_a", metrics: ["sum:Amount"] };
    expect(toolCallKey("aggregate_table", base)).toBe(JSON.stringify(["aggregate_table", "doc_a", { metrics: ["sum:Amount"], orderBy: "metric", limit: 50 }]));
    const keys = [base, { ...base, include_total_rows: true }, { ...base, include_total_rows: false }, { ...base, show_rows: 3 }, { ...base, join_pages: false }, { ...base, date_order: "month-first" }].map((args) => toolCallKey("aggregate_table", args));
    expect(new Set(keys).size).toBe(keys.length);
    // A date_order the tool refuses: the call answers with an error, and is not compared.
    expect(toolCallKey("aggregate_table", { ...base, date_order: "sometimes" })).toBeUndefined();
  });

  it("keys search_document by include_prefixed and allow_prefixes when given", () => {
    const base = { document_id: "doc_a", query: "חוזה", mode: "exact", whole_word: true };
    const before = toolCallKey("search_document", base);
    expect(before).toBe(JSON.stringify(["search_document", "doc_a", "חוזה", "exact", 20, 0, false, "first", null, true]));
    const keys = [base, { ...base, include_prefixed: true }, { ...base, include_prefixed: false }, { ...base, allow_prefixes: false }, { ...base, include_prefixed: true, allow_prefixes: false }].map((args) => toolCallKey("search_document", args));
    expect(keys[0]).toBe(before);
    expect(new Set(keys).size).toBe(keys.length);
    expect(toolCallKey("search_document", { ...base, include_prefixed: null })).toBe(before);
  });

  it("answers a call that sends them as one that does not, but for the arguments an area reads", async () => {
    const csv = doc("csv", "Name,Amount\nA,100\nB,200\nTotal,300");
    const plain = await aggregateTable(csv, { metrics: ["sum:Amount"] });
    // The totals area leaves the row "Total" out, and include_total_rows keeps it (TOOLS-1).
    expect(plain.groups[0]!.values).toEqual({ "sum:Amount": 300 });
    expect((await aggregateTable(csv, { metrics: ["sum:Amount"], includeTotalRows: true })).groups[0]!.values).toEqual({ "sum:Amount": 600 });
    expect(await aggregateTable(csv, { metrics: ["sum:Amount"], includeTotalRows: false, joinPages: false, dateOrder: "month-first" })).toEqual(plain);
    // show_rows adds the top rows, and nothing else (TOOLS-5).
    const shown = await aggregateTable(csv, { metrics: ["sum:Amount"], showRows: 2 });
    expect({ ...shown, top: undefined }).toEqual(plain);
    expect(shown.top?.rows.map((row) => row.line)).toEqual([3, 2]);
  });
});

describe("the hooks of src/table-*.ts", () => {
  it("reads \"Row R (hidden):\" as row R, and keeps a hidden row in the metrics (decision 22)", async () => {
    expect(sheetRowOf("Row 4 (hidden): | a | 1 |")).toEqual({ row: 4, hidden: true, cells: "| a | 1 |" });
    expect(sheetRowOf("Row 4: | a | 1 |")).toEqual({ row: 4, hidden: false, cells: "| a | 1 |" });
    expect(sheetRowOf("Row 4: | a | cut at 2,000 characters")).toBeUndefined();
    const sheet = ["## Sheet 1: Pay", "Columns: | A | B |", "Row 1: | Name | Pay |", "Row 2: | Dana | 12000 |", "Row 3 (hidden): | Ron | 14000 |", "Row 4: | Avi | 26000 |"].join("\n");
    const result = await aggregateTable(doc("xlsx", sheet), { metrics: ["sum:Pay", "count"] });
    expect(result.rowsRead).toBe(3);
    expect(result.groups[0]).toEqual({ key: {}, count: 3, values: { "sum:Pay": 52000, count: 3 }, lines: [4, 5, 6], sheetRows: [2, 3, 4] });
  });

  it("gives the decimals of a cell, and sums as 0.99.14 did", () => {
    const cases: Array<[string, number | undefined]> = [["1,234.50", 2], ["12,5", 1], ["1,200", 0], ["₪4,750", 0], ["(1,200.5)", 1], ["1.234,56", 2], ["0.125", 3], ["12%", 0], ["1 234,5", 1], ["1.5e3", 0], ["1.2e-5", 6], ["n/a", undefined]];
    for (const [text, decimals] of cases) expect(decimalsOf(text), text).toBe(decimals);
    const sum = new NumberSum();
    expect([sum.sum(), sum.average()]).toEqual([null, null]);
    // Added without their text, the numbers' decimals are not known: nothing is rounded to them (LP-6).
    for (const value of [0.1, 0.2, 1]) sum.add(value);
    expect([sum.sum(), sum.average(), sum.count]).toEqual([1.3, 0.433333333333333, 3]);
  });

  it("takes the order of dates from the call, then the file, then the library", () => {
    const meta = { format: "csv" } as DocumentMeta;
    expect(dateSettingsOf(meta, undefined, undefined)).toEqual({ fallback: "day-first" });
    expect(dateSettingsOf({ ...meta, dateOrder: "month-first" }, "day-first", "day-first")).toEqual({ asked: "day-first", forced: "month-first", fallback: "day-first" });
    expect(dateSettingsOf({ ...meta, dateOrder: "sideways" as never }, undefined, "month-first")).toEqual({ fallback: "month-first" });
  });
});

describe("the metadata fields the areas fill", () => {
  it("moves the lines an extractor gives down by the pieces of split lines before them", () => {
    // Stored lines 3 and 4 continue line 2; stored line 8 continues line 7.
    const at = storedLineOf([3, 4, 8]);
    expect([1, 2, 3, 4, 5, 6].map(at)).toEqual([1, 2, 5, 6, 7, 9]);
    expect(storedLineOf(undefined)(7)).toBe(7);
  });

  it("checks what an extractor returns, and caps the lists", () => {
    const many = Array.from({ length: MAX_META_CELLS + 10 }, (_, index) => [index + 1, 0] as [number, number]);
    const fields = extractedMetaFields({
      text: "",
      filledCells: { cells: many, total: 0 },
      totalHints: [{ line: 9, kind: "formula" }],
      tableJoins: [{ page: 2, lines: [10, 12], flagged: true }],
      textNumberCells: { cells: [[3, 1]], total: 7 },
      formulaZeros: { cells: [[0, 1]], total: 1 },
      partial: { sheets: [{ sheet: 1, rowsRead: 100, rowsNotRead: null }] },
    } as ExtractedText);
    expect(fields.filledCells!.cells.length).toBe(MAX_META_CELLS);
    expect(fields.filledCells!.total).toBe(MAX_META_CELLS + 10);
    // The 6 cells no entry names are counted as unlisted.
    expect(fields.textNumberCells).toEqual({ cells: [[3, 1]], total: 7, unlisted: 6 });
    // A field of another shape is left out whole: line 0 is no line.
    expect(fields.formulaZeros).toBeUndefined();
    expect(extractedMetaFields({ text: "", totalHints: [{ line: 2, kind: "sum" }] } as never)).toEqual({});
    expect(storedMetaFields(fields, { keptLines: true, wrapped: 1, continued: [5] })).toMatchObject({ totalHints: [{ line: 10, kind: "formula" }], tableJoins: [{ page: 2, lines: [11, 13], flagged: true }], textNumberCells: { cells: [[3, 1]], total: 7 } });
    // Where the lines went is not known: `partial` is kept, and the counts of the numbers stored as
    // text, so that they are still reported, never summed silently (review fixes, 0.99.15).
    const unmapped = { partial: fields.partial, textNumberCells: { cells: [], total: 7, unlisted: 7 } };
    expect(storedMetaFields(fields, { keptLines: false, wrapped: 0, continued: undefined })).toEqual(unmapped);
    expect(storedMetaFields(fields, { keptLines: true, wrapped: 3, continued: undefined })).toEqual(unmapped);
  });

  it("keeps them, and dateOrder, in the stored metadata of an ingest", async () => {
    const store = new MemoryDocumentStore();
    const long = "x".repeat(2_500);
    const files = createLargeFiles({
      store,
      requireOwner: false,
      extractors: { csv: async () => ({ text: `Name,Amount\n${long},1\nTotal,1\n`, totalHints: [{ line: 3, kind: "table" }], filledCells: { cells: [[3, 0]], total: 1 } }) },
    });
    const meta = await files.ingest({ name: "t.csv", bytes: new TextEncoder().encode("a"), dateOrder: "month-first" });
    expect(meta.lineSplits).toEqual([3]);
    expect(meta.totalHints).toEqual([{ line: 4, kind: "table" }]);
    expect(meta.filledCells).toEqual({ cells: [[4, 0]], total: 1 });
    expect(meta.dateOrder).toBe("month-first");
    expect(meta.textVersion).toBe(1);
    expect((await store.getMeta(meta.id))?.totalHints).toEqual([{ line: 4, kind: "table" }]);
    // None given: none kept.
    const plain = await files.ingest({ name: "u.csv", bytes: new TextEncoder().encode("a"), dateOrder: null as never });
    expect(Object.keys(plain).filter((key) => ["dateOrder", "totalHints", "filledCells", "partial", "tableJoins", "textNumberCells", "formulaZeros"].includes(key)).sort()).toEqual(["filledCells", "totalHints"]);
    await expect(files.ingest({ name: "v.csv", bytes: new TextEncoder().encode("a"), dateOrder: "dmy" as never })).rejects.toThrow(new TypeError('dateOrder must be "day-first" or "month-first".'));
  });

  it("checks LargeFilesOptions.dateOrder", () => {
    expect(() => createLargeFiles({ store: new MemoryDocumentStore(), dateOrder: "mdy" as never })).toThrow(new TypeError('dateOrder must be "day-first" or "month-first".'));
    expect(() => createLargeFiles({ store: new MemoryDocumentStore(), dateOrder: "month-first" })).not.toThrow();
  });
});

describe("the text version of each format (decision 10)", () => {
  it("writes XLSX, DOCX and PDF 2 and the others 1", () => {
    expect(TEXT_VERSIONS).toMatchObject({ xlsx: 2, docx: 2, pdf: 2, csv: 1, pptx: 1, text: 1, markdown: 1, html: 1, log: 1, json: 1 });
    const meta = (format: DocumentFormat, textVersion?: number) => ({ format, ...(textVersion !== undefined ? { textVersion } : {}) }) as DocumentMeta;
    expect(olderTextNote(meta("xlsx", 2))).toBeUndefined();
    expect(olderTextNote(meta("xlsx", 3))).toBeUndefined();
    expect(olderTextNote(meta("csv"))).toBeUndefined();
    expect(olderTextNote(meta("xlsx", 1))).toBe("This file was read by an older version of the library, which did not fill merged cells, mark hidden rows or show values as Excel formats them. Uploading it again reads it as this version does.");
    expect(olderTextNote(meta("docx"))).toContain("which did not fill merged table cells");
    expect(olderTextNote(meta("pdf", 1))).toContain("which did not join tables that run across pages");
  });

  it("says so in aggregate_table and read_document for a workbook stored by an older version, and reads it as it is", async () => {
    const store = new MemoryDocumentStore();
    const files = createLargeFiles({ store, requireOwner: false });
    const meta = await files.ingest({ id: "book", name: "sales.xlsx", bytes: await workbook([["Region", "Amount"], ["East", 100], ["West", 250]]) });
    expect(meta.textVersion).toBe(2);
    const fresh = files.tools([meta]);
    const now = await fresh.execute("aggregate_table", { document_id: "book", metrics: ["sum:Amount"] });
    expect(now.older_version_note).toBeUndefined();
    expect((await fresh.execute("read_document", { document_id: "book" })).older_version_note).toBeUndefined();
    // As 0.99.14 stored it: textVersion 1.
    const stored = (await store.get("book"))!;
    await store.put({ meta: { ...stored.meta, textVersion: 1, createdAt: new Date(Date.parse(stored.meta.createdAt) + 1).toISOString() }, text: stored.text });
    const old = (await store.getMeta("book"))!;
    const tools = files.tools([old]);
    const aggregated = await tools.execute("aggregate_table", { document_id: "book", metrics: ["sum:Amount"] });
    expect(aggregated).toMatchObject({ rows_read: 2, groups: [{ "sum:Amount": 350 }], older_version_note: olderTextNote(old) });
    const read = await tools.execute("read_document", { document_id: "book" });
    expect(read).toMatchObject({ note: "End of file.", older_version_note: olderTextNote(old) });
    expect(String(read.text)).toContain("Row 3: | West | 250 |");
  });
});
