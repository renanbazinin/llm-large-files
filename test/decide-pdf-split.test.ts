// Decision 39 (Nov 28, after the 0.99.15 build's second review): two unrelated tables with the same
// columns on one PDF page are read as two tables. A new table starts where a label-only row (text in
// the first cell only) or a gap is followed by a repeated header. A label-only row with no repeated
// header after it (the sections of a P&L) stays in its table, and a header repeated with neither
// before it (a header repeated at a page break) is dropped as before. The PDFs are written here,
// text placed at (x, y) in Helvetica, as test/pdf-joins.test.ts writes its own.
import "./load-pdf-libraries.js";
import { describe, expect, it } from "vitest";
import { createLargeFiles, createPdfExtractor, MemoryDocumentStore } from "../src/index.js";
import { aggregateTable } from "../src/aggregate.js";
import { extractedMetaFields, storedMetaFields } from "../src/meta-fields.js";
import { SearchableDocument } from "../src/search.js";
import { overviewTables } from "../src/table-profile.js";
import type { DocumentMeta, ExtractedText } from "../src/types.js";

type Item = { x: number; y: number; text: string; size?: number };

/** A PDF of pages of text placed at (x, y) in Helvetica, 595 x 842 points. */
function makePdf(pages: Item[][]): Uint8Array {
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const pagesId = 1 + pages.length * 2 + 1;
  const pageIds: number[] = [];
  for (const items of pages) {
    const escape = (text: string) => text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const content = items.map(({ x, y, text, size = 10 }) => `BT /F1 ${size} Tf ${x} ${y} Td (${escape(text)}) Tj ET`).join("\n");
    add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 1 0 R >> >> /Contents ${objects.length} 0 R >>`);
    pageIds.push(objects.length);
  }
  add(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`);
  add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(out, (character) => character.charCodeAt(0));
}

/** A table as positioned text: columns at `xs`, rows from `y` down by `step`. */
const table = (rows: string[][], { xs = [60, 220, 380], y = 760, step = 16 }: { xs?: number[]; y?: number; step?: number } = {}): Item[] =>
  rows.flatMap((row, index) => row.flatMap((text, column) => (text ? [{ x: xs[column]!, y: y - index * step, text }] : [])));

const HEADER = ["Date", "Description", "Amount"];
const CREDITS = [["2026-03-01", "Salary", "10,000.00"], ["2026-03-05", "Refund", "250.00"], ["2026-03-12", "Interest", "12.40"]];
const DEBITS = [["2026-03-02", "Rent", "6,000.00"], ["2026-03-09", "Groceries", "800.00"], ["2026-03-20", "Electricity", "310.55"]];
const title: Item = { x: 60, y: 800, text: "Account statement March 2026", size: 16 };
const footer = (y: number): Item => ({ x: 60, y, text: "This statement was produced automatically and needs no signature." });

const FIXTURES = {
  /** A "Credits" heading over the first table, a "Debits" heading between the two (the review's probe). */
  headingBetween: () => makePdf([[title, { x: 60, y: 760, text: "Credits", size: 14 }, ...table([HEADER, ...CREDITS], { y: 736 }), { x: 60, y: 642, text: "Debits", size: 14 }, ...table([HEADER, ...DEBITS], { y: 618 }), footer(530)]]),
  /** No heading: the second table 40 points (2.5 rows) below the first, the layout pass's one region. */
  gapInRegion: () => makePdf([[title, ...table([HEADER, ...CREDITS], { y: 740 }), ...table([HEADER, ...DEBITS], { y: 740 - 3 * 16 - 40 }), footer(560)]]),
  /** No heading: the second table 80 points below the first, which the layout pass finds as a table of its own. */
  gapApart: () => makePdf([[title, ...table([HEADER, ...CREDITS], { y: 740 }), ...table([HEADER, ...DEBITS], { y: 740 - 3 * 16 - 80 }), footer(500)]]),
  /** A P&L with section rows (Operating, Marketing) in its first column only, and no header repeated. */
  profitAndLoss: () => makePdf([[title, ...table([["Item", "Q1", "Q2"], ["Revenue", "1000", "1100"], ["Operating", "", ""], ["Rent", "100", "110"], ["Salaries", "200", "210"], ["Marketing", "", ""], ["Ads", "50", "60"], ["Events", "20", "30"]], { y: 740 }), footer(560)]]),
};

