// Decision 45 (Nov 28, after the 0.99.15 build's second review) and the minors its rechecks found,
// in how results are built and numbers read:
// - 45a: aggregate_table keeps the "(hidden sheet)" mark in its table name, and a sheet is still
//   found by its name with the mark or without it;
// - 45b: the stand-in of a shortened aggregate_table result keeps the counts of
//   numbers_stored_as_text and formula_zeros_left_out, with their notes, and no cell;
// - 45c: a keyword search of a file read in part ends its step in ", partial";
// - join_pages reads yes/no, on/off and y/n as booleans; anything else keeps its default;
// - Excel's euro formats ([$€-x-euro1], [$€-x-euro2]) render with their sign;
// - the card past the 4,096-cell cap says "at least" and gives no range for a column whose numbers
//   may be stored as text unlisted;
// - "1’234.50" (U+2019 or U+02BC between thousands, Swiss style) is a number; "'1500" is not.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, stubResult, type DocumentMeta } from "../src/index.js";
import { numberFormatOf, renderFormat } from "../src/number-formats.js";
import { parseNumber } from "../src/table-numbers.js";
import { profileLines, profileTables } from "../src/table-profile.js";
import { chooseSheet } from "../src/table-rows.js";
import { aggregateRequest, toolResultSummary } from "../src/tools.js";
import { REL, RELS, S, zip } from "./xlsx-fixtures.js";

type Sheet = { name: string; state?: string; data: string };
/** A workbook of these sheets (with a state each, "hidden" or not) and a calcPr. */
function book(sheets: Sheet[], options: { calcPr?: string } = {}): Promise<Uint8Array> {
  return zip({
    "xl/workbook.xml": `<workbook ${S}><sheets>${sheets.map((sheet, i) => `<sheet name="${sheet.name}" sheetId="${i + 1}" r:id="rId${i + 1}"${sheet.state ? ` state="${sheet.state}"` : ""}/>`).join("")}</sheets>${options.calcPr ?? ""}</workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    ...Object.fromEntries(sheets.map((sheet, i) => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet ${S}><sheetData>${sheet.data}</sheetData></worksheet>`])),
  });
}
const text = (value: string, ref: string) => `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${value}</t></is></c>`;
const num = (value: number, ref: string) => `<c r="${ref}"><v>${value}</v></c>`;
const head = `<row r="1">${text("Item", "A1")}${text("Amount", "B1")}</row>`;

async function opened(name: string, bytes: Uint8Array) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const meta = await files.ingest({ name, bytes });
  const tools = files.tools([meta]);
  return { meta, run: (args: Record<string, unknown>) => tools.execute("aggregate_table", { document_id: meta.id, ...args }) as Promise<Record<string, unknown>> };
}
const sumOf = (result: Record<string, unknown>) => (result.groups as Array<Record<string, unknown>>)[0]!["sum:Amount"];

describe("aggregate_table keeps the (hidden sheet) mark (decision 45a)", () => {
  const workbook = () => book([
    { name: "Lookup", state: "hidden", data: `${head}<row r="2">${text("a", "A2")}${num(999, "B2")}</row>` },
    { name: "Sales", data: `${head}<row r="2">${text("b", "A2")}${num(5, "B2")}</row>` },
  ]);

  it("reads the first sheet when none is named, hidden or not, and says it is hidden", async () => {
    const { run } = await opened("w.xlsx", await workbook());
    const result = await run({ metrics: ["sum:Amount"] });
    expect(result.table).toBe("Sheet 1: Lookup (hidden sheet)");
    expect(sumOf(result)).toBe(999);
    // A visible sheet has no mark.
    expect((await run({ metrics: ["sum:Amount"], table: "Sales" })).table).toBe("Sheet 2: Sales");
  });

  it("finds a hidden sheet by its name, with the mark or without it", async () => {
    const { run } = await opened("w.xlsx", await workbook());
    for (const table of ["Lookup", "lookup", "Sheet 1: Lookup", "Sheet 1: Lookup (hidden sheet)", "Lookup (hidden sheet)", 1, "1"]) {
      const result = await run({ metrics: ["sum:Amount"], table });
      expect(result.error, String(table)).toBeUndefined();
      expect(result.table, String(table)).toBe("Sheet 1: Lookup (hidden sheet)");
      expect(sumOf(result), String(table)).toBe(999);
    }
    expect(sumOf(await run({ metrics: ["sum:Amount"], table: "Sheet 2: Sales" }))).toBe(5);
  });

  it("takes the mark off a name given only when no sheet is named so", () => {
    expect(chooseSheet("Lookup (hidden sheet)", ["Lookup", "Sales"])).toBe(1);
    expect(chooseSheet("Sheet 1: Lookup (Hidden Sheet)", ["Lookup", "Sales"])).toBe(1);
    // A sheet whose own name ends so is found by it.
    expect(chooseSheet("Notes (hidden sheet)", ["Notes", "Notes (hidden sheet)"])).toBe(2);
    expect(() => chooseSheet("Nothing (hidden sheet)", ["Lookup", "Sales"])).toThrow(/No sheet/);
  });
});

