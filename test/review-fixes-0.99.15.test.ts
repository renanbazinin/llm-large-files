// The fixes of 0.99.15's review: each finding of the reviewers (structure, numbers, dates, totals,
// search) reproduced here, with the classic real-world edge cases of guardrail 4 among them. The
// PDF findings are in test/pdf-joins.test.ts, the substring forms in test/search-forms.test.ts.
import { describe, expect, it } from "vitest";
import { aggregateTable } from "../src/aggregate.js";
import { excelDate, shiftFormula, dateFormatOrder } from "../src/xlsx.js";
import { createLargeFiles, MemoryDocumentStore, askWithFiles } from "../src/index.js";
import { calls, fakeModel, says } from "../src/testing/index.js";
import { CellListBuilder, cellLookup, extractedMetaFields, MAX_META_CELLS, storedMetaFields } from "../src/meta-fields.js";
import { numberFormatOf, renderFormat } from "../src/number-formats.js";
import { SearchableDocument } from "../src/search.js";
import { readDate } from "../src/table-dates.js";
import { MetricNumbers, numbersResultFields, parseNumber } from "../src/table-numbers.js";
import { createTotalsClassifier, totalLabelOf, totalsResultFields } from "../src/table-totals.js";
import { profileLines, profileTables } from "../src/table-profile.js";
import type { DocumentFormat, DocumentMeta } from "../src/types.js";
import { read, REL, RELS, S, zip } from "./xlsx-fixtures.js";

const doc = (format: DocumentFormat, text: string, meta: Partial<DocumentMeta> = {}) => new SearchableDocument({ meta: { id: "doc_a", name: `t.${format}`, format, ...meta } as never, text });
const csv = (...lines: string[]) => doc("csv", lines.join("\n"));
const utf8 = (text: string) => new TextEncoder().encode(text);

