// Where the hits of a search sit (SEARCH-SECTION, src/search-sections.ts, new in 0.99.15): the
// section of a hit from a list known to be complete, and the header rows of its table by the rule
// aggregate_table decides them by, each left out when it is not known.
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type DocumentMeta, type ToolResult } from "../src/index.js";
import { aggregateTable } from "../src/aggregate.js";
import { MAX_OUTLINE_ENTRIES } from "../src/analyze.js";
import { SearchableDocument } from "../src/search.js";
import { headerRowsOf, locationsOf } from "../src/search-sections.js";
import { pipeCells, sheetRowOf, splitCsvLine, tableKindOf } from "../src/table-rows.js";
import type { DocumentFormat } from "../src/types.js";
import { utf8 } from "./fake-model.js";

const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const letter = (index: number) => String.fromCharCode(65 + index);
const cell = (value: string | number, ref: string) => (typeof value === "number" ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`);

/** A workbook of the sheets given, each with its rows (a number stays a number). */
async function workbook(sheets: Array<{ name: string; rows: Array<Array<string | number>> }>): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${R}"><sheets>${sheets.map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${R}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`);
  sheets.forEach((sheet, index) => {
    zip.file(`xl/worksheets/sheet${index + 1}.xml`, `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet.rows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cell(value, `${letter(c)}${r + 1}`)).join("")}</row>`).join("")}</sheetData></worksheet>`);
  });
  return zip.generateAsync({ type: "uint8array" });
}

async function open(name: string, bytes: Uint8Array) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const meta = await files.ingest({ name, bytes });
  const tools = files.tools([meta]);
  return { meta, search: (args: Record<string, unknown>) => tools.execute("search_document", { document_id: meta.id, mode: "exact", ...args }) };
}

type Hit = { line: number; section?: string };
const hitsOf = (result: ToolResult) => (result.matches ?? []) as Hit[];
const doc = (format: DocumentFormat, text: string, meta: Partial<DocumentMeta> = {}) => new SearchableDocument({ meta: { id: "doc_s", name: `t.${format}`, format, outline: [], ...meta } as never, text });

describe("the section of a hit (SEARCH-SECTION)", () => {
  it("names the sheet of a hit in a workbook of 450 sheets, whose outline holds 400 of them", async () => {
    const sheets = Array.from({ length: 450 }, (_, index) => ({ name: `S${index + 1}`, rows: [["Name", "Amount"], [`item-${index + 1}`, index + 1]] }));
    const { meta, search } = await open("many.xlsx", await workbook(sheets));
    // The outline was sampled: sheet 9 is not in it.
    expect(meta.outline).toHaveLength(MAX_OUTLINE_ENTRIES);
    expect(meta.outline.some((entry) => entry.title === "Sheet 9: S9")).toBe(false);
    for (const sheet of [9, 400, 450]) {
      const result = await search({ query: `item-${sheet}`, whole_word: true });
      expect(hitsOf(result).map((hit) => hit.section)).toEqual([`Sheet ${sheet}: S${sheet}`]);
      // Its header row is the sheet's own, found from the sheets of the text.
      expect((result.table_headers as Array<{ text: string }>).map((header) => header.text)).toEqual(["Row 1: | Name | Amount |"]);
    }
  }, 30_000);

  it("gives the sheet from the outline when it lists every sheet, as before", async () => {
    const { search } = await open("two.xlsx", await workbook([{ name: "North", rows: [["Name"], ["a"]] }, { name: "South", rows: [["Name"], ["b"]] }]));
    expect(hitsOf(await search({ query: "b" , whole_word: true }))).toEqual([expect.objectContaining({ section: "Sheet 2: South" })]);
  });

  it("leaves the section out when the outline of a document was sampled, and gives it when the outline is whole", async () => {
    const headings = (count: number) => Array.from({ length: count }, (_, index) => `## Part ${index + 1}\n\nNeedle ${index + 1} here.\n`).join("\n");
    const sampled = await open("long.md", utf8(headings(450)));
    expect(sampled.meta.outline).toHaveLength(MAX_OUTLINE_ENTRIES);
    expect(hitsOf(await sampled.search({ query: "Needle 9 here" }))[0]!.section).toBeUndefined();
    const whole = await open("short.md", utf8(headings(20)));
    expect(hitsOf(await whole.search({ query: "Needle 9 here" }))[0]!.section).toBe("Part 9");
  });
});