describe("the stand-in of a shortened aggregate_table result (decision 45b)", () => {
  it("keeps the counts of numbers stored as text and of formula zeros, with their notes, and no cell", async () => {
    const rows = [
      `<row r="2">${text("a", "A2")}${text("1,234.50", "B2")}</row>`,
      `<row r="3">${text("b", "A3")}${text("777", "B3")}</row>`,
      `<row r="4">${text("c", "A4")}<c r="B4"><f>C4*2</f><v>0</v></c></row>`,
      `<row r="5">${text("d", "A5")}${num(10, "B5")}</row>`,
    ];
    const { meta, run } = await opened("t.xlsx", await book([{ name: "Data", data: head + rows.join("") }], { calcPr: '<calcPr fullCalcOnLoad="1"/>' }));
    const result = await run({ metrics: ["sum:Amount"] });
    expect(result.numbers_stored_as_text).toMatchObject({ "sum:Amount": { count: 2 } });
    expect(result.formula_zeros_left_out).toEqual({ "sum:Amount": 1 });
    const call = { name: "aggregate_table", args: { document_id: meta.id, metrics: ["sum:Amount"] } };
    const big = { ...result, groups: Array.from({ length: 60 }, (_, index) => ({ group: { Item: `item ${index}` }, "sum:Amount": index, lines: [index + 2] })) };
    const stub = stubResult(call, big)!;
    expect(stub.dropped).toBe(true);
    expect(stub.numbers_stored_as_text).toEqual({ "sum:Amount": { count: 2 } });
    expect(stub.numbers_stored_as_text_note).toBe(result.numbers_stored_as_text_note);
    expect(stub.formula_zeros_left_out).toEqual({ "sum:Amount": 1 });
    expect(stub.formula_zeros_note).toBe(result.formula_zeros_note);
    // No cell of the file: the samples are left out, and the notes quote none.
    const json = JSON.stringify(stub);
    for (const cell of ["1,234.50", "777"]) expect(json).not.toContain(cell);
  });

  it("keeps the note on numbers stored as text past the cap, which holds only a count", () => {
    const call = { name: "aggregate_table", args: { document_id: "doc_a", metrics: ["sum:Amount"] } };
    const result = {
      document: "t.xlsx", table: "Sheet 1: Data", rows_read: 60, rows_matched: 60, total_groups: 60,
      numbers_stored_as_text: { "sum:Amount": { count: 4096, samples: [{ line: 3, value: "secret 1" }] } },
      numbers_stored_as_text_note: "4,096 cells hold numbers that the workbook stores as text.",
      unlisted_text_numbers_note: "This workbook stores more numbers as text than were listed when it was read (904 more cells).",
      groups: Array.from({ length: 60 }, (_, index) => ({ group: { Item: `item ${index}` }, "sum:Amount": index, lines: [index + 2] })),
    };
    const stub = stubResult(call, result)!;
    expect(stub.numbers_stored_as_text).toEqual({ "sum:Amount": { count: 4096 } });
    expect(stub.unlisted_text_numbers_note).toBe(result.unlisted_text_numbers_note);
    expect(JSON.stringify(stub)).not.toContain("secret");
  });
});

describe("a keyword search of a file read in part (decision 45c)", () => {
  it("ends its step in \", partial\", as an exact search does, with no text", () => {
    expect(toolResultSummary("", { passages: [{ lines: "1-3" }, { lines: "9-12" }], partial_note: "Only part of this workbook was read." })).toBe(" — 2 passages, partial");
    expect(toolResultSummary("", { passages: [{ lines: "1-3" }] })).toBe(" — 1 passage");
  });
});

describe("join_pages read as a strict flag (recheck)", () => {
  it("reads yes/on/y as true and no/off/n as false, trimmed and in any case; anything else is not given", () => {
    for (const value of [true, "true", " TRUE ", 1, "1", "yes", "Yes", " on ", "ON", "y", "Y"]) expect(aggregateRequest({ join_pages: value }), JSON.stringify(value)).toMatchObject({ joinPages: true });
    for (const value of [false, "false", "False", 0, "0", "no", " NO ", "off", "Off", "n", "N"]) expect(aggregateRequest({ join_pages: value }), JSON.stringify(value)).toMatchObject({ joinPages: false });
    for (const value of [2, 0.5, "", "maybe", "t", "f", "yess", "o", [], {}, ["false"], null]) expect(aggregateRequest({ join_pages: value }), JSON.stringify(value)).toEqual({ orderBy: "metric", limit: 50 });
    // The other booleans are read as before.
    expect(aggregateRequest({ include_total_rows: "yes" })).toMatchObject({ includeTotalRows: false });
  });
});

