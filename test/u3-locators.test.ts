// Unit u3, the locator fields of tool results (CIT-12): a workbook hit gives its row; a read and a
// keyword passage give the section they start in and the header rows of the table they are rows of;
// a PDF hit, read or passage gives its page, viewable or not (FMT-07); a line split at 2,000
// characters is shown as split (HL2); `aggregate_table` gives the sheet and the rows of the lines it
// lists; a stand-in keeps sheet, rows and pages. With u3 off, every result is the one of 0.99.15.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type ToolResult } from "../src/index.js";
import { stubResultFor } from "../src/evidence.js";
import { utf8 } from "./fake-model.js";
import { numberedPdf } from "./pdf-fixtures.js";
import { contract, metaOf, salesWorkbook, toolsOver, U3_OFF, UNITS_ON, withUnitsOption } from "./u3-fixtures.js";

async function ingested(name: string, bytes: Uint8Array, keepOriginals: string[] = []) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 }, keepOriginals: keepOriginals as never });
  const meta = await files.ingest({ name, bytes });
  return { files, meta, on: files.tools([meta], withUnitsOption(UNITS_ON)), off: files.tools([meta], withUnitsOption(U3_OFF)) };
}

const workbookTools = (text: string, units = UNITS_ON, extra = {}) => toolsOver(metaOf("doc_x", "sales.xlsx", "xlsx", text, { textVersion: 2, ...extra }), text, units);

describe("a workbook hit", () => {
  it("gives the row of its line, after its section", async () => {
    const text = salesWorkbook(5);
    const result = await workbookTools(text).execute("search_document", { document_id: "doc_x", query: "sale 3", mode: "exact" });
    expect(result.matches).toEqual([{ line: 6, section: "Sheet 1: Ledger", row: 4, text: "Row 4: | sale 3 | 30 |" }]);
    const off = await workbookTools(text, U3_OFF).execute("search_document", { document_id: "doc_x", query: "sale 3", mode: "exact" });
    expect(off.matches).toEqual([{ line: 6, section: "Sheet 1: Ledger", text: "Row 4: | sale 3 | 30 |" }]);
  });

  it("gives the row of a hidden row, and of the piece of a row split at 2,000 characters", async () => {
    const long = "y".repeat(1_990);
    const text = ["## Sheet 1: Sales", "Columns: A, B", "Row 1: | Item | Note |", "Row 7 (hidden): | secret | x |", `Row 9: | wide | ${long}`, "z".repeat(30) + " findme |"].join("\n");
    const tools = workbookTools(text, UNITS_ON, { lineSplits: [6], wrappedLines: 1 });
    const hidden = await tools.execute("search_document", { document_id: "doc_x", query: "secret", mode: "exact" });
    expect((hidden.matches as ToolResult[])[0]).toMatchObject({ line: 4, row: 7 });
    const piece = await tools.execute("search_document", { document_id: "doc_x", query: "findme", mode: "exact" });
    expect((piece.matches as ToolResult[])[0]).toMatchObject({ line: 6, section: "Sheet 1: Sales", row: 9 });
    // Without the record of split lines, the piece's row is not known, and none is given.
    const unknown = await workbookTools(text, UNITS_ON, { wrappedLines: 1 }).execute("search_document", { document_id: "doc_x", query: "findme", mode: "exact" });
    expect((unknown.matches as ToolResult[])[0]!.row).toBeUndefined();
  });
});