describe("the header rows of a hit's table (SEARCH-SECTION)", () => {
  it("skips a sheet's title row, and gives no header to a sheet whose first row holds numbers", async () => {
    const { search } = await open("titled.xlsx", await workbook([
      { name: "Report", rows: [["Sales report 2026"], ["Region", "Amount"], ["North", 100], ["South", 200]] },
      { name: "Raw", rows: [[1, 2], [3, 4], [5, 6]] },
    ]));
    const titled = await search({ query: "South", whole_word: true });
    expect(titled.table_headers).toEqual([{ line: 4, text: "Row 2: | Region | Amount |" }]);
    const raw = await search({ query: "5", whole_word: true });
    expect(hitsOf(raw)).toHaveLength(1);
    expect(raw.table_headers).toBeUndefined();
    // A hit on the header itself gives none.
    expect((await search({ query: "Region", whole_word: true })).table_headers).toBeUndefined();
  });

  it("gives a header of two rows, as aggregate_table joins them", async () => {
    const { search } = await open("two-rows.xlsx", await workbook([{ name: "Q", rows: [["", "Q1", "Q1"], ["Region", "January", "February"], ["North", 10, 20]] }]));
    expect(((await search({ query: "North", whole_word: true })).table_headers as Array<{ line: number }>).map((header) => header.line)).toEqual([3, 4]);
  });

  it("skips the title row of a CSV file", async () => {
    const titled = await open("orders.csv", utf8("Orders export - November 2026\nOrder,Region,Amount\n41877,South,93.70\n41878,North,10\n"));
    expect((await titled.search({ query: "41877" })).table_headers).toEqual([{ line: 2, text: "Order,Region,Amount" }]);
    const plain = await open("plain.csv", utf8("Order,Region,Amount\n41877,South,93.70\n"));
    expect((await plain.search({ query: "41877" })).table_headers).toEqual([{ line: 1, text: "Order,Region,Amount" }]);
  });

  it("finds the header of a | cell | table below its title row, and none for a table of numbers", async () => {
    const text = ["Intro", "", "| Budget 2026 | | |", "| Dept | Q1 | Q2 |", "|---|---|---|", "| Ops | 10 | 20 |", "| IT | 30 | 40 |", "", "| 1 | 2 |", "| 3 | 4 |"].join("\n");
    const { search } = await open("tables.md", utf8(text));
    expect((await search({ query: "IT" , whole_word: true })).table_headers).toEqual([{ line: 4, text: "| Dept | Q1 | Q2 |" }]);
    expect((await search({ query: "| 3 |" })).table_headers).toBeUndefined();
  });
});

describe("the header rule, held to aggregate_table's", () => {
  const tables: Array<{ format: DocumentFormat; text: string }> = [
    { format: "csv", text: "a,b\n1,2\n" },
    { format: "csv", text: "Title only\na,b\n1,2\n" },
    { format: "csv", text: "a,b\nx,y\n1,2\n" },
    { format: "xlsx", text: "## Sheet 1: S\nColumns: A, B\nRow 1: | Name | Amount |\nRow 2: | x | 5 |" },
    { format: "xlsx", text: "## Sheet 1: S\nColumns: A, B\nRow 1: | Sales 2026 | |\nRow 2: | Name | Amount |\nRow 3: | x | 5 |" },
    { format: "xlsx", text: "## Sheet 1: S\nColumns: A, B, C\nRow 1: | | Q1 | Q1 |\nRow 2: | Region | Jan | Feb |\nRow 3: | North | 1 | 2 |" },
    { format: "xlsx", text: "## Sheet 1: S\nColumns: A, B\nRow 1: | 2026 | 2027 |\nRow 2: | 5 | 6 |" },
    { format: "xlsx", text: "## Sheet 1: S\nColumns: A, B\nRow 1: | 1 | 2 |\nRow 2: | 3 | 4 |" },
    { format: "xlsx", text: "## Sheet 1: S\nColumns: A, B\nRow 1: | a | b |\nRow 2: | c | d |" },
    { format: "markdown", text: "| Title | |\n| x | y |\n| 1 | 2 |" },
    { format: "markdown", text: "| a | b |\n|---|---|\n| 1 | 2 |" },
  ];
  it("decides the header line aggregate_table decides, on every table of the list", async () => {
    for (const { format, text } of tables) {
      const document = doc(format, text);
      const aggregated = await aggregateTable(document, {});
      const kind = tableKindOf(format);
      const lines = text.split("\n");
      const rows = lines.flatMap((line, index) => {
        if (kind === "csv") return line.trim() ? [{ cells: splitCsvLine(line, ",").fields, line: index + 1 }] : [];
        if (kind === "sheets") {
          const row = sheetRowOf(line);
          return row ? [{ cells: pipeCells(row.cells), line: index + 1 }] : [];
        }
        return /^\|.*\|$/.test(line) && !/^\|[-|: ]+\|$/.test(line) ? [{ cells: pipeCells(line), line: index + 1 }] : [];
      });
      const header = headerRowsOf(rows, kind);
      expect(header.at(-1)?.line ?? 0, `${format}: ${JSON.stringify(text)}`).toBe(aggregated.headerLine);
      expect(header.length, `${format}: ${JSON.stringify(text)}`).toBe(aggregated.headerRows);
    }
  });

  it("reads a workbook's sheets from its text when the outline is short of them", async () => {
    const text = ["## Sheet 1: A", "Columns: A", "Row 1: | Name |", "Row 2: | x |", "", "## Sheet 2: B", "Columns: A", "Row 1: | Name |", "Row 2: | y |"].join("\n");
    // An outline that lists one sheet of two (as a sampled one may): the text is read.
    const document = doc("xlsx", text, { pages: 2, outline: [{ line: 1, level: 2, title: "Sheet 1: A" }] });
    const where = await locationsOf(document, [{ line: 9, text: "Row 2: | y |" }]);
    expect(where.section(9)).toBe("Sheet 2: B");
    expect(where.headers).toEqual([{ line: 8, text: "Row 1: | Name |" }]);
  });
});