describe("Excel's euro formats (recheck)", () => {
  const render = (code: string, value: number) => renderFormat(numberFormatOf(164, code)!, value);
  it("renders [$€-x-euro1] and [$€-x-euro2] with the euro sign", () => {
    expect(render("[$€-x-euro2] #,##0.00", 1200.5)).toBe("€ 1,200.50");
    expect(render("#,##0.00 [$€-x-euro1]", -1200.5)).toBe("-1,200.50 €");
    expect(render("[$€-x-euro1]#,##0", 3)).toBe("€3");
  });
});

describe("the card past the 4,096-cell cap (recheck)", () => {
  it("says at least, and gives no range, for a column whose cells may be numbers stored as text not listed", async () => {
    const lines = ["## Sheet 1: Ledger", "Columns: A Account | B Amount | C Note", "Row 1: | Account | Amount | Note |"];
    for (let row = 2; row <= 21; row++) lines.push(`Row ${row}: | acct${row} | ${row % 2 === 0 ? 5 + (row % 7) : 10} | ${row} |`);
    // The Amount cells of rows 2-7 are listed; the cells from line 10 on may be unlisted.
    const meta = { format: "xlsx", textNumberCells: { cells: [[4, 1], [6, 1], [8, 1]], total: 10, unlisted: 7, unlistedLines: [10, 23] } } as unknown as DocumentMeta;
    const profile = (await profileTables(lines, "xlsx", undefined, meta))!;
    const amount = profile.tables[0]!.columns.find((column) => column.name === "Amount")!;
    expect(amount.storedAsText).toBe(3);
    expect(amount.min).toBeUndefined();
    expect(amount.max).toBeUndefined();
    const card = profileLines(profile).join("\n");
    expect(card).toContain("Amount (number, ");
    expect(card).toMatch(/Amount \(number, \d+ values, at least 3 numbers stored as text\)/);
    // A column with no cell listed that may hold some unlisted ones says so too.
    expect(card).toMatch(/Note \(number, \d+ values, some may be numbers stored as text\)/);
    // A list with nothing unlisted: the card is as before.
    const whole = (await profileTables(lines, "xlsx", undefined, { format: "xlsx", textNumberCells: { cells: [[4, 1], [6, 1], [8, 1]], total: 3 } } as unknown as DocumentMeta))!;
    const plain = profileLines(whole).join("\n");
    expect(plain).toMatch(/Amount \(number, \d+ values, 5 to 11, 3 numbers stored as text\)/);
    expect(plain).toMatch(/Note \(number, \d+ values, 2 to 21\)/);
  });
});

describe("thousands separated by an apostrophe (Swiss style)", () => {
  it("reads U+2019 and U+02BC between thousands, and an ASCII apostrophe only between a digit and three digits", () => {
    expect(["1’234.50", "1ʼ234.50", "1'234.50", "12’345’678", "-1’234", "CHF 1’234.50".replace("CHF ", "")].map(parseNumber)).toEqual([1234.5, 1234.5, 1234.5, 12345678, -1234, 1234.5]);
    for (const value of ["'1500", "’1500", "1500'", "1’23", "12’3456", "1’’234", "1’234’5"]) expect(parseNumber(value), value).toBeUndefined();
  });

  it("sums a column written so, and still reports a value with a leading apostrophe as not a number", async () => {
    const rows = [
      `<row r="2">${text("a", "A2")}${num(1000, "B2")}</row>`,
      `<row r="3">${text("b", "A3")}${text("'1500", "B3")}</row>`,
      `<row r="4">${text("c", "A4")}${num(10, "B4")}</row>`,
    ];
    const { run } = await opened("t.xlsx", await book([{ name: "Data", data: head + rows.join("") }]));
    const result = await run({ metrics: ["sum:Amount"] });
    expect(sumOf(result)).toBe(1010);
    expect(result.values_not_numbers).toEqual({ "sum:Amount": 1 });
    expect(result.values_not_numbers_samples).toEqual({ "sum:Amount": [{ line: 5, value: "'1500" }] });
    const csv = await opened("t.csv", new TextEncoder().encode("Item;Amount\na;1’234.50\nb;1ʼ000\nc;10\n"));
    expect(sumOf(await csv.run({ metrics: ["sum:Amount"] }))).toBe(2244.5);
  });
});
