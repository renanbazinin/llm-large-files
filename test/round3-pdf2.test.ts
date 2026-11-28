// Decision 39's follow-ups (Nov 28, after the 0.99.15 build's second review):
// - decision 46: the split applies to PDF only. HTML, DOCX and Markdown tables keep the boundaries
//   their markup gives, so a report in sections stays one table;
// - a heading in the gap between two PDF tables that is not label-only (centered, or with a date or
//   number in another cell) is held as a label row is: the new table starts at it when the header
//   follows, and it goes back to the table above when not;
// - one blank row between two tables (a step of exactly twice the usual one) is a gap;
// - decision 50: a first-cell-only row holding a year (1900-2100), then the header again, starts a
//   new table too;
// - decision 49: the stand-in of a shortened `aggregate_table` result keeps `tables_split`.
// The PDFs are written here, text placed at (x, y) in Helvetica, as test/decide-pdf-split.test.ts
// writes its own.
import "./load-pdf-libraries.js";
import { describe, expect, it } from "vitest";
import { createLargeFiles, createPdfExtractor, MemoryDocumentStore, stubResult } from "../src/index.js";
import { aggregateTable } from "../src/aggregate.js";
import { SearchableDocument } from "../src/search.js";
import { overviewTables } from "../src/table-profile.js";
import type { DocumentMeta } from "../src/types.js";
import { word } from "./word-fixtures.js";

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
const heading = (x: number, text: string, y: number, size = 14): Item => ({ x, y, text, size });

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
  ((await run("get_document_overview", {})).tables as Array<{ table: string; lines: string; rows: number }>);

/** Credits, then Debits, read apart: each sums alone, split at `by`, and the overview agrees. */
async function expectTwoTables(bytes: Uint8Array, by: "gap" | "label_row") {
  const { run } = await opened(bytes);
  const credits = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
  expect(credits).toMatchObject({ table: "table 1 of 2", tables_in_file: 2, rows_read: 3, tables_split: { after: { table: 2, by } } });
  expect(first(credits)).toMatchObject({ "sum:Amount": 10262.4, count: 3 });
  const debits = await run("aggregate_table", { metrics: ["sum:Amount", "count"], table: 2 });
  expect(debits).toMatchObject({ table: "table 2 of 2", rows_read: 3, tables_split: { before: { table: 1, by } } });
  expect(first(debits)).toMatchObject({ "sum:Amount": 7110.55, count: 3 });
  const line = (debits.tables_split as { before: { line: number } }).before.line;
  expect((credits.tables_split as { after: { line: number } }).after.line).toBe(line);
  const tables = await overviewOf(run);
  expect(tables.map((entry) => entry.table)).toEqual(["table 1 of 2", "table 2 of 2"]);
  expect(Number(tables[1]!.lines.split("-")[0])).toBe(line);
  return { credits, debits, line };
}

