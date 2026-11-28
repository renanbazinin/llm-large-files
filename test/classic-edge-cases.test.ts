// The classic edge cases of SheetJS, openpyxl, pdfplumber and DuckDB (guardrail 4 of 0.99.15),
// each pinned by one small test. The verification of 0.99.15 found these right by probe but with no
// unit test. The cases that already have a test are named here, with where, and not repeated:
//
// - Excel's serial 60 (the 1900 leap-year bug): test/table-dates.test.ts "writes serial 60 as Excel
//   shows it, 1900-02-29, …"; test/tables-numbers.test.ts "writes serial 60 as 1900-02-29, …".
// - Serial 0 and negative serials: test/review-fixes-0.99.15.test.ts "writes a fullCalcOnLoad cached
//   0 of a date formula as its formula, …" (excelDate(0) is 1900-01-00, -3 stays a number);
//   test/verify-0.8-xlsx.test.ts "is written as 00:00, not as a date in 1899".
// - The 1904 date system: test/table-dates.test.ts "counts from 1 January 1904 in the 1904 date
//   system, …" and "writes date cells of both date systems, …".
// - Time-only cells and elapsed times: test/formats-0.8.test.ts "tells dates, times and percentages
//   from their number formats"; test/verify-0.8-xlsx.test.ts "tells a format of elapsed hours, …".
// - [$-409] and [$-40D] locale codes: test/formats-0.8.test.ts "tells dates, times and percentages
//   from their number formats"; test/tables-numbers.test.ts "writes the formats on the Columns line, …".
// - Parentheses negatives and multi-section formats ("#,##0;(#,##0)"): test/tables-numbers.test.ts
//   "keeps what is not a number undefined" and "renders a safe part of the format language";
//   test/review-fixes-0.99.15.test.ts "reads US$, the fullwidth yen, …".
// - NBSP thousands: test/tables-numbers.test.ts "reads every Hebrew and Swedish form Node's Intl
//   writes, currency included". U+2212 and other minus signs: "reads CLDR's lenient minus signs, and
//   not the em dash". A trailing minus: "reads a minus after the number, …". LRM/RLM around a
//   currency and a minus: "ignores direction marks anywhere, as ICU does"; test/table-totals.test.ts
//   "reads negative amounts written with direction marks and a minus sign (RTL exports)".
// - inlineStr cells: most workbooks built in test/tables-numbers.test.ts. Rich-text shared strings
//   (<r> runs) and phonetic runs (<rPh>) left out: test/formats-0.8.test.ts "writes each sheet with
//   its rows, values as Excel shows them", which also writes an error cell (#DIV/0!) as text.
// - Shared formulas: test/tables-numbers.test.ts "expands a shared formula into its other cells when
//   they hold no value (TXT-10)"; test/review-fixes-0.99.15.test.ts "moves whole-column and whole-row
//   references of a shared formula". Array formulas: test/tables-numbers.test.ts "leaves out the
//   cached zeros of every cell of an array formula, …".
// - Hidden sheets: test/formats-0.8.test.ts "writes each sheet with its rows, …" (state="hidden").
// - Sheet names differing by case: test/structure-0.99.15.test.ts "takes the exact name first,
//   ignoring case, …".
// - A <dimension> that lies: test/structure-0.99.15.test.ts "takes the Columns line from the widest
//   row, …". No dimension and sparse r attributes: test/formats-0.8.test.ts "reads a sheet without a
//   dimension, sparse rows and columns past Z".
// - CSV quoted newlines: test/aggregate.test.ts "sums, averages and counts a CSV by group, with quoted
//   fields across lines". Semicolons with a decimal comma: "finds the separator of a CSV file, …".
// - PDF tables across pages with a repeated header, over running headers and footers:
//   test/pdf-joins.test.ts "joins a table whose header is repeated on the next page, over the running
//   header and footer, …" and "reads S1 as one table of 50 rows, …"; running headers and footers in
//   the rest of that file.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "../src/index.js";
import { chooseSheet } from "../src/table-rows.js";
import { parseNumber } from "../src/table-numbers.js";
import { dateFormatOrder, formatKind } from "../src/xlsx.js";
import { read, REL, RELS, S, zip } from "./xlsx-fixtures.js";