/** A workbook from raw sheet XML: its sheets, shared strings, number formats (one style each, from 1), a calcPr, and parts of each sheet's own. */
async function book(sheets: Array<{ xml: string; related?: Array<{ type: string; target: string; xml: string }> }>, options: { strings?: string[]; formats?: Array<number | string>; calcPr?: string } = {}): Promise<Uint8Array> {
  const custom = (options.formats ?? []).flatMap((format, index) => (typeof format === "string" ? [`<numFmt numFmtId="${164 + index}" formatCode="${format.replace(/"/g, "&quot;")}"/>`] : []));
  const styles = (options.formats ?? []).map((format, index) => `<xf numFmtId="${typeof format === "string" ? 164 + index : format}"/>`);
  const files: Record<string, string> = {
    "xl/workbook.xml": `<workbook ${S}><sheets>${sheets.map((_, index) => `<sheet name="S${index + 1}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets>${options.calcPr ?? ""}</workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}>${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`,
    ...(options.strings ? { "xl/sharedStrings.xml": `<sst ${S}>${options.strings.map((text) => `<si><t xml:space="preserve">${text}</t></si>`).join("")}</sst>` } : {}),
    ...(options.formats ? { "xl/styles.xml": `<styleSheet ${S}><numFmts>${custom.join("")}</numFmts><cellXfs><xf numFmtId="0"/>${styles.join("")}</cellXfs></styleSheet>` } : {}),
  };
  sheets.forEach((sheet, index) => {
    files[`xl/worksheets/sheet${index + 1}.xml`] = sheet.xml.startsWith("<worksheet") ? sheet.xml : `<worksheet ${S}><sheetData>${sheet.xml}</sheetData></worksheet>`;
    if (sheet.related?.length) {
      files[`xl/worksheets/_rels/sheet${index + 1}.xml.rels`] = `<Relationships ${RELS}>${sheet.related.map((part, at) => `<Relationship Id="rIdX${at}" Type="${part.type}" Target="${part.target}"/>`).join("")}</Relationships>`;
      for (const part of sheet.related) files[`xl/${part.target.replace(/^\.\.\//, "")}`] = part.xml;
    }
  });
  return zip(files);
}
const letters = (column: number) => {
  let name = "";
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  return name;
};
/** A row of cells: a number, `{ s }` a shared string, `{ t }` inline text, `{ v, s?, f? }` a styled number or a formula. */
type Cell = number | string | null | { v?: number; style?: number; f?: string; shared?: number };
const row = (number: number, cells: Cell[], extra = "") => `<row r="${number}"${extra}>${cells.map((cell, at) => {
  const ref = `${letters(at + 1)}${number}`;
  if (cell === null) return "";
  if (typeof cell === "number") return `<c r="${ref}"><v>${cell}</v></c>`;
  if (typeof cell === "string") return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${cell}</t></is></c>`;
  if (cell.shared !== undefined) return `<c r="${ref}" t="s"><v>${cell.shared}</v></c>`;
  return `<c r="${ref}"${cell.style ? ` s="${cell.style}"` : ""}>${cell.f ? `<f>${cell.f}</f>` : ""}${cell.v !== undefined ? `<v>${cell.v}</v>` : ""}</c>`;
}).join("")}</row>`;

/** A library over a memory store with the tools of one file. */
async function opened(name: string, bytes: Uint8Array, options: Record<string, unknown> = {}) {
  const files = createLargeFiles({ store: new MemoryDocumentStore(), requireOwner: false, budget: { inlineTokens: 10 }, ...options });
  const meta = await files.ingest({ name, bytes });
  const tools = files.tools([meta]);
  const run = (tool: string, args: Record<string, unknown>) => tools.execute(tool, { document_id: meta.id, ...args }) as Promise<Record<string, unknown>>;
  return { files, meta, run };
}
const first = (result: Record<string, unknown>) => (result.groups as Array<Record<string, unknown>>)[0]!;

// ---------------------------------------------------------------------------------------------

describe("structure (review fixes)", () => {
  it("reads a forged sheet of 16,384 overlapping hidden <col> ranges at once, from the ranges", async () => {
    const cols = `<cols>${'<col min="1" max="16384" hidden="1"/>'.repeat(16_384)}</cols>`;
    const started = performance.now();
    const { text } = await read(await book([{ xml: `<worksheet ${S}>${cols}<sheetData>${row(1, ["Name"])}<row r="1"/></sheetData></worksheet>`.replace("<row r=\"1\"/>", '<row r="2"><c r="XFD2" t="inlineStr"><is><t>x</t></is></c></row>') }]));
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(text.split("\n")).toContain("Hidden columns: A to XFD");
    const apart = await read(await book([{ xml: `<worksheet ${S}><cols><col min="2" max="2" hidden="1"/><col min="4" max="6" hidden="1"/><col min="5" max="9" hidden="1"/></cols><sheetData>${row(1, ["a", null, null, null, null, null, null, "x"])}</sheetData></worksheet>` }]));
    expect(apart.text.split("\n")).toContain("Hidden columns: B, D to H");
  });

  it("counts each merged label against the text limit, never in place of rows, and leaves a paragraph unfilled", async () => {
    const rows = [row(1, ["Region", "Amount"]), ...Array.from({ length: 400 }, (_, at) => row(at + 2, at === 0 ? ["North region of the company, all its branches", at] : [null, at]))].join("");
    const xml = `<worksheet ${S}><sheetData>${rows}</sheetData><mergeCells count="1"><mergeCell ref="A2:A401"/></mergeCells></worksheet>`;
    const whole = await read(await book([{ xml }]));
    expect(whole.filledCells).toEqual({ cells: [[5, 0, 403]], total: 399 });
    // Room for the rows, not for every label: the rows stay whole, the labels that do not fit are said not written.
    const tight = await read(await book([{ xml }]), 9_000);
    expect(tight.partial).toBeUndefined();
    expect(tight.text.split("\n").filter((line) => line.startsWith("Row "))).toHaveLength(401);
    expect(tight.text).toMatch(/\[Not read: the label of [\d,]+ merged cells, not written again in the rows its range covers, past the most text kept from one file\]/);
    // A label of a paragraph's length is not written again.
    const long = "x".repeat(1_200);
    const paragraph = await read(await book([{ xml: `<worksheet ${S}><sheetData>${row(1, ["Note", "N"])}${row(2, [long, 1])}${row(3, [null, 2])}</sheetData><mergeCells count="1"><mergeCell ref="A2:A3"/></mergeCells></worksheet>` }]));
    expect([paragraph.filledCells, paragraph.text.includes("[Not read")]).toEqual([undefined, false]);
  });

  it("reads the filter of an Excel table (Ctrl+T) when the sheet has none", async () => {
    const xml = `<worksheet ${S}><sheetData>${row(1, ["Region", "Amount"])}${row(2, ["North", 100])}${row(3, ["South", 200], ' hidden="1"')}</sheetData><tableParts count="1"><tablePart r:id="rIdX0"/></tableParts></worksheet>`;
    const table = `<table ${S} id="1" name="T" displayName="T" ref="A1:B3"><autoFilter ref="A1:B3"><filterColumn colId="0"><filters><filter val="North"/></filters></filterColumn></autoFilter><tableColumns count="2"><tableColumn id="1" name="Region"/><tableColumn id="2" name="Amount"/></tableColumns></table>`;
    const { text } = await read(await book([{ xml, related: [{ type: `${REL}/table`, target: "../tables/table1.xml", xml: table }] }]));
    expect(text.split("\n")).toContain("AutoFilter: A1:B3, filtering by column A");
    const result = await aggregateTable(doc("xlsx", text), { metrics: ["sum:Amount"] });
    expect(result.rows?.filtering).toBe("A");
  });

  it("joins `| cell |` pieces cut right after a separator, past the 4,096 splits ingest lists", async () => {
    const piece = `| ${"x".repeat(1_700)} | `;
    const lines = ["| Text | Notes | Amount |", "| --- | --- | --- |"];
    for (let at = 0; at < 30; at++) lines.push(piece, `${"y".repeat(400)} | 5 |`);
    const result = await aggregateTable(doc("markdown", lines.join("\n"), { wrappedLines: 30 }), { metrics: ["sum:Amount"] });
    expect([result.tables, result.rowsRead, result.groups[0]!.values["sum:Amount"]]).toEqual([1, 30, 150]);
  });

  it("reads a whole CSV record that only looks like a piece, and never swallows the record after it", async () => {
    const lines = ["id,amount,text,extra"];
    for (let at = 0; at < 20; at++) lines.push(`L${at},10,${"t".repeat(1_790)},`, `S${at},100,short,y`);
    const result = await aggregateTable(doc("csv", lines.join("\n"), { wrappedLines: 5_000 }), { metrics: ["sum:amount"] });
    expect([result.rowsRead, result.groups[0]!.values["sum:amount"], result.rows]).toEqual([40, 2_200, undefined]);
  });

  it("keeps the numbers stored as text of a workbook whose split lines are too many to list (decision 38)", async () => {
    const description = "word ".repeat(440);
    const rows = [row(1, ["Description", "amt"]), ...Array.from({ length: 4_200 }, (_, at) => row(at + 2, [description, { shared: 0 }]))].join("");
    const { run, meta } = await opened("ledger.xlsx", await book([{ xml: rows }], { strings: ["100"] }));
    expect([meta.lineSplits, meta.textNumberCells?.total]).toEqual([undefined, 4_200]);
    const result = await run("aggregate_table", { metrics: ["sum:amt"] });
    expect(first(result)["sum:amt"]).toBeNull();
    expect((result.numbers_stored_as_text as Record<string, { count: number }>)["sum:amt"]!.count).toBe(4_200);
  }, 60_000);

  it("adds partial_note to a keywords search of a workbook read in part", async () => {
    const rows = [row(1, ["Name", "Amount"]), ...Array.from({ length: 3_000 }, (_, at) => row(at + 2, [`Person number ${at} of the staff list`, at]))].join("");
    const { run } = await opened("big.xlsx", await book([{ xml: rows }, { xml: row(1, ["x"]) }]), { maxTextBytes: 150_000 });
    const keywords = await run("search_document", { query: "staff list" });
    expect(typeof keywords.partial_note).toBe("string");
  });

  it("quotes a hidden row when the answer cites it, as a visible one", async () => {
    const bytes = await book([{ xml: `${row(1, ["Name", "Salary"])}${row(2, ["Alice Cohen", 400])}${row(3, ["Bob Levi", 500], ' hidden="1"')}` }]);
    const { files, meta } = await opened("book.xlsx", bytes);
    const model = fakeModel([calls([{ id: "r", name: "read_document", args: { document_id: meta.id, start_line: 1, end_line: 10 } }]), says("Alice earns 400 [[book.xlsx:Row 2]] and Bob earns 500 [[book.xlsx:Row 3]].")]);
    const result = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "salaries?" }], citationMarkers: "remove", eventResults: true, inline: false, wholeDocumentBytes: 0 } as never);
    const rows = (result.sources ?? []).filter((source) => source.form === "row").map((source) => [source.from, source.seen, source.quote]);
    expect(rows).toEqual([[2, "shown", "| Alice Cohen | 400 |"], [3, "shown", "| Bob Levi | 500 |"]]);
  });
});

describe("numbers (review fixes)", () => {
  it("keeps grouped amounts and amounts with a unit summable: only zero padding or a literal inside digits is a mask", () => {
    const mask = (code: string) => numberFormatOf(164, code)!.mask;
    expect(["# ##0", '# ##0" руб."', '00" min"', "#'##0", "# ### ##0"].map(mask)).toEqual([false, false, false, false, false]);
    expect(["000000000", "000-00-0000", "(000) 000-0000", '"INV-"00000', "00000;-00000"].map(mask)).toEqual([true, true, true, true, true]);
    expect(renderFormat(numberFormatOf(164, "00000;-00000")!, 123)).toBe("00123");
  });

  it("sums a '# ##0' column of amounts past a million", async () => {
    const sheet = `${row(1, ["sp", "rub", "min"])}${row(2, [{ v: 1_234_567, style: 1 }, { v: 1_234_567, style: 2 }, { v: 5, style: 3 }])}${row(3, [{ v: 2_000, style: 1 }, { v: 2_000, style: 2 }, { v: 7, style: 3 }])}`;
    const { text } = await read(await book([{ xml: sheet }], { formats: ["# ##0", '# ##0" руб."', '00" min"'] }));
    expect(text).not.toContain("identifier");
    const result = await aggregateTable(doc("xlsx", text), { metrics: ["sum:sp", "sum:rub", "sum:min"] });
    expect(result.groups[0]!.values).toEqual({ "sum:sp": 1_236_567, "sum:rub": 1_236_567, "sum:min": 12 });
  });

  it("renders the scaling commas after decimals ('#,##0.0,,\"M\"') and a format with no integer digit ('.00')", () => {
    const render = (code: string, value: number) => renderFormat(numberFormatOf(164, code)!, value);
    expect(render('#,##0.0,,"M"', 12_345_678)).toBe("12.3M");
    expect(render('0.0,,"M"', 25_300_000)).toBe("25.3M");
    expect(render('0.0,"K"', 1_234.5678)).toBe("1.2K");
    expect(render('#,##0.00,"K"', 1_234_567)).toBe("1,234.57K");
    expect(render('#,##0,,"M"', 12_345_678)).toBe("12M");
    expect(render(".00", 12.5)).toBe("12.50");
    expect(render(".00", 0.5)).toBe(".50");
  });

  it("tells mixed currencies within a group: grouped by currency, none are mixed", async () => {
    const table = ["Region,Cur,Amount", "North,ILS,₪100", "North,USD,$50", "South,ILS,₪200", "South,USD,$25"];
    const byCurrency = await aggregateTable(csv(...table), { metrics: ["sum:Amount"], groupBy: ["Cur"] });
    expect(numbersResultFields(byCurrency.numbers).currencies).toBeUndefined();
    const byRegion = numbersResultFields((await aggregateTable(csv(...table), { metrics: ["sum:Amount"], groupBy: ["Region"] })).numbers);
    expect([byRegion.currencies, byRegion.currencies_note]).toEqual([{ "₪": 2, $: 2 }, "sum:Amount added amounts in more than one currency as plain numbers in 2 groups: filter or group by currency for a total in one."]);
    const whole = numbersResultFields((await aggregateTable(csv(...table), { metrics: ["sum:Amount"] })).numbers);
    expect(whole.currencies_note).toBe("sum:Amount added amounts in more than one currency as plain numbers: filter or group by currency for a total in one.");
  });

  it("leaves out every cell of an amount column stored as text past 4,096 rows, and counts them all (guardrail 1)", async () => {
    const rows = [row(1, ["k", "amt"]), ...Array.from({ length: 6_000 }, (_, at) => row(at + 2, [`r${at}`, { shared: 0 }]))].join("");
    const extracted = await read(await book([{ xml: rows }], { strings: ["100"] }));
    expect(extracted.textNumberCells).toEqual({ cells: [[4, 1, 6_003]], total: 6_000 });
    const result = await aggregateTable(doc("xlsx", extracted.text, { textNumberCells: extracted.textNumberCells }), { metrics: ["sum:amt"] });
    const fields = numbersResultFields(result.numbers);
    expect([result.groups[0]!.values["sum:amt"], (fields.numbers_stored_as_text as Record<string, { count: number }>)["sum:amt"]!.count]).toEqual([null, 6_000]);
    expect(fields.unlisted_text_numbers_note).toBeUndefined();
  }, 30_000);

  it("builds and reads cell lists as runs, and counts what a list cut short does not name", () => {
    const builder = new CellListBuilder();
    for (const [line, column] of [[4, 1], [5, 1], [6, 1], [6, 2], [8, 1], [9, 2]] as const) builder.add(line, column);
    const list = builder.list()!;
    expect(list).toEqual({ cells: [[4, 1, 6], [6, 2], [8, 1], [9, 2]], total: 6 });
    const lookup = cellLookup(list)!;
    expect([lookup.has(5, 1), lookup.has(7, 1), lookup.has(6, 2), lookup.has(5, 2), lookup.mayBeUnlisted(9), lookup.unlisted]).toEqual([true, false, true, false, false, 0]);
  });

  it("counts a cell that is not a number once among the kinds, however many metrics read it", async () => {
    const result = await aggregateTable(csv("a,b", "1,=A2*3", "2,4", "3,36:00"), { metrics: ["sum:b", "min:b", "avg:b"] });
    expect(numbersResultFields(result.numbers).values_not_numbers_kinds).toBe("Of the cells that are not numbers, 1 is a formula the file holds no value of (written \"=…\"): Excel would calculate it, this tool cannot; 1 is a time or an elapsed time (36:00 is 36 hours), not added as numbers.");
  });

  it("reads US$, the fullwidth yen, a minus after a trailing currency, a currency or % outside brackets, and never 0,500 as thousands", () => {
    expect(["US$ 1.234,50", "-US$ 1.234,50", "(؜1,234.50 US$)", "￥1,235", "1,234.50 ₪-", "₪(1,234.50)", "(100)%", "0,500", "C$12.00"].map(parseNumber)).toEqual([1_234.5, -1_234.5, -1_234.5, 1_235, -1_234.5, -1_234.5, -100, 0.5, 12]);
    expect(["0,500,000", "$$100", "1,234.50 ₪--"].map(parseNumber)).toEqual([undefined, undefined, undefined]);
  });

  it("says when a sum or an average mixes cells with % and plain numbers, and reads a % with a mark after it", async () => {
    const result = await aggregateTable(csv("Rate", "12.5%", "0.125", "10%‏", "0.1"), { metrics: ["sum:Rate"] });
    expect(numbersResultFields(result.numbers).percent_note).toBe("Cells written with % were read in percent points (12.5% is 12.5): sum:Rate. sum:Rate also read plain numbers, which were added as they are (2 cells in percent points, 2 plain numbers): a fraction such as 0.125 is not 12.5%, so check the units before you give the result.");
    const plain = await aggregateTable(csv("Rate", "12.5%", "10%"), { metrics: ["sum:Rate"] });
    expect(numbersResultFields(plain.numbers).percent_note).toBe("Cells written with % were read in percent points (12.5% is 12.5): sum:Rate.");
  });

  it("moves whole-column and whole-row references of a shared formula", () => {
    expect(["SUM(B:B)", "SUM($B:B)", "SUM(2:2)", "SUM($2:3)", "SUM(A1:B2)", "\"2:2\"&A1"].map((formula) => shiftFormula(formula, 1, 1))).toEqual(["SUM(C:C)", "SUM($B:C)", "SUM(3:3)", "SUM($2:4)", "SUM(B2:C3)", "\"2:2\"&B2"]);
  });
});

describe("dates (review fixes)", () => {
  it("takes no order from year-first formats (yyyy-mm-dd), as ISO text proves none", () => {
    expect(["yyyy-mm-dd", "yyyy/mm/dd", "yyyy-mm-dd hh:mm", "yy/mm/dd"].map(dateFormatOrder)).toEqual([undefined, undefined, undefined, undefined]);
    expect(["dd/mm/yyyy", "mm/dd/yyyy", "mm-dd", "d.m.yy"].map(dateFormatOrder)).toEqual(["day-first", "month-first", "month-first", "day-first"]);
  });

  it("lends no order from ISO-formatted date cells to a text date column", async () => {
    const sheet = `${row(1, ["Booked", "Paid", "Amount"])}${row(2, [{ v: 46_000, style: 1 }, "05/03/2026", 10])}${row(3, [{ v: 46_001, style: 1 }, "06/03/2026", 20])}${row(4, [{ v: 46_002, style: 1 }, "04/02/2026", 30])}`;
    const extracted = await read(await book([{ xml: sheet }], { formats: ["yyyy-mm-dd"] }));
    expect(extracted.dateFormats).toBeUndefined();
    const result = await aggregateTable(doc("xlsx", extracted.text), { metrics: ["sum:Amount"], groupBy: ["Paid:month"] });
    expect(result.groups.map((group) => group.key["Paid:month"]).sort()).toEqual(["2026-02", "2026-03"]);
  });

  it("writes a fullCalcOnLoad cached 0 of a date formula as its formula, never as 1899-12-31 (guardrail 4)", async () => {
    const sheet = `${row(1, ["Ordered", "Due", "Amount"])}${[2, 3, 4].map((at) => row(at, [{ v: 46_000 + at, style: 1 }, { v: 0, style: 1, f: `A${at}+30` }, at])).join("")}`;
    const extracted = await read(await book([{ xml: sheet }], { formats: [14], calcPr: '<calcPr fullCalcOnLoad="1"/>' }));
    expect(extracted.text).toContain("| =A2+30 |");
    expect(extracted.text).not.toContain("1899");
    const result = await aggregateTable(doc("xlsx", extracted.text), { metrics: ["min:Due"], groupBy: ["Due:year"] });
    expect(result.groups.map((group) => group.key["Due:year"])).not.toContain("1899");
    expect(result.groups.every((group) => group.values["min:Due"] === null)).toBe(true);
    // Day 0 of the 1900 system, as Excel shows it, and before it the number.
    expect([excelDate(0, "date"), excelDate(-3, "date")]).toEqual(["1900-01-00", "-3"]);
  });

  it("lends no order from a column of version numbers or codes", async () => {
    const result = await aggregateTable(csv("Date,Version,Amount", "05/03/2026,2.14.10,1", "06/03/2026,2.14.10,2", "07/04/2026,2.15.1,3"), { metrics: ["sum:Amount"], groupBy: ["Date:month"] });
    expect(result.groups.map((group) => group.key["Date:month"]).sort()).toEqual(["2026-03", "2026-04"]);
    expect(result.dates?.columns.Date?.basis).toBe("fallback");
  });

  it("counts the cells a date filter cannot read, and reads fractional seconds and ISO with AM/PM", async () => {
    expect([readDate("14/03/2026 09:30:15.123")?.kind, readDate("2026-03-14 9:30 PM")?.kind]).toEqual(["day", "iso"]);
    const result = await aggregateTable(csv("Date,Amount", "14/03/2026 09:30:15.123,100", "15/03/2026 10:00:00.5,200", "16/03/2026,1", "28/02/2026,7", "soon,5"), { metrics: ["sum:Amount"], filters: [{ column: "Date", op: ">=", value: "01/03/2026" }] });
    expect(result.groups[0]!.values["sum:Amount"]).toBe(301);
    expect(numbersResultFields(result.numbers).dates_not_compared).toEqual({ Date: { count: 1, samples: [{ line: 6, value: "soon" }] } });
  });

  it("reads a month or a year as a filter on a date column as a period", async () => {
    const table = ["Date,Amount", "14/03/2026,1", "15/04/2026,2", "28/02/2026,4", "02/01/2027,8"];
    const from = await aggregateTable(csv(...table), { metrics: ["sum:Amount"], filters: [{ column: "Date", op: ">=", value: "2026-03" }] });
    expect(from.groups[0]!.values["sum:Amount"]).toBe(11);
    expect(from.dates?.filters).toEqual([{ column: "Date", op: ">=", value: "2026-03", read_as: "2026-03-01 to 2026-03-31", how: "a month: = is inside it, >= from its first day, <= to its last day" }]);
    const inside = await aggregateTable(csv(...table), { metrics: ["sum:Amount"], filters: [{ column: "Date", op: "=", value: "2026" }] });
    expect(inside.groups[0]!.values["sum:Amount"]).toBe(7);
    // A number column compares the same value as a number, as before.
    const numbers = await aggregateTable(csv("Year,Amount", "2025,1", "2026,2", "2027,4"), { metrics: ["sum:Amount"], filters: [{ column: "Year", op: ">=", value: "2026" }] });
    expect(numbers.groups[0]!.values["sum:Amount"]).toBe(6);
  });

  it("says that YY-MM-DD values prove no order, and keeps them out of the proofs", async () => {
    const result = await aggregateTable(csv("Created,Amount", "24-11-28,1", "24-12-31,2", "25-01-15,3"), { metrics: ["sum:Amount"], groupBy: ["Created:month"] });
    const report = result.dates!;
    expect([report.columns.Created?.proof_cells, report.columns.Created?.assumed]).toEqual([0, true]);
    expect(report.note).toContain("could also be year-month-day with a year of 2 digits");
  });

  it("under an order given that YY-MM-DD values do not fit, counts them in values_not_dates and says they were not read", async () => {
    const rows = ["D,Amount", "24-12-31,1", "25-01-15,2"];
    const forced = await aggregateTable(doc("csv", rows.join("\n"), { dateOrder: "month-first" }), { metrics: ["min:D", "max:D"] });
    const asked = await aggregateTable(csv(...rows), { metrics: ["min:D", "max:D"], dateOrder: "month-first" });
    for (const result of [forced, asked]) {
      expect(result.groups[0]!.values).toEqual({ "min:D": null, "max:D": null });
      expect(result.dates?.columns.D?.values_not_dates).toEqual({ cells: 2, lines: [2, 3] });
      expect(result.dates?.note).not.toContain("read day, month, year");
      expect(result.dates?.note).toContain("2 cells of \"D\" could also be year-month-day with a year of 2 digits (24-12-31): they do not fit the month/day order given, so they were not read as dates");
    }
    // Under day-first given, they were read day, month, year: the sentence says so, and none is left out.
    const dayFirst = await aggregateTable(csv(...rows), { metrics: ["min:D"], dateOrder: "day-first" });
    expect(dayFirst.groups[0]!.values["min:D"]).toBe("1931-12-24");
    expect(dayFirst.dates?.columns.D?.values_not_dates).toBeUndefined();
    expect(dayFirst.dates?.note).toContain("they were read day, month, year");
  });

  it("keeps the year-first sentence next to the assumed, borrow-conflict and conflict sentences", async () => {
    const yearFirst = "could also be year-month-day with a year of 2 digits (24-12-31)";
    const assumed = await aggregateTable(csv("D,Amount", "24-12-31,1", "05-03-07,2"), { metrics: ["sum:Amount"], groupBy: ["D:month"] });
    expect(assumed.dates?.note).toContain("so its dates were read day/month, the default");
    expect(assumed.dates?.note).toContain(`1 cell of "D" ${yearFirst}`);
    const borrowed = await aggregateTable(csv("A,B,D,Amount", "14/03/2026,03/14/2026,24-12-31,1", "15/03/2026,03/15/2026,05-03-07,2"), { metrics: ["sum:Amount"], groupBy: ["D:month"] });
    expect(borrowed.dates?.columns.D?.borrow_conflict).toBeDefined();
    expect(borrowed.dates?.note).toContain("prove both orders");
    expect(borrowed.dates?.note).toContain(`1 cell of "D" ${yearFirst}`);
    const conflict = await aggregateTable(csv("D,Amount", "24-12-31,1", "14/03/26,2", "03/14/26,3", "13/03/26,4", "05/03/26,5"), { metrics: ["sum:Amount"], groupBy: ["D:month"] });
    expect(conflict.dates?.note).toContain("mixes date orders");
    expect(conflict.dates?.note).toContain(`1 cell of "D" ${yearFirst}`);
    const tie = await aggregateTable(csv("D,Amount", "24-12-31,1", "14/03/26,2", "03/14/26,3", "05/03/26,4"), { metrics: ["sum:Amount"], groupBy: ["D:month"] });
    expect(tie.dates?.columns.D?.tie).toBe(true);
    expect(tie.dates?.note).toContain("as many cells that fit only day/month as only month/day");
    expect(tie.dates?.note).toContain(`1 cell of "D" ${yearFirst}`);
  });

  it("with date_order given, says that the column's cells that fit only the other order were left out", async () => {
    const result = await aggregateTable(csv("A,Amount", "01/02/2026,1", "25/03/2026,2"), { metrics: ["min:A", "max:A"], dateOrder: "month-first" });
    expect(result.groups[0]!.values).toEqual({ "min:A": "2026-01-02", "max:A": "2026-01-02" });
    expect(result.dates?.columns.A?.values_not_dates).toEqual({ cells: 1, lines: [3] });
    expect(result.dates?.note).toBe("1 cell of \"A\" fits only day/month, not the month/day order given, so it was not read as a date (values_not_dates); if the answer depends on it, say so.");
  });

  it("borrows from a sibling column whose first 1,000 values are placeholders", async () => {
    const lines = ["Ordered,Shipped,Amount", ...Array.from({ length: 1_001 }, () => "n/a,05/04/2026,1"), "14/03/2026,06/04/2026,1"];
    const result = await aggregateTable(doc("csv", lines.join("\n")), { metrics: ["count"], groupBy: ["Shipped:month"] }, undefined, { dateOrder: "month-first" });
    expect([result.dates?.columns.Shipped?.basis, result.dates?.columns.Shipped?.ambiguous_read_as]).toEqual(["table", "day-first"]);
  });

  it("writes no tie sentence when no cell fits both orders", async () => {
    const result = await aggregateTable(csv("Date,Amount", "14/03/2026,1", "03/14/2026,2"), { metrics: ["sum:Amount"], groupBy: ["Date:month"] });
    expect([result.dates?.columns.Date?.tie, result.dates?.note]).toEqual([true, undefined]);
  });
});

describe("totals (review fixes)", () => {
  const leftOut = (result: Awaited<ReturnType<typeof aggregateTable>>) => (totalsResultFields(result.totals).total_rows_left_out as Array<{ line: number }> | undefined)?.map((entry) => entry.line);

  it("reads סה\"כ written with Word's typographic quotes, in a CSV file and a pipe table", async () => {
    for (const label of ["סה”כ", "סה“כ", "סה’’כ", "סה„כ"]) {
      const result = await aggregateTable(csv("פריט,סכום", "א,100", "ב,200", "ג,300", `${label},600`), { metrics: ["sum:סכום"] });
      expect([label, result.groups[0]!.values["sum:סכום"], leftOut(result)]).toEqual([label, 600, [5]]);
    }
    const pipes = await aggregateTable(doc("docx", ["| פריט | סכום |", "| א | 100 |", "| ב | 200 |", "| סה”כ | 300 |"].join("\n")), { metrics: ["sum:סכום"] });
    expect(pipes.groups[0]!.values["sum:סכום"]).toBe(300);
  });

  it("finds the total word after a repeated year or date, on an exact label or a sum", async () => {
    const years = await aggregateTable(csv("שנה,קטגוריה,סכום", "2024,שכר,100", "2024,שכירות,200", '2024,"סה""כ",300', "2025,שכר,150", "2025,שכירות,250", '2025,"סה""כ",400'), { metrics: ["sum:סכום"] });
    expect(years.groups[0]!.values["sum:סכום"]).toBe(700);
    const ledger = await aggregateTable(csv("תאריך,תיאור,סכום", "05/01/2026,דלק,100", "12/01/2026,חשמל,200", '31/01/2026,"סה""כ ינואר",300'), { metrics: ["sum:סכום"] });
    expect(ledger.groups[0]!.values["sum:סכום"]).toBe(300);
    // After an invoice number, a supplier whose name starts with a total word is data.
    const suppliers = await aggregateTable(csv("Invoice,Supplier,Amount", "1001,Shell,100", "1002,Paz,250", "1003,Total Energies,350"), { metrics: ["sum:Amount"] });
    expect(suppliers.groups[0]!.values["sum:Amount"]).toBe(700);
  });

  it("takes no unlabelled row for a total on an id that adds up, nor on half its numbers", async () => {
    const ids = await aggregateTable(csv("ID,Name,Amount", "1,Alice,100", "2,Bob,200", "3,,50", "4,Dan,70"), { metrics: ["sum:Amount"] });
    expect([ids.groups[0]!.values["sum:Amount"], leftOut(ids)]).toEqual([420, undefined]);
    const qty = await aggregateTable(csv("SKU,Qty,Amount", "A1,1,10", "A2,2,25", ",3,40"), { metrics: ["sum:Amount"] });
    expect([qty.groups[0]!.values["sum:Amount"], leftOut(qty)]).toEqual([75, undefined]);
  });

  it("tells subtotals under merged region cells past 4,096 filled cells, as runs", async () => {
    const rows: string[] = [row(1, ["Region", "Item", "Amount"])];
    const merges: string[] = [];
    let at = 2;
    for (let block = 0; block < 450; block++) {
      merges.push(`A${at}:A${at + 10}`);
      for (let item = 0; item < 10; item++) rows.push(row(at++, [item === 0 ? `R${block}` : null, `i${item}`, 1]));
      rows.push(row(at++, [null, `סה"כ R${block}`, 10]));
    }
    const extracted = await read(await book([{ xml: `<worksheet ${S}><sheetData>${rows.join("")}</sheetData><mergeCells count="${merges.length}">${merges.map((ref) => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells></worksheet>` }]));
    expect(extracted.filledCells!.cells.length).toBe(450);
    const result = await aggregateTable(doc("xlsx", extracted.text, { filledCells: extracted.filledCells }), { metrics: ["sum:Amount"] });
    expect([result.groups[0]!.values["sum:Amount"], result.totals?.totals?.count]).toEqual([4_500, 450]);
  }, 30_000);

  it("matches an Excel table's SUBTOTAL(109) to the rows it shows, with hidden rows", async () => {
    const xml = `<worksheet ${S}><sheetData>${row(1, ["Region", "Amount"])}${row(2, ["North", 100])}${row(3, ["South", 200], ' hidden="1"')}${row(4, ["East", 300])}${row(5, ["Total", { v: 400, f: "SUBTOTAL(109,[Amount])" }])}</sheetData><tableParts count="1"><tablePart r:id="rIdX0"/></tableParts></worksheet>`;
    const table = `<table ${S} id="1" name="T" displayName="T" ref="A1:B5" totalsRowCount="1"><tableColumns count="2"><tableColumn id="1" name="Region"/><tableColumn id="2" name="Amount" totalsRowFunction="sum"/></tableColumns></table>`;
    const extracted = await read(await book([{ xml, related: [{ type: `${REL}/table`, target: "../tables/table1.xml", xml: table }] }]));
    const result = await aggregateTable(doc("xlsx", extracted.text, { totalHints: extracted.totalHints }), { metrics: ["sum:Amount"] });
    expect(totalsResultFields(result.totals).printed_total_check).toEqual([{ column: "Amount", line: 7, printed: 400, rows_add_to: 400, match: true, over: "the rows Excel shows, without the hidden ones" }]);
  });

  it("checks the printed sum, not a MAX row after it, and keeps an average row out of what the rows add to", async () => {
    const xml = `${row(1, ["Item", "Amount"])}${row(2, ["a", 100])}${row(3, ["b", 300])}${row(4, ["c", 200])}${row(5, ["Total", { v: 600, f: "SUBTOTAL(9,B2:B4)" }])}${row(6, ["Highest", { v: 300, f: "SUBTOTAL(4,B2:B4)" }])}`;
    const extracted = await read(await book([{ xml }]));
    expect(extracted.totalHints).toEqual([{ line: 7, kind: "formula", columns: [1, 1] }, { line: 8, kind: "formula", columns: [1, 1], notSum: true }]);
    const result = await aggregateTable(doc("xlsx", extracted.text, { totalHints: extracted.totalHints }), { metrics: ["sum:Amount"] });
    expect(totalsResultFields(result.totals).printed_total_check).toEqual([{ column: "Amount", line: 7, printed: 600, rows_add_to: 600, match: true }]);
    const average = await aggregateTable(csv("סוכן,מכירות", "דנה,1000", "אבי,3000", "רון,2000", '"סה""כ",6000', "ממוצע,2000"), { metrics: ["sum:מכירות"] });
    expect(totalsResultFields(average.totals).printed_total_check).toEqual([{ column: "מכירות", line: 5, printed: 6000, rows_add_to: 6000, match: true }]);
  });

  it("applies a SUM mark only to the table whose columns it is in, not to a table beside it", async () => {
    const xml = `${row(1, ["Item", "Cost", null, "Name", "Pay"])}${row(2, ["x", 1, null, "Dana", 10])}${row(3, ["y", 2, null, "Avi", 20])}${row(4, ["Total", { v: 3, f: "SUM(B2:B3)" }, null, "Ron", 30])}${row(5, [null, null, null, "Noa", 40])}`;
    const extracted = await read(await book([{ xml }]));
    const pay = await aggregateTable(doc("xlsx", extracted.text, { totalHints: extracted.totalHints }), { metrics: ["sum:Pay"] });
    expect(pay.groups[0]!.values["sum:Pay"]).toBe(100);
    const cost = await aggregateTable(doc("xlsx", extracted.text, { totalHints: extracted.totalHints }), { metrics: ["sum:Cost"] });
    expect(cost.groups[0]!.values["sum:Cost"]).toBe(3);
  });

  it("marks =+SUM( and a chain of the cells above as totals", async () => {
    const xml = `${row(1, ["Year", "Amount"])}${row(2, [2021, 100])}${row(3, [2022, 300])}${row(4, [null, { v: 400, f: "+SUM(B2:B3)" }])}`;
    const extracted = await read(await book([{ xml }]));
    expect(extracted.totalHints).toEqual([{ line: 6, kind: "formula", columns: [1, 1] }]);
  });

  it("lists VAT and carried-forward rows as possible, keeps them out of what the rows add to, and never confirms a sum with them", async () => {
    const invoice = await aggregateTable(csv("פריט,סכום", "א,400", "ב,200", '"סה""כ",600', '"מע""מ 17%",102', '"סה""כ לתשלום",702'), { metrics: ["sum:סכום"] });
    const fields = totalsResultFields(invoice.totals);
    expect((fields.possible_total_rows as Array<{ line: number; why: string }>).map((entry) => [entry.line, entry.why])).toEqual([[5, "a VAT or carried-forward row: kept in the metrics"]]);
    expect((fields.printed_total_check as Array<{ match: boolean; rows_add_to: number }>)[0]).toMatchObject({ rows_add_to: 600, match: false });
  });

  it("reads Excel's Subtotal rows of other functions: Average is possible, Count, Max and Min are no printed sums", () => {
    expect([totalLabelOf("Kansas Average")?.average, totalLabelOf("Grand Average")?.average, totalLabelOf("Kansas Count")?.notSum, totalLabelOf("Kansas Total‏")?.suffix]).toEqual([true, true, true, true]);
  });

  it("drops 'All' and 'סיכום' alone only with a sum of the rows above", async () => {
    const bundle = await aggregateTable(csv("Plan,Price", "Basic,10", "Pro,20", "All,25"), { metrics: ["sum:Price"] });
    expect([bundle.groups[0]!.values["sum:Price"], leftOut(bundle)]).toEqual([55, undefined]);
    const margin = await aggregateTable(csv("Plan,Price", "Basic,10", "Pro,20", "Team,30", "All,60"), { metrics: ["sum:Price"] });
    expect([margin.groups[0]!.values["sum:Price"], leftOut(margin)]).toEqual([60, [5]]);
  });
});