describe("a read and a keyword passage", () => {
  it("give the section they start in", async () => {
    const { on, off, meta } = await ingested("contract.md", utf8(contract(30)));
    const read = await on.execute("read_document", { document_id: meta.id, start_line: 10, end_line: 12 });
    expect(read).toMatchObject({ lines: "10-12", section: "Payments" });
    expect(Object.keys(read)).toEqual(["document", "lines", "section", "total_lines", "text", "next_start_line"]);
    const old = await off.execute("read_document", { document_id: meta.id, start_line: 10, end_line: 12 });
    expect(Object.keys(old)).toEqual(["document", "lines", "total_lines", "text", "next_start_line"]);
    const passages = await on.execute("search_document", { document_id: meta.id, query: "clause fee shekels" });
    expect((passages.passages as ToolResult[])[0]).toMatchObject({ lines: "1-34", section: "Service agreement" });
    const oldPassages = await off.execute("search_document", { document_id: meta.id, query: "clause fee shekels" });
    expect(Object.keys((oldPassages.passages as ToolResult[])[0]!)).toEqual(["lines", "score", "text"]);
  });

  it("give the header rows of the table they start inside, when those are above them", async () => {
    const csv = ["item,amount", ...Array.from({ length: 60 }, (_, index) => `sale ${index + 1},${index + 1}`)].join("\n");
    const { on, off, meta } = await ingested("sales.csv", utf8(csv));
    const read = await on.execute("read_document", { document_id: meta.id, start_line: 20, end_line: 22 });
    expect(read.table_headers).toEqual([{ line: 1, text: "item,amount" }]);
    expect(Object.keys(read)).toEqual(["document", "lines", "total_lines", "table_headers", "text", "next_start_line"]);
    // A read that shows the header itself gets none.
    expect((await on.execute("read_document", { document_id: meta.id, start_line: 1, end_line: 3 })).table_headers).toBeUndefined();
    expect((await off.execute("read_document", { document_id: meta.id, start_line: 20, end_line: 22 })).table_headers).toBeUndefined();
    // A workbook: its sheet, and the header row of the sheet.
    const workbook = salesWorkbook(40);
    const sheetRead = await workbookTools(workbook).execute("read_document", { document_id: "doc_x", start_line: 20, end_line: 21 });
    expect(sheetRead).toMatchObject({ section: "Sheet 1: Ledger", table_headers: [{ line: 3, text: "Row 1: | Item | Amount |" }] });
    // A passage past the first: the header of the CSV file.
    const passages = await on.execute("search_document", { document_id: meta.id, query: "sale 55" });
    const later = (passages.passages as ToolResult[]).find((passage) => String(passage.lines).startsWith("41"));
    expect(later).toBeDefined();
    expect(passages.table_headers).toEqual([{ line: 1, text: "item,amount" }]);
  });

  it("mark the lines that continue a line split at 2,000 characters", async () => {
    const text = ["first line", "a".repeat(2_000), "b".repeat(500), "last line"].join("\n");
    const meta = metaOf("doc_t", "long.csv", "csv", text, { lineSplits: [3], wrappedLines: 1 });
    const read = await toolsOver(meta, text).execute("read_document", { document_id: "doc_t", start_line: 1, end_line: 4 });
    expect(read).toMatchObject({ continued_lines: [3] });
    expect(String(read.continued_note)).toBe("Each of continued_lines is the rest of the line above it: a line longer than 2,000 characters is shown in pieces.");
    const hit = await toolsOver(meta, text).execute("search_document", { document_id: "doc_t", query: "bbbb", mode: "exact" });
    expect((hit.matches as ToolResult[])[0]).toMatchObject({ line: 3, continues_line: 2 });
    const off = await toolsOver(meta, text, U3_OFF).execute("read_document", { document_id: "doc_t", start_line: 1, end_line: 4 });
    expect(off.continued_lines).toBeUndefined();
  });
});

describe("a PDF's pages", () => {
  it("are given on every hit, read and passage, viewable or not", async () => {
    const { on, off, meta } = await ingested("report.pdf", numberedPdf(3));
    const hit = await on.execute("search_document", { document_id: meta.id, query: "Page 2 of", mode: "exact" });
    expect((hit.matches as ToolResult[])[0]).toMatchObject({ page: 2 });
    const read = await on.execute("read_document", { document_id: meta.id, start_line: 1, end_line: 6 });
    expect(read.pages).toBe("1-2");
    const passages = await on.execute("search_document", { document_id: meta.id, query: "test file" });
    expect((passages.passages as ToolResult[])[0]!.pages).toBe("1-3");
    // With u3 off, as in 0.99.15: only a PDF whose pages view_pages can show.
    expect(((await off.execute("search_document", { document_id: meta.id, query: "Page 2 of", mode: "exact" })).matches as ToolResult[])[0]!.page).toBeUndefined();
    expect((await off.execute("read_document", { document_id: meta.id, start_line: 1, end_line: 6 })).pages).toBeUndefined();
  });
});

