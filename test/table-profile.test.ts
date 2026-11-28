// The tables of a document at a glance (src/table-profile.ts, new in 0.99.15): each table listed by
// get_document_overview with its header and rows (TOOLS-10), the overview of wide rows cut by lines
// before it is cut as JSON, and the profile of a CSV file's or a workbook's tables on its card (S10).
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskEvent, type ToolResult } from "../src/index.js";
import { profileLines, profileTables } from "../src/table-profile.js";
import { calls, fakeModel, says, utf8 } from "./fake-model.js";
import { p, W, word } from "./word-fixtures.js";

const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const letter = (index: number) => String.fromCharCode(65 + index);
const cell = (value: string | number, ref: string) => (typeof value === "number" ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`);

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

const docxTable = (rows: string[][]) => `<w:tbl>${rows.map((row) => `<w:tr>${row.map((text) => `<w:tc>${p(text)}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;

async function open(name: string, bytes: Uint8Array) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const meta = await files.ingest({ name, bytes });
  return { files, meta, overview: (limit?: number) => files.tools([meta]).executeWithFiles("get_document_overview", { document_id: meta.id }, limit ? { maxResultCharacters: limit } : {}).then((output) => output.result) };
}

type Listed = { table: string; lines: string; header?: string; rows: number };
const tablesOf = (result: ToolResult) => result.tables as Listed[] | undefined;

describe("get_document_overview lists each table (TOOLS-10)", () => {
  it("lists the sheets of a workbook with their header and rows, a title row left out", async () => {
    const { overview } = await open("book.xlsx", await workbook([
      { name: "Sales", rows: [["Sales 2026"], ["Region", "Amount"], ["North", 100], ["South", 200], ["East", 300]] },
      { name: "Raw", rows: [[1, 2], [3, 4]] },
    ]));
    expect(tablesOf(await overview())).toEqual([
      { table: "Sheet 1: Sales", lines: "1-7", header: "Region | Amount", rows: 3 },
      { table: "Sheet 2: Raw", lines: "9-12", rows: 2 },
    ]);
  });

  it("lists the tables of a DOCX file and of Markdown, and the CSV file", async () => {
    const docx = await open("report.docx", await word(`${p("Budget")}${docxTable([["Dept", "Q1"], ["Ops", "10"], ["IT", "30"]])}${p("Staff")}${docxTable([["Name", "Role"], ["Dana", "Lead"]])}`));
    expect(tablesOf(await docx.overview())?.map(({ table, header, rows }) => ({ table, header, rows }))).toEqual([
      { table: "table 1 of 2", header: "Dept | Q1", rows: 2 },
      { table: "table 2 of 2", header: "Name | Role", rows: 1 },
    ]);
    const markdown = await open("notes.md", utf8("# Notes\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\ntext\n"));
    expect(tablesOf(await markdown.overview())).toEqual([{ table: "table 1 of 1", lines: "3-6", header: "a | b", rows: 2 }]);
    const csv = await open("orders.csv", utf8("Orders export\nOrder,Region\n1,North\n2,South\n"));
    expect(tablesOf(await csv.overview())).toEqual([{ table: "the CSV file", lines: "1-4", header: "Order | Region", rows: 2 }]);
    // A log has no tables, and the overview no `tables`.
    const log = await open("app.log", utf8("2026-11-10T10:00:00Z INFO start\n2026-11-10T10:00:01Z ERROR boom\n"));
    expect((await log.overview()).tables).toBeUndefined();
  });

  it("cuts the lines of a table of wide rows before it cuts the result as JSON", async () => {
    const wide = (index: number) => `${index},${"x".repeat(1_900)}`;
    const { overview } = await open("wide.csv", utf8(["id,text", ...Array.from({ length: 60 }, (_, index) => wide(index))].join("\n")));
    const result = await overview(20_000);
    expect(result.truncated).toBeUndefined();
    expect(result.lines_cut).toMatch(/^Lines longer than \d+ characters are cut here/);
    expect(String(result.first_lines).split("\n")).toHaveLength(30);
    expect(tablesOf(result)).toEqual([{ table: "the CSV file", lines: "1-61", header: "id | text", rows: 60 }]);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(20_000);
    // Room for even less: fewer lines, still fields.
    const tight = await overview(3_000);
    expect(tight.truncated).toBeUndefined();
    expect(String(tight.first_lines).split("\n")).toHaveLength(10);
    // A result that fits is as it was: no line cut.
    const narrow = await open("narrow.csv", utf8(["id,text", ...Array.from({ length: 60 }, (_, index) => `${index},short`)].join("\n")));
    expect((await narrow.overview()).lines_cut).toBeUndefined();
  });
});

describe("profiles of tables on the card (S10)", () => {
  it("profiles each column: its type, distinct values, smallest and largest, commonest values", async () => {
    const rows = ["Orders export", "Date,Region,Amount,Customer,Note"];
    for (let index = 0; index < 40; index++) rows.push(`2026-03-${String((index % 28) + 1).padStart(2, "0")},${["North", "South", "East"][index % 3]},${(index + 1) * 10},C${index},${index % 2 ? "x" : ""}`);
    const profile = await profileTables(rows, "csv");
    expect(profile).toEqual({
      tables: [{
        table: "the CSV file",
        rows: 40,
        columns: [
          { name: "Date", type: "date", filled: 40, distinct: 28, min: "2026-03-01", max: "2026-03-28" },
          { name: "Region", type: "text", filled: 40, distinct: 3, top: [["North", 14], ["South", 13], ["East", 13]] },
          { name: "Amount", type: "number", filled: 40, distinct: 40, min: 10, max: 400 },
          { name: "Customer", type: "text", filled: 40, distinct: 40 },
          { name: "Note", type: "text", filled: 20, distinct: 1, top: [["x", 20]] },
        ],
      }],
    });
    expect(profileLines(profile)).toEqual([
      "Tables (each column: its type, how many different values, smallest to largest, commonest values):",
      "  the CSV file: 40 rows; Date (date, 28 values, 2026-03-01 to 2026-03-28), Region (text, 3 values: North ×14, South ×13, East ×13), Amount (number, 40 values, 10 to 400), Customer (text, 40 values), Note (text, 1 value: x ×20)",
    ]);
  });

  it("caps distinct values, tables and columns, and reads a workbook's sheets with their headers", async () => {
    const many = ["id,code", ...Array.from({ length: 1_500 }, (_, index) => `${index},K${index}`)];
    const capped = (await profileTables(many, "csv"))!.tables[0]!.columns[1]!;
    expect(capped).toEqual({ name: "code", type: "text", filled: 1_500, distinct: 1_000, distinctCapped: true });
    expect(profileLines({ tables: [{ table: "t", rows: 1, columns: [capped] }] })[1]).toContain("code (text, over 1,000 values)");
    const sheets: string[] = [];
    for (let sheet = 1; sheet <= 12; sheet++) sheets.push(`## Sheet ${sheet}: S${sheet}`, `Columns: ${Array.from({ length: 14 }, (_, index) => letter(index)).join(", ")}`, `Row 1: | ${Array.from({ length: 14 }, (_, index) => `c${index}`).join(" | ")} |`, `Row 2: | ${Array.from({ length: 14 }, (_, index) => index).join(" | ")} |`, "");
    const profile = (await profileTables(sheets, "xlsx"))!;
    expect(profile.tables).toHaveLength(10);
    expect(profile.tablesNotProfiled).toBe(2);
    expect(profile.tables[0]).toMatchObject({ table: "Sheet 1: S1", rows: 1, columnsNotProfiled: 2 });
    expect(profile.tables[0]!.columns.map((column) => column.name)).toEqual(Array.from({ length: 12 }, (_, index) => `c${index}`));
    expect(profileLines(profile).at(-1)).toBe("  and 2 more tables");
    // A sheet without a header names its columns by their letters, as aggregate_table does.
    const lettered = (await profileTables(["## Sheet 1: N", "Columns: A, B", "Row 1: | 1 | 2 |", "Row 2: | 3 | 4 |"], "xlsx"))!;
    expect(lettered.tables[0]!.columns.map((column) => [column.name, column.min, column.max])).toEqual([["A", 1, 3], ["B", 2, 4]]);
    expect(await profileTables(["# Title", "text"], "markdown")).toBeUndefined();
  });

  it("puts the profile on the card of a CSV file, keeps it in the metadata, and keeps it out of events without eventResults", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const csv = ["Region,Amount", ...Array.from({ length: 30 }, (_, index) => `${index % 2 ? "Secretland" : "Openland"},${index}`)].join("\n");
    const meta = await files.ingest({ name: "sales.csv", bytes: utf8(csv) });
    expect(meta.tableProfile?.tables[0]?.columns[0]).toMatchObject({ name: "Region", top: [["Openland", 15], ["Secretland", 15]] });
    const card = (await files.prepare([meta.id], { tokens: 0, bytes: 0 })).blocks.get(meta.id);
    expect(card).toContain("  the CSV file: 30 rows; Region (text, 2 values: Openland ×15, Secretland ×15), Amount (number, 30 values, 0 to 29)");
    const model = fakeModel([calls([{ id: "c1", name: "search_document", args: { document_id: meta.id, query: "Openland", mode: "exact" } }]), says("Done.")]);
    for (const eventResults of [false, true]) {
      const events: AskEvent[] = [];
      await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Regions?" }], onEvent: (event) => events.push(event), eventResults });
      const seen = JSON.stringify(events);
      // The values of the profile reach an event only with eventResults, in the plan's metadata.
      expect(seen.includes("Secretland"), `eventResults ${eventResults}`).toBe(eventResults);
    }
  });

  it("gives no profile to a document of another format, and the card no Tables line", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ name: "notes.docx", bytes: await word(`${p("Hello")}${docxTable([["a", "b"], ["1", "2"]])}`) });
    expect(meta.tableProfile).toBeUndefined();
    expect((await files.prepare([meta.id], { tokens: 0, bytes: 0 })).blocks.get(meta.id)).not.toContain("Tables (");
    expect(W).toContain("wordprocessingml");
  });
});