describe("search (review fixes)", () => {
  it("leaves total rows, cached zeros and numbers stored as text out of the card's profile", async () => {
    const lines = ["ספק,סכום", ...Array.from({ length: 30 }, (_, at) => `ספק ${at % 4},${(at + 1) * 100}`), '"סה""כ",46500'];
    const profile = await profileTables(lines, "csv", undefined, { format: "csv" } as DocumentMeta);
    expect(profile!.tables[0]).toMatchObject({ rows: 30, totalRowsLeftOut: 1, columns: [expect.anything(), expect.objectContaining({ name: "סכום", min: 100, max: 3000 })] });
    const zeros = await profileTables(["## Sheet 1: S", "Row 1: | a | b |", "Row 2: | x | 5 |", "Row 3: | y | 0 |", "Row 4: | z | 7 |"], "xlsx", undefined, { format: "xlsx", formulaZeros: { cells: [[4, 1]], total: 1 } } as DocumentMeta);
    expect(zeros!.tables[0]!.columns[1]).toMatchObject({ min: 5, max: 7 });
  });

  it("keeps the overview's tables within a small result limit, shortening them before the raw prefix", async () => {
    const tables = Array.from({ length: 60 }, (_, at) => [`Table ${at}`, `| ${Array.from({ length: 20 }, (_, column) => `Column number ${column} of table ${at}`).join(" | ")} |`, `| ${Array.from({ length: 20 }, () => "1").join(" | ")} |`, ""].join("\n")).join("\n");
    const { run } = await opened("many.md", utf8(tables), { budget: { inlineTokens: 10, toolResultCharacters: 12_000 } });
    const overview = await run("get_document_overview", {});
    expect(overview.truncated).toBeUndefined();
    expect(Array.isArray(overview.tables)).toBe(true);
    expect(overview.tables_total).toBe(60);
    expect(JSON.stringify(overview).length).toBeLessThanOrEqual(12_000);
  });
});