type Sheet = { name: string; state?: string; data: string; extra?: string };
/** A workbook of these sheets, with these shared strings (as XML) and number formats (one style each, from 1). */
function book(sheets: Sheet[], options: { stringsXml?: string; formats?: string[]; calcPr?: string } = {}): Promise<Uint8Array> {
  const formats = options.formats ?? [];
  return zip({
    "xl/workbook.xml": `<workbook ${S}><sheets>${sheets.map((sheet, i) => `<sheet name="${sheet.name}" sheetId="${i + 1}" r:id="rId${i + 1}"${sheet.state ? ` state="${sheet.state}"` : ""}/>`).join("")}</sheets>${options.calcPr ?? ""}</workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    ...Object.fromEntries(sheets.map((sheet, i) => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet ${S}><sheetData>${sheet.data}</sheetData>${sheet.extra ?? ""}</worksheet>`])),
    ...(options.stringsXml ? { "xl/sharedStrings.xml": `<sst ${S}>${options.stringsXml}</sst>` } : {}),
    ...(formats.length ? { "xl/styles.xml": `<styleSheet ${S}><numFmts>${formats.map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${code}"/>`).join("")}</numFmts><cellXfs><xf numFmtId="0"/>${formats.map((_, i) => `<xf numFmtId="${164 + i}"/>`).join("")}</cellXfs></styleSheet>` } : {}),
  });
}
const text = (value: string, ref: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
const num = (value: number, ref: string) => `<c r="${ref}"><v>${value}</v></c>`;
const head = `<row r="1">${text("Item", "A1")}${text("Amount", "B1")}</row>`;
const data = (sheet: string) => [{ name: "Data", data: sheet }];

/** Ingests a file and runs aggregate_table on it. */
async function aggregate(name: string, bytes: Uint8Array, args: Record<string, unknown>) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const meta = await files.ingest({ name, bytes });
  return files.tools([meta]).execute("aggregate_table", { document_id: meta.id, ...args });
}
const utf8 = (value: string) => new TextEncoder().encode(value);

describe("classic edge cases (guardrail 4)", () => {
  it("writes a very hidden sheet as a hidden one", async () => {
    const bytes = await book([{ name: "Visible", data: `${head}<row r="2">${text("a", "A2")}${num(1, "B2")}</row>` }, { name: "Secret", state: "veryHidden", data: `${head}<row r="2">${text("z", "A2")}${num(9, "B2")}</row>` }]);
    expect((await read(bytes)).text.split("\n")).toContain("## Sheet 2: Secret (hidden sheet)");
  });

  it("keeps the shared strings after an empty one (<si/>, <si><t/></si>) at their indexes", async () => {
    const stringsXml = `<si><t>Item</t></si><si/><si><t/></si><si><t>Hello</t></si><si><t>東京</t></si><si><t>Amount</t></si>`;
    const sheet = `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>5</v></c></row><row r="2"><c r="A2" t="s"><v>3</v></c>${num(1, "B2")}</row><row r="3"><c r="A3" t="s"><v>4</v></c>${num(2, "B3")}</row><row r="4"><c r="A4" t="s"><v>1</v></c><c r="B4" t="s"><v>2</v></c></row>`;
    expect((await read(await book(data(sheet), { stringsXml }))).text.split("\n").filter((line) => line.startsWith("Row "))).toEqual(["Row 1: | Item | Amount |", "Row 2: | Hello | 1 |", "Row 3: | 東京 | 2 |"]);
  });

  it("writes t=\"d\" ISO date cells as a date and time, without the T, seconds of 0 or Z", async () => {
    const sheet = `<row r="1">${text("Item", "A1")}${text("When", "B1")}</row><row r="2">${text("a", "A2")}<c r="B2" t="d"><v>2026-03-14T00:00:00Z</v></c></row><row r="3">${text("b", "A3")}<c r="B3" t="d"><v>2026-03-14T13:45:00.000</v></c></row>`;
    expect((await read(await book(data(sheet)))).text.split("\n").slice(3)).toEqual(["Row 2: | a | 2026-03-14 00:00 |", "Row 3: | b | 2026-03-14 13:45 |"]);
  });

  it("reads a thin space and a narrow no-break space between thousands", () => {
    expect(["1 234,50", "1 234,50", "1 234 567"].map(parseNumber)).toEqual([1234.5, 1234.5, 1234567]);
  });

  it("tells a date format with a BCP-47 locale tag ([$-he-IL]) as a day-first date", () => {
    expect(["[$-he-IL]dd/mm/yyyy", "[$-he-IL,8]dd/mm/yyyy"].map(formatKind)).toEqual(["date", "date"]);
    expect(["[$-he-IL]dd/mm/yyyy", "[$-he-IL,8]dd/mm/yyyy"].map(dateFormatOrder)).toEqual(["day-first", "day-first"]);
  });

  it("leaves error cells (#DIV/0!, #N/A) out of a sum, and reports them with samples", async () => {
    const sheet = `${head}<row r="2">${text("a", "A2")}${num(100, "B2")}</row><row r="3">${text("b", "A3")}<c r="B3" t="e"><f>1/0</f><v>#DIV/0!</v></c></row><row r="4">${text("c", "A4")}<c r="B4" t="e"><v>#N/A</v></c></row><row r="5">${text("d", "A5")}${num(50, "B5")}</row>`;
    const result = await aggregate("e.xlsx", await book(data(sheet)), { metrics: ["sum:Amount"] });
    expect(result.groups).toEqual([expect.objectContaining({ "sum:Amount": 150 })]);
    expect(result.values_not_numbers).toEqual({ "sum:Amount": 2 });
    expect(result.values_not_numbers_samples).toEqual({ "sum:Amount": [{ line: 5, value: "#DIV/0!" }, { line: 6, value: "#N/A" }] });
  });

  it("writes rows out of order, and a <row> without r, at their own row numbers, in file order", async () => {
    const sheet = `${head}<row r="5">${text("e", "A5")}${num(5, "B5")}</row><row r="3">${text("c", "A3")}${num(3, "B3")}</row><row>${text("d", "A4")}${num(4, "B4")}</row>`;
    const bytes = await book(data(sheet));
    expect((await read(bytes)).text.split("\n").slice(3)).toEqual(["Row 5: | e | 5 |", "Row 3: | c | 3 |", "Row 4: | d | 4 |"]);
    expect((await aggregate("o.xlsx", bytes, { metrics: ["sum:Amount", "count"] })).groups).toEqual([expect.objectContaining({ "sum:Amount": 12, count: 3 })]);
  });

  it("lists the cached zeros of a shared formula's other cells (<f t=\"shared\" si=\"0\"/>) under fullCalcOnLoad", async () => {
    const sheet = `${head}<row r="2">${text("a", "A2")}<c r="B2"><f t="shared" ref="B2:B4" si="0">C2*2</f><v>0</v></c></row><row r="3">${text("b", "A3")}<c r="B3"><f t="shared" si="0"/><v>0</v></c></row><row r="4">${text("c", "A4")}<c r="B4"><f t="shared" si="0"/><v>0</v></c></row><row r="5">${text("d", "A5")}${num(10, "B5")}</row>`;
    expect((await read(await book(data(sheet), { calcPr: '<calcPr fullCalcOnLoad="1"/>' }))).formulaZeros).toEqual({ cells: [[4, 1, 6]], total: 3 });
  });

  it("finds a sheet whose name has a trailing space or a double space by its name as typed", () => {
    expect(chooseSheet("Sales", ["Summary", "Sales "])).toBe(2);
    expect(chooseSheet("Q1 2026", ["Summary", "Q1  2026"])).toBe(2);
  });

  it("names the columns under merged header rows from both rows, under a merged title", async () => {
    const sheet = `<row r="1">${text("Sales report 2026", "A1")}</row>`
      + `<row r="2">${text("Region", "A2")}${text("Q1", "B2")}<c r="C2"/>${text("Q2", "D2")}<c r="E2"/></row>`
      + `<row r="3"><c r="A3"/>${text("Jan", "B3")}${text("Feb", "C3")}${text("Apr", "D3")}${text("May", "E3")}</row>`
      + `<row r="4">${text("North", "A4")}${num(10, "B4")}${num(20, "C4")}${num(30, "D4")}${num(40, "E4")}</row>`
      + `<row r="5">${text("South", "A5")}${num(1, "B5")}${num(2, "C5")}${num(3, "D5")}${num(4, "E5")}</row>`;
    const extra = `<mergeCells count="4"><mergeCell ref="A1:E1"/><mergeCell ref="A2:A3"/><mergeCell ref="B2:C2"/><mergeCell ref="D2:E2"/></mergeCells>`;
    const result = await aggregate("h.xlsx", await book([{ name: "Report", data: sheet, extra }]), { metrics: ["sum:Q1 / Feb"], group_by: ["Region"] });
    expect(result.columns).toEqual(["Region", "Q1 / Jan", "Q1 / Feb", "Q2 / Apr", "Q2 / May"]);
    expect(result.title).toBe("Sales report 2026");
    expect((result.groups as Array<Record<string, unknown>>).map((group) => [(group.group as Record<string, string>).Region, group["sum:Q1 / Feb"]])).toEqual([["North", 20], ["South", 2]]);
  });

  it("finds the header of a CSV file that starts with a BOM, an English one and a Hebrew one", async () => {
    const english = await aggregate("bom.csv", utf8("﻿Name,Amount\r\na,1\r\nb,2\r\n"), { metrics: ["sum:Amount"], group_by: ["Name"] });
    expect(english.columns).toEqual(["Name", "Amount"]);
    expect((english.groups as Array<Record<string, unknown>>).map((group) => [(group.group as Record<string, string>).Name, group["sum:Amount"]]).sort()).toEqual([["a", 1], ["b", 2]]);
    const hebrew = await aggregate("bom-he.csv", utf8('﻿שם,סכום\r\nא,"₪1,200"\r\nב,"‏-₪300"\r\n'), { metrics: ["sum:סכום"] });
    expect(hebrew.columns).toEqual(["שם", "סכום"]);
    expect(hebrew.groups).toEqual([expect.objectContaining({ "sum:סכום": 900 })]);
  });

  it("reads a CSV file with a BOM, semicolons, a quoted ';' and a quoted CRLF, and a decimal comma", async () => {
    const result = await aggregate("bom-semi.csv", utf8('﻿Name;Note;Amount\r\na;"x;y";1.234,50\r\nb;"multi\r\nline";2,50\r\n'), { metrics: ["sum:Amount", "count"] });
    expect(result.columns).toEqual(["Name", "Note", "Amount"]);
    expect(result.groups).toEqual([expect.objectContaining({ "sum:Amount": 1237, count: 2 })]);
  });

  it("reads quoted fields with \"\" escapes and a CRLF inside the quotes", async () => {
    const result = await aggregate("quoted.csv", utf8('Name,Note,Amount\r\na,"line one\r\nline two",10\r\nb,"say ""hi""",20\r\n'), { metrics: ["sum:Amount", "count"] });
    expect(result.groups).toEqual([expect.objectContaining({ "sum:Amount": 30, count: 2 })]);
  });

  it("reads a CSV file with CR-only line ends", async () => {
    const result = await aggregate("cr-only.csv", utf8("Name,Amount\ra,1\rb,2\rc,3\r"), { metrics: ["sum:Amount", "count"] });
    expect(result.groups).toEqual([expect.objectContaining({ "sum:Amount": 6, count: 3 })]);
  });

  it("reads a UTF-16LE tab-separated file with a BOM", async () => {
    const content = "﻿Name\tAmount\r\na\t1\r\nb\t2\r\n";
    const bytes = new Uint8Array(content.length * 2);
    for (let i = 0; i < content.length; i++) {
      bytes[2 * i] = content.charCodeAt(i) & 255;
      bytes[2 * i + 1] = content.charCodeAt(i) >> 8;
    }
    const result = await aggregate("utf16.csv", bytes, { metrics: ["sum:Amount", "count"] });
    expect(result.columns).toEqual(["Name", "Amount"]);
    expect(result.groups).toEqual([expect.objectContaining({ "sum:Amount": 3, count: 2 })]);
  });
});