const extractor = createPdfExtractor({ pictures: false, checkPages: false });
const extract = (bytes: Uint8Array) => extractor(bytes, { format: "pdf", name: "t.pdf" } as never);

/** Ingests a file through the public path and runs a tool on it. */
async function opened(bytes: Uint8Array, name = "statement.pdf") {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const meta = await files.ingest({ name, bytes });
  const tools = files.tools([meta], {});
  const run = (tool: string, args: Record<string, unknown>) => tools.execute(tool, { document_id: meta.id, ...args }) as Promise<Record<string, unknown>>;
  return { meta, run };
}
const first = (result: Record<string, unknown>) => (result.groups as Array<Record<string, unknown>>)[0]!;

describe("two tables with the same columns on one PDF page (decision 39)", () => {
  it("splits at a heading between them: each table sums alone, and the result says where it was split", async () => {
    const { run, meta } = await opened(FIXTURES.headingBetween());
    const credits = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
    expect(credits).toMatchObject({ table: "table 1 of 2", tables_in_file: 2, columns: HEADER, rows_read: 3 });
    expect(first(credits)).toMatchObject({ "sum:Amount": 10262.4, count: 3 });
    expect(credits.repeated_header_rows).toBeUndefined();
    const split = credits.tables_split as Record<string, unknown>;
    expect(split).toMatchObject({ after: { table: 2, by: "label_row" } });
    expect(split.before).toBeUndefined();
    // The note gives line and table numbers, never a cell's text.
    expect(split.note).toMatch(/table 2/);
    expect(split.note).not.toMatch(/Debits/);

    const debits = await run("aggregate_table", { metrics: ["sum:Amount", "count"], table: 2 });
    expect(debits).toMatchObject({ table: "table 2 of 2", title: "Debits", columns: HEADER, rows_read: 3 });
    expect(first(debits)).toMatchObject({ "sum:Amount": 7110.55, count: 3 });
    expect(debits.tables_split).toMatchObject({ before: { table: 1, by: "label_row" } });
    // The boundary is the label row: table 2 starts there, table 1 ends on the row above it.
    const line = (debits.tables_split as { before: { line: number } }).before.line;
    expect((credits.tables_split as { after: { line: number } }).after.line).toBe(line);

    // get_document_overview numbers the tables the same way, with the same boundary.
    const overview = await run("get_document_overview", {});
    const tables = overview.tables as Array<{ table: string; lines: string; rows: number }>;
    expect(tables.map((entry) => entry.table)).toEqual(["table 1 of 2", "table 2 of 2"]);
    expect(tables.map((entry) => entry.rows)).toEqual([3, 3]);
    expect(Number(tables[1]!.lines.split("-")[0])).toBe(line);
    expect(Number(tables[0]!.lines.split("-")[1])).toBe(line - 1);
    expect(meta.tableJoins).toBeUndefined();
  });

  it("splits at a gap with no heading, inside one region of the layout pass, and keeps the text as it was", async () => {
    const extracted = await extract(FIXTURES.gapInRegion());
    const lines = extracted.text.split("\n");
    // One run of rows, the second header right under the first table: the gap is out of band.
    expect(lines.slice(2, 10)).toEqual(["| Date | Description | Amount |", "| 2026-03-01 | Salary | 10,000.00 |", "| 2026-03-05 | Refund | 250.00 |", "| 2026-03-12 | Interest | 12.40 |", "| Date | Description | Amount |", "| 2026-03-02 | Rent | 6,000.00 |", "| 2026-03-09 | Groceries | 800.00 |", "| 2026-03-20 | Electricity | 310.55 |"]);
    expect(extracted.tableGaps).toEqual([7]);

    const { run } = await opened(FIXTURES.gapInRegion());
    const credits = await run("aggregate_table", { metrics: ["sum:Amount"] });
    expect(credits).toMatchObject({ table: "table 1 of 2", rows_read: 3, tables_split: { after: { table: 2, line: 7, by: "gap" } } });
    expect(first(credits)["sum:Amount"]).toBe(10262.4);
    const debits = await run("aggregate_table", { metrics: ["sum:Amount"], table: 2 });
    expect(debits).toMatchObject({ table: "table 2 of 2", header_line: 7, rows_read: 3, tables_split: { before: { table: 1, line: 7, by: "gap" } } });
    expect(first(debits)["sum:Amount"]).toBe(7110.55);
  });

  it("splits at a gap the layout pass already found (two tables written one under the other)", async () => {
    const extracted = await extract(FIXTURES.gapApart());
    expect(extracted.text.split("\n")[6]).toBe("| Date | Description | Amount |");
    expect(extracted.tableGaps).toEqual([7]);
    const { run } = await opened(FIXTURES.gapApart());
    expect(first(await run("aggregate_table", { metrics: ["sum:Amount"] }))["sum:Amount"]).toBe(10262.4);
    expect(first(await run("aggregate_table", { metrics: ["sum:Amount"], table: 2 }))["sum:Amount"]).toBe(7110.55);
  });

  it("keeps a P&L's section rows (Operating, Marketing) in its one table: no header follows them", async () => {
    const extracted = await extract(FIXTURES.profitAndLoss());
    expect(extracted.text).toContain("| Operating |  |  |");
    expect(extracted.text).toContain("| Marketing |  |  |");
    const { run } = await opened(FIXTURES.profitAndLoss());
    const result = await run("aggregate_table", { metrics: ["sum:Q1", "sum:Q2"] });
    expect(result).toMatchObject({ table: "table 1 of 1", columns: ["Item", "Q1", "Q2"], rows_read: 7 });
    expect(first(result)).toMatchObject({ "sum:Q1": 1370, "sum:Q2": 1510 });
    expect(result.tables_split).toBeUndefined();
  });
});