describe("decision 46: the split applies to PDF tables only", () => {
  const cells = (tag: string, row: string[]) => `<tr>${row.map((cell) => `<${tag}>${cell}</${tag}>`).join("")}</tr>`;
  const regions = ["North", "South", "East"];

  it("keeps an HTML report in sections as one table: its grand total stays 900", async () => {
    const html = `<html><body><table>${regions.map((region, index) => `<tr><td colspan="2">Region ${region}</td></tr>${cells("th", ["Client", "Amount"])}${cells("td", [`c${index}a`, "100"])}${cells("td", [`c${index}b`, "200"])}`).join("")}</table></body></html>`;
    const { run } = await opened(new TextEncoder().encode(html), "report.html");
    const result = await run("aggregate_table", { metrics: ["sum:Amount"] });
    expect(result).toMatchObject({ table: "table 1 of 1", title: "Region North" });
    expect(first(result)["sum:Amount"]).toBe(900);
    expect(result.tables_split).toBeUndefined();
    expect((await overviewOf(run)).length).toBe(1);
  });

  it("keeps a DOCX table with a spanning label row and the header again as one table", async () => {
    const tc = (text: string, span?: number) => `<w:tc>${span ? `<w:tcPr><w:gridSpan w:val="${span}"/></w:tcPr>` : ""}<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
    const tr = (row: string[]) => `<w:tr>${row.map((cell) => tc(cell)).join("")}</w:tr>`;
    const body = `<w:tbl>${tr(HEADER)}${CREDITS.map(tr).join("")}<w:tr>${tc("Debits", 3)}</w:tr>${tr(HEADER)}${DEBITS.map(tr).join("")}</w:tbl>`;
    const { run } = await opened(await word(body), "statement.docx");
    const result = await run("aggregate_table", { metrics: ["sum:Amount"] });
    expect(result).toMatchObject({ table: "table 1 of 1" });
    expect(first(result)["sum:Amount"]).toBe(17372.95);
    expect(result.tables_split).toBeUndefined();
    expect((await overviewOf(run)).length).toBe(1);
  });

  it("keeps a Markdown table with a label row and the header again as one table, the header dropped as repeated", async () => {
    const text = ["| Item | Q1 |", "| --- | --- |", "| Revenue | 900 |", "| Operating |  |", "| Rent | 100 |", "| **Other** |  |", "| Item | Q1 |", "| Fees | 7 |"].join("\n");
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.md", format: "markdown" } as DocumentMeta, text });
    const result = await aggregateTable(source, { metrics: ["sum:Q1"] });
    expect(result).toMatchObject({ tables: 1, repeatedHeaders: 1, groups: [{ values: { "sum:Q1": 1007 } }] });
    expect(result.rows?.split).toBeUndefined();
    expect((await overviewTables(source))?.tables).toHaveLength(1);
  });

  it("does not split at listed gap lines in a document that is no PDF", async () => {
    const text = ["| Client | Amount |", "| --- | --- |", "| a | 1 |", "| Client | Amount |", "| c | 3 |"].join("\n");
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.md", format: "markdown", tableGaps: [4] } as DocumentMeta, text });
    expect(await aggregateTable(source, { metrics: ["sum:Amount"] })).toMatchObject({ tables: 1, groups: [{ values: { "sum:Amount": 4 } }] });
    expect((await overviewTables(source))?.tables).toHaveLength(1);
  });
});

describe("a heading in the gap between two PDF tables that is not label-only", () => {
  it("splits at a centered heading ('|  | Debits |  |'): the new table starts at the heading", async () => {
    const bytes = makePdf([[title, heading(220, "Credits", 760), ...table([HEADER, ...CREDITS], { y: 736 }), heading(220, "Debits", 642), ...table([HEADER, ...DEBITS], { y: 618 }), footer(530)]]);
    const extracted = await extract(bytes);
    const lines = extracted.text.split("\n");
    const at = lines.findIndex((line) => /Debits/.test(line));
    expect(lines[at]).toBe("|  | Debits |  |");
    expect(extracted.tableGaps).toEqual([at + 1]);
    const { credits, debits, line } = await expectTwoTables(bytes, "gap");
    expect(line).toBe(at + 1);
    expect(debits.title).toBe("Debits");
    expect(credits.repeated_header_rows).toBeUndefined();
    expect(JSON.stringify(credits.tables_split)).not.toMatch(/Debits/);
  });

  it("splits at a heading with a number in another cell ('| Debits |  | 2026 |'), whose number is no row of either table", async () => {
    const bytes = makePdf([[title, ...table([HEADER, ...CREDITS], { y: 736 }), heading(60, "Debits", 642, 10), heading(380, "2026", 642, 10), ...table([HEADER, ...DEBITS], { y: 626 }), footer(530)]]);
    const extracted = await extract(bytes);
    const lines = extracted.text.split("\n");
    const at = lines.findIndex((line) => /Debits/.test(line));
    expect(lines[at]).toBe("| Debits |  | 2026 |");
    expect(extracted.tableGaps).toEqual([at + 1]);
    const { run } = await opened(bytes);
    const credits = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
    expect(credits).toMatchObject({ table: "table 1 of 2", rows_read: 3, tables_split: { after: { table: 2, line: at + 1, by: "gap" } } });
    expect(first(credits)).toMatchObject({ "sum:Amount": 10262.4, count: 3 });
    const overview = await overviewOf(run);
    expect(overview.map((entry) => entry.lines)).toEqual([`${at - 3}-${at}`, `${at + 1}-${at + 5}`]);
    // Table 2 starts at the heading. With text in two of its cells it is no title row: aggregate_table
    // takes it as the upper row of a header of two, so the columns are named "Debits / Date" and on.
    const debits = await run("aggregate_table", { metrics: ["sum:Amount", "count"], table: 2 });
    expect(debits).toMatchObject({ table: "table 2 of 2", rows_read: 3, header_line: at + 2, header_rows: 2, columns: ["Debits / Date", "Debits / Description", "2026 / Amount"], tables_split: { before: { table: 1, line: at + 1, by: "gap" } } });
    expect(Object.values(first(debits))).toEqual(expect.arrayContaining([7110.55, 3]));
  });

  it("gives a held gap row back to the table above when no header follows it", async () => {
    // Line 4 sits below a gap and is no header and no label row; the row after it is data.
    const text = ["--- Page 1 ---", "| Client | Amount |", "| a | 1 |", "|  | b | 2 |", "| c | 3 |", "| Client | Amount |", "| d | 4 |"].join("\n");
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf", tableGaps: [4] } as DocumentMeta, text });
    const result = await aggregateTable(source, { metrics: ["count"] });
    expect(result).toMatchObject({ tables: 1, rowsRead: 4, repeatedHeaders: 1 });
    expect(result.rows?.split).toBeUndefined();
    expect((await overviewTables(source))?.tables).toEqual([{ table: "table 1 of 1", lines: "2-7", header: "Client | Amount", rows: 4 }]);
  });

  it("splits at a held gap row followed by the header, in aggregate_table and the overview alike", async () => {
    const text = ["--- Page 1 ---", "| Client | Amount |", "| a | 1 |", "| b | 2 |", "|  | Second |", "| Client | Amount |", "| c | 3 |"].join("\n");
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf", tableGaps: [5] } as DocumentMeta, text });
    expect(await aggregateTable(source, { metrics: ["sum:Amount"] })).toMatchObject({ tables: 2, rowsRead: 2, groups: [{ values: { "sum:Amount": 3 } }], rows: { split: { after: { table: 2, line: 5, by: "gap" } } } });
    expect(await aggregateTable(source, { metrics: ["sum:Amount"], table: 2 })).toMatchObject({ tables: 2, title: "Second", rowsRead: 1, groups: [{ values: { "sum:Amount": 3 } }], rows: { split: { before: { table: 1, line: 5, by: "gap" } } } });
    expect((await overviewTables(source))?.tables?.map((entry) => entry.lines)).toEqual(["2-4", "5-7"]);
  });
});

describe("one blank row between two PDF tables is a gap", () => {
  it("lists the second header as a gap and splits there, the rows a step of exactly two apart", async () => {
    const bytes = makePdf([[title, ...table([HEADER, ...CREDITS], { y: 740 }), ...table([HEADER, ...DEBITS], { y: 740 - 4 * 16 - 16 }), footer(500)]]);
    const extracted = await extract(bytes);
    const lines = extracted.text.split("\n");
    expect(lines[6]).toBe("| Date | Description | Amount |");
    expect(extracted.tableGaps).toEqual([7]);
    const { line } = await expectTwoTables(bytes, "gap");
    expect(line).toBe(7);
  });

  it("lists no gap in a table of even rows", async () => {
    const extracted = await extract(makePdf([[title, ...table([HEADER, ...CREDITS, ...DEBITS], { y: 740 }), footer(560)]]));
    expect(extracted.tableGaps).toBeUndefined();
  });
});

describe("decision 50: a year row followed by the header again starts a new table", () => {
  it("splits at '| 2025 |  |', which aggregate_table takes for the new table's title", async () => {
    const text = ["--- Page 1 ---", "| Client | Amount |", "| a | 1 |", "| b | 2 |", "| 2025 |  |", "| Client | Amount |", "| c | 3 |"].join("\n");
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf" } as DocumentMeta, text });
    expect(await aggregateTable(source, { metrics: ["sum:Amount"] })).toMatchObject({ tables: 2, rowsRead: 2, groups: [{ values: { "sum:Amount": 3 } }], rows: { split: { after: { table: 2, line: 5, by: "label_row" } } } });
    expect(await aggregateTable(source, { metrics: ["sum:Amount"], table: 2 })).toMatchObject({ title: "2025", rowsRead: 1, groups: [{ values: { "sum:Amount": 3 } }] });
    expect((await overviewTables(source))?.tables?.map((entry) => entry.lines)).toEqual(["2-4", "5-7"]);
  });

  it("splits a PDF at a year row between two tables", async () => {
    const bytes = makePdf([[title, ...table([HEADER, ...CREDITS, ["2025", "", ""], HEADER, ...DEBITS], { y: 736 }), footer(530)]]);
    const { debits } = await expectTwoTables(bytes, "label_row");
    expect(debits.title).toBe("2025");
  });

  it("keeps a first-cell number that is no year, and a year row with no header after it, in the table", async () => {
    const text = ["--- Page 1 ---", "| Client | Amount |", "| a | 1 |", "| 2025 |  |", "| b | 2 |", "| 12345 |  |", "| Client | Amount |", "| c | 3 |"].join("\n");
    const source = new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf" } as DocumentMeta, text });
    const result = await aggregateTable(source, { metrics: ["sum:Amount"] });
    expect(result).toMatchObject({ tables: 1, repeatedHeaders: 1, groups: [{ values: { "sum:Amount": 6 } }] });
    expect(result.rows?.split).toBeUndefined();
  });
});

describe("decision 49: the stand-in of a shortened aggregate_table result keeps tables_split", () => {
  it("keeps the split's table and line numbers and its note, which quotes no cell", async () => {
    const bytes = makePdf([[title, heading(60, "Credits", 760), ...table([HEADER, ...CREDITS], { y: 736 }), heading(60, "Debits", 642), ...table([HEADER, ...DEBITS], { y: 618 }), footer(530)]]);
    const { run, meta } = await opened(bytes);
    const result = await run("aggregate_table", { metrics: ["sum:Amount"], group_by: "Description" });
    expect(result.tables_split).toMatchObject({ after: { table: 2, by: "label_row" } });
    const call = { name: "aggregate_table", args: { document_id: meta.id, metrics: ["sum:Amount"], group_by: "Description" } };
    const big = { ...result, groups: Array.from({ length: 60 }, (_, index) => ({ group: { Description: `item ${index}` }, "sum:Amount": index, lines: [index + 2] })) };
    const stub = stubResult(call, big)!;
    expect(stub.dropped).toBe(true);
    expect(stub.tables_split).toEqual(result.tables_split);
    expect(JSON.stringify(stub.tables_split)).not.toMatch(/Debits|Credits/);
  });
});