// ---------------------------------------------------------------------------------------------

describe("numbers stored as text past the cap, and on the card (verification fixes)", () => {
  /** A ledger on lines 4 to 10,003: column 0 (an account id) stored as text on every line, column 1 (an amount) on every second line. */
  const ledger = () => {
    const builder = new CellListBuilder();
    for (let at = 0; at < 10_000; at++) {
      builder.add(4 + at, 0);
      if (at % 2 === 0) builder.add(4 + at, 1);
    }
    return builder.list()!;
  };

  it("never sums an unlisted text cell silently when another column's run keeps growing past the cap (guardrail 1)", () => {
    const list = ledger();
    expect([list.total, list.cells.length, list.unlisted]).toEqual([15_000, MAX_META_CELLS, 905]);
    // The unlisted cells are the amounts from the first one past the cap to the last.
    expect(list.unlistedLines).toEqual([8_194, 10_002]);
    const numbers = new MetricNumbers({ textNumberCells: list } as DocumentMeta);
    let sum = 0;
    for (let at = 0; at < 10_000; at++) sum += numbers.read("10", 4 + at, 1, "sum:Amount", "sum") ?? 0;
    expect(sum).toBe(59_050);
    const fields = numbersResultFields(numbers.report());
    expect(fields.unlisted_text_numbers_note).toBe("This workbook stores more numbers as text than were listed when it was read (905 more cells): those cells could not be told apart, and were counted as numbers. Say so in your answer: Excel's SUM leaves them out.");
  });

  it("gives no unlisted note for a clean sheet after one past the cap", () => {
    const builder = new CellListBuilder();
    // Sheet "Messy": a text amount on every second line, 4,500 cells; sheet "Clean" from line 9,010 holds only numbers.
    for (let at = 0; at < 4_500; at++) builder.add(4 + 2 * at, 1);
    const list = builder.list()!;
    expect([list.unlisted, list.unlistedLines]).toEqual([404, [8_196, 9_002]]);
    const clean = new MetricNumbers({ textNumberCells: list } as DocumentMeta);
    for (let line = 9_010; line < 9_017; line++) expect(clean.read("5", line, 1, "sum:Amount", "sum")).toBe(5);
    expect(numbersResultFields(clean.report()).unlisted_text_numbers_note).toBeUndefined();
    // Read inside the unlisted lines, the note is given.
    const messy = new MetricNumbers({ textNumberCells: list } as DocumentMeta);
    expect(messy.read("5", 9_000, 1, "sum:Amount", "sum")).toBe(5);
    expect(numbersResultFields(messy.report()).unlisted_text_numbers_note).toMatch(/^This workbook stores more numbers as text than were listed/);
  });

  it("keeps the unlisted lines through the stored metadata, moved with the lines split, and reads a list without them as before", () => {
    const list = ledger();
    const checked = extractedMetaFields({ text: "", textNumberCells: list }).textNumberCells!;
    expect(checked.unlistedLines).toEqual([8_194, 10_002]);
    // Two pieces of a split line before line 9,000: the lines after it move down by two.
    const stored = storedMetaFields({ textNumberCells: checked }, { keptLines: true, wrapped: 2, continued: [100, 101] }).textNumberCells!;
    expect(stored.unlistedLines).toEqual([8_196, 10_004]);
    // A list cut short by the check itself names the lines of the entries it left out.
    const long = { cells: Array.from({ length: MAX_META_CELLS + 3 }, (_, at): [number, number] => [10 + 2 * at, 1]), total: MAX_META_CELLS + 3 };
    expect(extractedMetaFields({ text: "", textNumberCells: long }).textNumberCells).toMatchObject({ unlisted: 3, unlistedLines: [10 + 2 * MAX_META_CELLS, 10 + 2 * (MAX_META_CELLS + 2)] });
    // A malformed range is dropped, and the list kept.
    expect(extractedMetaFields({ text: "", textNumberCells: { cells: [[3, 1]], total: 9, unlisted: 8, unlistedLines: [9, 4] } as never }).textNumberCells).toEqual({ cells: [[3, 1]], total: 9, unlisted: 8 });
    // A list without unlisted lines (an extractor of your own): every line from its last entry on may hold one.
    const old = cellLookup({ cells: [[3, 1], [7, 1, 9]], total: 50, unlisted: 46 })!;
    expect([old.mayBeUnlisted(2), old.mayBeUnlisted(7), old.mayBeUnlisted(10), old.mayBeUnlisted(1e6)]).toEqual([false, true, true, true]);
    expect(cellLookup({ cells: [], total: 5, unlisted: 5 })!.mayBeUnlisted(1)).toBe(true);
  });

  it("takes a merged label for a filled cell past the cap when another column's run keeps growing (filledCells)", () => {
    const builder = new CellListBuilder();
    for (let line = 1; line <= 9_002; line++) {
      if (line % 2 === 1 && line < 8_990) builder.add(line, 0);
      builder.add(line, 5);
    }
    // "Total" merged down rows 9,000 and 9,001: the second cell is filled, past the cap.
    builder.add(9_001, 0);
    const classifier = createTotalsClassifier({ meta: { format: "xlsx", filledCells: builder.list() } as DocumentMeta, kind: "sheets", header: ["Region", "Amount"], metricColumns: [1], sumColumns: [1], groupColumns: [], includeTotalRows: false });
    const left = ([[8_998, ["A", "10"]], [8_999, ["B", "20"]], [9_000, ["Total", "30"]], [9_001, ["Total", "7"]]] as const).map(([line, cells]) => classifier.leavesOut({ line, cells: [...cells] } as never));
    expect(left).toEqual([false, false, true, false]);
  });

  it("counts a text-stored cell once in the note, however many metrics read it", async () => {
    const rows = Array.from({ length: 4 }, (_, at) => row(at + 2, [`r${at}`, String((at + 1) * 250), String(at + 1)])).join("");
    const { run } = await opened("t.xlsx", await book([{ xml: `${row(1, ["Name", "Amount", "Qty"])}${rows}` }]));
    const result = await run("aggregate_table", { metrics: ["sum:Amount", "avg:Amount", "max:Amount", "sum:Qty"] });
    expect(result.numbers_stored_as_text).toMatchObject({ "sum:Amount": { count: 4 }, "avg:Amount": { count: 4 }, "max:Amount": { count: 4 }, "sum:Qty": { count: 4 } });
    expect(String(result.numbers_stored_as_text_note)).toMatch(/^8 cells hold numbers that the workbook stores as text\./);
  });

  it("profiles a column of numbers stored as text: its cells filled, none in its range, and marked (card)", async () => {
    const lines = ["## Sheet 1: Data", "Columns: | A | B |", "Row 1: | Name | Amount |", "Row 2: | a | 250 |", "Row 3: | b | 500 |", "Row 4: | c | 750 |", "Row 5: | d | 1000 |"];
    const all = (await profileTables(lines, "xlsx", undefined, { format: "xlsx", textNumberCells: { cells: [[4, 1, 7]], total: 4 } } as DocumentMeta))!;
    expect(all.tables[0]!.columns).toEqual([
      { name: "Name", type: "text", filled: 4, distinct: 4 },
      { name: "Amount", type: "number", filled: 4, distinct: 4, storedAsText: 4 },
    ]);
    expect(profileLines(all)[1]).toBe("  Sheet 1: Data: 4 rows; Name (text, 4 values), Amount (number, 4 values, 4 numbers stored as text)");
    const some = (await profileTables(lines, "xlsx", undefined, { format: "xlsx", textNumberCells: { cells: [[4, 1], [7, 1]], total: 2 } } as DocumentMeta))!;
    expect(some.tables[0]!.columns[1]).toEqual({ name: "Amount", type: "number", filled: 4, distinct: 4, min: 500, max: 750, storedAsText: 2 });
    expect(profileLines(some)[1]).toContain("Amount (number, 4 values, 500 to 750, 2 numbers stored as text)");
  });
});