describe("what decision 39 leaves as it was", () => {
  const rows = (from: number, count: number) => Array.from({ length: count }, (_, index) => [`Client ${from + index}`, String(100 * (from + index)), `2026-03-${String(1 + ((from + index) % 28)).padStart(2, "0")}`]);
  const running = (page: number): Item[] => [{ x: 60, y: 810, text: "ACME Ltd - Bank statement", size: 8 }, { x: 480, y: 30, text: `Page ${page} of 2`, size: 8 }];

  it("joins a long table whose header is repeated at the page break, as before (TOOLS-7)", async () => {
    const bytes = makePdf([[...running(1), ...table([["Client", "Amount", "Date"], ...rows(1, 40)])], [...running(2), ...table([["Client", "Amount", "Date"], ...rows(41, 10)])]]);
    const { run, meta } = await opened(bytes);
    expect(meta.tableJoins).toEqual([{ page: 2, lines: [45, 48] }]);
    expect(meta.tableGaps).toBeUndefined();
    const result = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
    expect(result).toMatchObject({ table: "table 1 of 1", rows_read: 50, repeated_header_rows: 1, pages: [1, 2] });
    expect(first(result)["sum:Amount"]).toBe(127_500);
    expect(result.tables_split).toBeUndefined();
  });

  it("drops a header repeated inside a table with no label row and no gap before it", async () => {
    const text = ["--- Page 1 ---", "| Client | Amount |", "| a | 1 |", "| b | 2 |", "| Client | Amount |", "| c | 3 |"].join("\n");
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf" } as DocumentMeta, text });
    expect(await aggregateTable(source, { metrics: ["sum:Amount"] })).toMatchObject({ tables: 1, rowsRead: 3, repeatedHeaders: 1, groups: [{ values: { "sum:Amount": 6 } }] });
  });

  it("does not split at a label row before a page break, where the next page repeats the header of a joined table", async () => {
    const text = ["--- Page 1 ---", "| Client | Amount |", "| a | 1 |", "| Subtotal |  |", "", "--- Page 2 ---", "| Client | Amount |", "| c | 3 |"].join("\n");
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf", tableJoins: [{ page: 2, lines: [5, 6] }] } as DocumentMeta, text });
    const result = await aggregateTable(source, { metrics: ["sum:Amount"] });
    expect(result).toMatchObject({ tables: 1, rowsRead: 3, repeatedHeaders: 1, groups: [{ values: { "sum:Amount": 4 } }] });
    expect(result.rows?.split).toBeUndefined();
  });

  it("splits only where a gap line is followed by a repeated header, and numbers the tables the same in the overview", async () => {
    const text = ["--- Page 1 ---", "| Client | Amount |", "| a | 1 |", "| Client 2 | 5 |", "| b | 2 |", "| Client | Amount |", "| c | 3 |"].join("\n");
    // Line 4 is after a gap but is no header; line 6 is a header after a gap.
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf", tableGaps: [4, 6] } as DocumentMeta, text });
    expect(await aggregateTable(source, { metrics: ["sum:Amount"] })).toMatchObject({ tables: 2, rowsRead: 3, repeatedHeaders: 0, groups: [{ values: { "sum:Amount": 8 } }] });
    expect(await aggregateTable(source, { metrics: ["sum:Amount"], table: 2 })).toMatchObject({ tables: 2, rowsRead: 1, headerLine: 6, groups: [{ values: { "sum:Amount": 3 } }] });
    expect((await overviewTables(source))?.tables).toEqual([
      { table: "table 1 of 2", lines: "2-5", header: "Client | Amount", rows: 3 },
      { table: "table 2 of 2", lines: "6-7", header: "Client | Amount", rows: 1 },
    ]);
  });

  it("keeps tableGaps in the metadata, moved by the pieces of split lines, and drops a list of another shape", () => {
    const fields = extractedMetaFields({ text: "", tableGaps: [3, 9] } as ExtractedText);
    expect(fields).toEqual({ tableGaps: [3, 9] });
    expect(storedMetaFields(fields, { keptLines: true, wrapped: 1, continued: [5] })).toEqual({ tableGaps: [3, 10] });
    expect(extractedMetaFields({ text: "", tableGaps: [9, 3] } as ExtractedText)).toEqual({});
    expect(extractedMetaFields({ text: "", tableGaps: ["3"] } as unknown as ExtractedText)).toEqual({});
  });
});