describe("aggregate_table", () => {
  const workbook = ["## Sheet 1: Sales", "Columns: A, B, C", "Row 1: | Region | Item | Amount |", "Row 2: | North | a | 10 |", "Row 3: | South | b | 30 |", "Row 5: | North | c | 15 |", "Row 6: | Total | | 55 |"].join("\n");
  const call = { document_id: "doc_x", group_by: ["Region"], metrics: ["sum:Amount", "max:Amount"], show_rows: 2 };

  it("gives the sheet, the header's row and the rows of the lines each group lists", async () => {
    const result = await workbookTools(workbook).execute("aggregate_table", call);
    expect(result).toMatchObject({ table: "Sheet 1: Sales", sheet: "Sales", header_line: 3, header_row: 1 });
    const keys = Object.keys(result);
    expect(keys.indexOf("sheet")).toBe(keys.indexOf("table") + 1);
    expect(keys.indexOf("header_row")).toBe(keys.indexOf("header_line") + 1);
    const groups = result.groups as ToolResult[];
    expect(groups[0]).toMatchObject({ group: { Region: "South" }, extreme_lines: { "max:Amount": [5] }, extreme_rows: { "max:Amount": [3] }, lines: [5], row_numbers: [3] });
    expect(groups[1]).toMatchObject({ group: { Region: "North" }, lines: [4, 6], row_numbers: [2, 5] });
    expect(Object.keys(groups[1]!).slice(-2)).toEqual(["lines", "row_numbers"]);
    expect((result.total_rows_left_out as ToolResult[])[0]).toMatchObject({ line: 7, row: 6 });
    expect((result.top_rows as ToolResult[]).map((row) => [row.line, row.row])).toEqual([[5, 3], [6, 5]]);
  });

  it("is the result of 0.99.15 with u3 off", async () => {
    const result = await workbookTools(workbook, U3_OFF).execute("aggregate_table", call);
    expect(result.sheet).toBeUndefined();
    expect(result.header_row).toBeUndefined();
    for (const group of result.groups as ToolResult[]) {
      expect(group.row_numbers).toBeUndefined();
      expect(group.extreme_rows).toBeUndefined();
    }
    expect((result.total_rows_left_out as ToolResult[])[0]!.row).toBeUndefined();
  });

  it("gives a CSV file's rows as a spreadsheet counts them: a quoted line break starts no row", async () => {
    const csv = ["item,amount", "\"two", "lines\",5", "plain,7"].join("\n");
    const { on, meta } = await ingested("quoted.csv", utf8(csv));
    const result = await on.execute("aggregate_table", { document_id: meta.id, metrics: ["sum:amount"] });
    expect(result).toMatchObject({ header_line: 1, header_row: 1 });
    expect(result.sheet).toBeUndefined();
    expect((result.groups as ToolResult[])[0]).toMatchObject({ lines: [2, 4], row_numbers: [2, 3] });
    // A file that ends inside a quote: no row is certain, and none is given.
    const open = ["item,amount", "a,1", "\"never closed,2"].join("\n");
    const { on: openTools, meta: openMeta } = await ingested("open.csv", utf8(open));
    const unsure = await openTools.execute("aggregate_table", { document_id: openMeta.id, metrics: ["count"] });
    expect((unsure.groups as ToolResult[])[0]!.row_numbers).toBeUndefined();
    expect(unsure.header_row).toBeUndefined();
  });
});

describe("a stand-in", () => {
  const read = { document: "report.pdf", lines: "1-6", pages: "1-2", page_labels: "i–ii", section: "Intro", total_lines: 9, text: "x".repeat(900) };
  const workbookRead = { document: "sales.xlsx", lines: "20-21", section: "Sheet 1: Sales", total_lines: 43, text: `20| Row 18: | sale 17 | 170 |\n21| Row 19: | sale 18 | 180 |${" ".repeat(800)}` };
  const hits = {
    document: "sales.xlsx", mode: "exact", total_matching_lines: 3,
    matches: [{ line: 4, section: "Sheet 1: Sales", row: 2, text: "x".repeat(300) }, { line: 5, section: "Sheet 1: Sales", row: 3, text: "x".repeat(300) }, { line: 9, page: 2, text: "x".repeat(300) }],
  };

  it("keeps the pages, labels and section of a read, and the rows of a workbook read", () => {
    const stub = stubResultFor({ id: "c1", name: "read_document", args: { document_id: "d" } }, read, false, UNITS_ON)!;
    expect(stub).toMatchObject({ dropped: true, lines: "1-6", pages: "1-2", page_labels: "i–ii", section: "Intro" });
    expect(stubResultFor({ id: "c1", name: "read_document", args: { document_id: "d" } }, workbookRead, false, UNITS_ON)).toMatchObject({ section: "Sheet 1: Sales", rows: "18-19" });
    const old = stubResultFor({ id: "c1", name: "read_document", args: { document_id: "d" } }, read, false, U3_OFF)!;
    expect(Object.keys(old)).toEqual(["document", "dropped", "lines", "total_lines", "note"]);
  });

  it("keeps the rows and pages a search showed", () => {
    const stub = stubResultFor({ id: "c2", name: "search_document", args: { document_id: "d", query: "x" } }, hits, false, UNITS_ON)!;
    expect(stub).toMatchObject({ lines_shown: ["4-5", "9"], pages_shown: ["2"], rows_shown: [{ section: "Sheet 1: Sales", rows: "2-3" }] });
    const old = stubResultFor({ id: "c2", name: "search_document", args: { document_id: "d", query: "x" } }, hits, false, U3_OFF)!;
    expect(old.rows_shown).toBeUndefined();
    expect(old.pages_shown).toBeUndefined();
  });

  it("keeps the sheet and the header's row of an aggregate", () => {
    const result = { document: "sales.xlsx", table: "Sheet 2: Sales", sheet: "Sales", header_line: 3, header_row: 1, rows_matched: 3, groups: Array.from({ length: 40 }, (_, index) => ({ group: { k: String(index) }, count: 1, lines: [index + 4], row_numbers: [index + 2] })) };
    const stub = stubResultFor({ id: "c3", name: "aggregate_table", args: { document_id: "d" } }, result, false, UNITS_ON)!;
    expect(stub).toMatchObject({ table: "Sheet 2: Sales", sheet: "Sales", header_row: 1 });
    expect((stub.groups as ToolResult[])[0]).toMatchObject({ row_numbers: [2] });
    const old = stubResultFor({ id: "c3", name: "aggregate_table", args: { document_id: "d" } }, result, false, U3_OFF)!;
    expect(old.sheet).toBeUndefined();
  });
});
