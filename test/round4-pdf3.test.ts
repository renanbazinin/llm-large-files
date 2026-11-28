// Decision 52 (Nov 28, refines 39 and 50): in a PDF, a row with exactly one filled cell, in any
// column (text, or a year from 1900 to 2100, never an amount), followed by the header again starts
// a new table, gap or no gap. A row with two or more filled cells never starts one: after a gap,
// the new table starts at the repeated header itself, and the row above it (a Total row, a data
// row, a heading with a number in another cell) stays in the table above.
// The PDFs are written here, text placed at (x, y) in Helvetica, as test/round3-pdf2.test.ts
// writes its own.
import "./load-pdf-libraries.js";
import { describe, expect, it } from "vitest";
import { createLargeFiles, createPdfExtractor, MemoryDocumentStore } from "../src/index.js";
import { aggregateTable } from "../src/aggregate.js";
import { SearchableDocument } from "../src/search.js";
import { overviewTables } from "../src/table-profile.js";
import { splitResultFields } from "../src/table-splits.js";
import type { DocumentMeta } from "../src/types.js";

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
const overviewOf = async (run: (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) =>
  ((await run("get_document_overview", {})).tables as Array<{ table: string; lines: string; header: string; rows: number }>);
const pdfText = (lines: string[], tableGaps?: number[]) =>
  new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf", ...(tableGaps ? { tableGaps } : {}) } as DocumentMeta, text: ["--- Page 1 ---", ...lines].join("\n") });

describe("decision 52: a row with two or more filled cells below a gap never starts a table", () => {
  for (const extra of [16, 24]) {
    it(`keeps a Total row set off by a gap (+${extra} pt) in the table above, and starts table 2 at the header under it`, async () => {
      const bytes = makePdf([[title, ...table([HEADER, ...CREDITS], { y: 740 }), ...table([["Total", "", "10,262.40"], HEADER, ...DEBITS], { y: 740 - 4 * 16 - extra }), footer(500)]]);
      const extracted = await extract(bytes);
      const lines = extracted.text.split("\n");
      expect(lines[6]).toBe("| Total |  | 10,262.40 |");
      expect(lines[7]).toBe("| Date | Description | Amount |");
      expect(extracted.tableGaps).toEqual([7]);
      const { run } = await opened(bytes);
      const credits = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
      expect(credits).toMatchObject({ table: "table 1 of 2", columns: HEADER, rows_read: 4, tables_split: { after: { table: 2, line: 8, by: "gap" } } });
      expect(first(credits)).toMatchObject({ "sum:Amount": 10262.4, count: 3 });
      expect(credits.total_rows_left_out).toMatchObject([{ line: 7, label: "Total" }]);
      expect(credits.printed_total_check).toMatchObject([{ column: "Amount", line: 7, printed: 10262.4, match: true }]);
      const debits = await run("aggregate_table", { metrics: ["sum:Amount", "count"], table: 2 });
      expect(debits).toMatchObject({ table: "table 2 of 2", columns: HEADER, header_line: 8, rows_read: 3, tables_split: { before: { table: 1, line: 8, by: "gap" } } });
      expect(first(debits)).toMatchObject({ "sum:Amount": 7110.55, count: 3 });
      expect(debits.total_rows_left_out).toBeUndefined();
      expect((await overviewOf(run)).map((entry) => [entry.lines, entry.header])).toEqual([["3-7", "Date | Description | Amount"], ["8-11", "Date | Description | Amount"]]);
    });
  }

  it("keeps a data row set off by a gap in the table above, and starts table 2 at the header under it", async () => {
    const bytes = makePdf([[title, ...table([HEADER, ...CREDITS.slice(0, 2)], { y: 740 }), ...table([CREDITS[2]!, HEADER, ...DEBITS], { y: 740 - 3 * 16 - 16 }), footer(500)]]);
    const extracted = await extract(bytes);
    expect(extracted.tableGaps).toEqual([6]);
    const { run } = await opened(bytes);
    const credits = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
    expect(credits).toMatchObject({ table: "table 1 of 2", rows_read: 3, tables_split: { after: { table: 2, line: 7, by: "gap" } } });
    expect(first(credits)).toMatchObject({ "sum:Amount": 10262.4, count: 3 });
    const debits = await run("aggregate_table", { metrics: ["sum:Amount", "count"], table: 2 });
    expect(debits).toMatchObject({ table: "table 2 of 2", columns: HEADER, header_line: 7, rows_read: 3 });
    expect(first(debits)).toMatchObject({ "sum:Amount": 7110.55, count: 3 });
  });

  it("keeps a heading with a number in another cell ('| Debits |  | 2026 |') in table 1's rows: table 2 starts at the header below it", async () => {
    const bytes = makePdf([[title, ...table([HEADER, ...CREDITS], { y: 736 }), { x: 60, y: 642, text: "Debits" }, { x: 380, y: 642, text: "2026" }, ...table([HEADER, ...DEBITS], { y: 626 }), footer(530)]]);
    const extracted = await extract(bytes);
    const lines = extracted.text.split("\n");
    const at = lines.findIndex((line) => /Debits/.test(line));
    expect(lines[at]).toBe("| Debits |  | 2026 |");
    expect(extracted.tableGaps).toEqual([at + 1]);
    const { run } = await opened(bytes);
    // Two filled cells: no heading, so a row of table 1, its 2026 an amount like any other.
    const credits = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
    expect(credits).toMatchObject({ table: "table 1 of 2", columns: HEADER, rows_read: 4, tables_split: { after: { table: 2, line: at + 2, by: "gap" } } });
    expect(first(credits)).toMatchObject({ "sum:Amount": 12288.4, count: 4 });
    const debits = await run("aggregate_table", { metrics: ["sum:Amount", "count"], table: 2 });
    expect(debits).toMatchObject({ table: "table 2 of 2", columns: HEADER, header_line: at + 2, rows_read: 3, tables_split: { before: { table: 1, line: at + 2, by: "gap" } } });
    expect(debits.header_rows).toBeUndefined();
    expect(debits.title).toBeUndefined();
    expect(first(debits)).toMatchObject({ "sum:Amount": 7110.55, count: 3 });
    expect((await overviewOf(run)).map((entry) => entry.lines)).toEqual([`${at - 3}-${at + 1}`, `${at + 2}-${at + 5}`]);
  });

  it("does not start a table at a row of two filled cells with no gap, the header after it dropped as repeated", async () => {
    const source = pdfText(["| Client | Amount |", "| a | 1 |", "| Subtotal | 1 |", "| Client | Amount |", "| c | 3 |"]);
    const result = await aggregateTable(source, { metrics: ["count"] });
    expect(result).toMatchObject({ tables: 1, repeatedHeaders: 1 });
    expect(result.rows?.split).toBeUndefined();
    expect((await overviewTables(source))?.tables).toHaveLength(1);
  });

  it("carries a gap only to the row right under it", async () => {
    // Line 3 is below a gap, line 4 is data, line 5 repeats the header with no gap: dropped as repeated.
    const source = pdfText(["| Client | Amount |", "| a | 1 |", "| b | 2 |", "| c | 3 |", "| Client | Amount |", "| d | 4 |"], [4]);
    const result = await aggregateTable(source, { metrics: ["sum:Amount"] });
    expect(result).toMatchObject({ tables: 1, repeatedHeaders: 1, groups: [{ values: { "sum:Amount": 10 } }] });
  });

  it("does not carry a gap across the lines between two parts of a table joined across pages", async () => {
    const text = ["--- Page 1 ---", "| Client | Amount |", "| a | 1 |", "| Subtotal | 1 |", "", "--- Page 2 ---", "| Client | Amount |", "| c | 3 |"].join("\n");
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf", tableGaps: [4], tableJoins: [{ page: 2, lines: [5, 6] }] } as DocumentMeta, text });
    const result = await aggregateTable(source, { metrics: ["count"] });
    expect(result).toMatchObject({ tables: 1, repeatedHeaders: 1 });
    expect(result.rows?.split).toBeUndefined();
  });
});

describe("decision 52: a row with exactly one filled cell, in any column, then the header again, starts a table", () => {
  it("splits at a centered heading with even spacing (no gap), which becomes table 2's title", async () => {
    const H = ["Client", "Amount", "Date"];
    const rows = (from: number, count: number) => Array.from({ length: count }, (_, index) => [`Client ${from + index}`, String(100 * (from + index)), `2026-03-${String(1 + ((from + index) % 28)).padStart(2, "0")}`]);
    const running = (page: number): Item[] => [{ x: 60, y: 810, text: "ACME Ltd - Bank statement", size: 8 }, { x: 480, y: 30, text: `Page ${page} of 2`, size: 8 }];
    const bytes = makePdf([
      [...running(1), ...table([H, ...rows(1, 40)])],
      [...running(2), ...table([H, ...rows(41, 5)]), { x: 220, y: 760 - 6 * 16 - 8, text: "Refunds", size: 12 }, ...table([H, ...rows(100, 3)], { y: 760 - 7 * 16 - 16 })],
    ]);
    const { run, meta } = await opened(bytes);
    expect(meta.tableGaps).toBeUndefined();
    const first45 = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
    expect(first45).toMatchObject({ table: "table 1 of 2", rows_read: 45, tables_split: { after: { table: 2, by: "label_row" } } });
    expect(first(first45)).toMatchObject({ "sum:Amount": 103_500, count: 45 });
    const refunds = await run("aggregate_table", { metrics: ["sum:Amount", "count"], table: 2 });
    expect(refunds).toMatchObject({ table: "table 2 of 2", title: "Refunds", columns: H, rows_read: 3, tables_split: { before: { table: 1, by: "label_row" } } });
    expect(first(refunds)).toMatchObject({ "sum:Amount": 30_300, count: 3 });
    expect(JSON.stringify(first45.tables_split)).not.toMatch(/Refunds/);
    expect((await overviewOf(run)).map((entry) => entry.table)).toEqual(["table 1 of 2", "table 2 of 2"]);
  });

  it("splits at a heading in the middle or last column of a stored PDF table, with no gap", async () => {
    for (const label of ["|  | Debits |  |", "|  |  | Debits |", "|  |  | 2026 |"]) {
      const source = pdfText(["| Date | Description | Amount |", "| d1 | a | 1 |", "| d2 | b | 2 |", label, "| Date | Description | Amount |", "| d3 | c | 3 |"]);
      const result = await aggregateTable(source, { metrics: ["sum:Amount"] });
      expect(result, label).toMatchObject({ tables: 2, rowsRead: 2, groups: [{ values: { "sum:Amount": 3 } }], rows: { split: { after: { table: 2, line: 5, by: "label_row" } } } });
      expect(await aggregateTable(source, { metrics: ["sum:Amount"], table: 2 }), label).toMatchObject({ title: label.replace(/[| ]/g, ""), rowsRead: 1, groups: [{ values: { "sum:Amount": 3 } }] });
      expect((await overviewTables(source))?.tables?.map((entry) => entry.lines), label).toEqual(["2-4", "5-7"]);
    }
  });

  it("does not split at one filled cell that is an amount, or a number that is no year", async () => {
    for (const label of ["|  |  | 10,262.40 |", "|  |  | 2101 |", "| 12345 |  |  |"]) {
      const source = pdfText(["| Date | Description | Amount |", "| d1 | a | 1 |", label, "| Date | Description | Amount |", "| d3 | c | 3 |"]);
      const result = await aggregateTable(source, { metrics: ["count"] });
      expect(result, label).toMatchObject({ tables: 1, repeatedHeaders: 1 });
      expect(result.rows?.split, label).toBeUndefined();
    }
  });

  it("names the heading row in the note's words, never its text", async () => {
    const source = pdfText(["| Date | Description | Amount |", "| d1 | a | 1 |", "|  | Refunds |  |", "| Date | Description | Amount |", "| d3 | c | 3 |"]);
    const result = splitResultFields((await aggregateTable(source, { metrics: ["count"] })).rows?.split);
    expect(result.tables_split).toMatchObject({ after: { table: 2, line: 4, by: "label_row" } });
    const note = (result.tables_split as { note: string }).note;
    expect(note).toMatch(/a row with text in one cell only/);
    expect(note).not.toMatch(/Refunds/);
  });
});