describe("the label-row rule in other documents' | cell | tables (decision 39)", () => {
  it("splits an HTML table at a row spanning the columns with a label, followed by the header again", async () => {
    const cells = (tag: string, row: string[]) => `<tr>${row.map((cell) => `<${tag}>${cell}</${tag}>`).join("")}</tr>`;
    const html = `<html><body><table>${cells("th", HEADER)}${CREDITS.map((row) => cells("td", row)).join("")}<tr><td colspan="3">Debits</td></tr>${cells("th", HEADER)}${DEBITS.map((row) => cells("td", row)).join("")}</table></body></html>`;
    const { run } = await opened(new TextEncoder().encode(html), "statement.html");
    const credits = await run("aggregate_table", { metrics: ["sum:Amount"] });
    expect(credits).toMatchObject({ table: "table 1 of 2", rows_read: 3, tables_split: { after: { table: 2, by: "label_row" } } });
    expect(first(credits)["sum:Amount"]).toBe(10262.4);
    const debits = await run("aggregate_table", { metrics: ["sum:Amount"], table: 2 });
    expect(debits).toMatchObject({ title: "Debits", rows_read: 3 });
    expect(first(debits)["sum:Amount"]).toBe(7110.55);
    const overview = await run("get_document_overview", {});
    expect((overview.tables as unknown[]).length).toBe(2);
  });

  it("splits a Markdown table the same way, and keeps a section row with no header after it", async () => {
    const text = ["| Item | Q1 |", "| --- | --- |", "| Revenue | 900 |", "| Operating |  |", "| Rent | 100 |", "| **Other** |  |", "| Item | Q1 |", "| Fees | 7 |"].join("\n");
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.md", format: "markdown" } as DocumentMeta, text });
    expect(await aggregateTable(source, { metrics: ["sum:Q1"] })).toMatchObject({ tables: 2, rowsRead: 3, groups: [{ values: { "sum:Q1": 1000 } }], rows: { split: { after: { table: 2, line: 6, by: "label_row" } } } });
    expect(await aggregateTable(source, { metrics: ["sum:Q1"], table: 2 })).toMatchObject({ title: "**Other**", rowsRead: 1, groups: [{ values: { "sum:Q1": 7 } }] });
  });
});
