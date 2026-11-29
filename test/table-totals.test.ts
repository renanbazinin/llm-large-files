// TOOLS-1 (total and subtotal rows, classifier D″ of decision 38) and TOOLS-5 (the rows of a
// minimum or maximum, and `show_rows`), 0.99.15's totals area: the held-out cases of the research
// (roadmap-0.99 research/0.99.15/research/totals.md), the classic edge cases decision 38 names, the
// workbook's own marks (formulas, an Excel table's totals row), and what reaches events.
import { describe, expect, it } from "vitest";
import { aggregateTable, type AggregateRequest } from "../src/aggregate.js";
import { evidenceOf, stubResult } from "../src/evidence.js";
import { SearchableDocument } from "../src/search.js";
import { aggregateToolResult } from "../src/table-result.js";
import { isTotalFormula, MAX_LISTED_TOTAL_ROWS, totalLabelOf, totalsResultFields } from "../src/table-totals.js";
import { toolResultSummary } from "../src/tools.js";
import type { DocumentFormat, DocumentMeta } from "../src/types.js";
import { ALL_UNITS_ON } from "../src/units.js";
import { read, REL, RELS, S, zip } from "./xlsx-fixtures.js";

const doc = (format: DocumentFormat, text: string, meta: Partial<DocumentMeta> = {}) =>
  new SearchableDocument({ meta: { id: "doc_a", name: `t.${format}`, format, ...meta } as never, text });
const csv = (...lines: string[]) => doc("csv", lines.join("\n"));
/** The sum and count of the first group, the lines left out, and the possible lines. */
async function totalsOf(source: SearchableDocument, request: AggregateRequest) {
  const result = await aggregateTable(source, request);
  const fields = totalsResultFields(result.totals);
  const lines = (value: unknown) => (Array.isArray(value) ? value.map((row: { line: number }) => row.line) : undefined);
  return { result, fields, values: result.groups[0]?.values, leftOut: lines(fields.total_rows_left_out), possible: lines(fields.possible_total_rows) };
}

const EXPENSES = [
  "מס' חשבונית,תאריך,ספק,תיאור,סכום",
  "1001,05/01/2026,Total Energies,דלק לרכב,350",
  "1002,06/01/2026,Totally Spies,מוצרי פרסום,1200",
  "1003,07/01/2026,חברת חשמל,\"סה\"\"כ לתשלום מקדמה\",800",
  ",,\"סה\"\"כ סניף צפון\",,2350",
  "1004,08/01/2026,\"סה״כ הובלות בע\"\"מ\",הובלה,400",
  "1005,09/01/2026,Grand Total Cleaning,ניקיון,250",
  "1006,10/01/2026,סך הכל ציוד,ציוד משרדי,650",
  ",,סה״כ סניף דרום,,1300",
  "1007,11/01/2026,Subtotal Software,רישיון,3650",
  ",,Subtotal,,3650",
  ",,סה''כ כללי,,7300",
  ",,,,7300",
];

describe("total rows (TOOLS-1)", () => {
  it("leaves out the subtotals and totals of an expense sheet, and keeps suppliers whose names start with a total word", async () => {
    const { result, fields, values, leftOut } = await totalsOf(csv(...EXPENSES), { metrics: ["sum:סכום", "count", "max:סכום"] });
    expect(values).toEqual({ "sum:סכום": 7300, count: 7, "max:סכום": 3650 });
    expect(leftOut).toEqual([5, 9, 11, 12, 13]);
    // rows_read keeps its meaning: every row read, the total rows too.
    expect([result.rowsRead, result.rowsMatched]).toEqual([12, 7]);
    const rows = fields.total_rows_left_out as Array<{ line: number; label?: string; values: Record<string, string>; why: string }>;
    expect(rows.find((row) => row.line === 12)).toEqual({ line: 12, label: "סה''כ כללי", values: { "סכום": "7300" }, why: "a total label, its key cells empty" });
    // The unlabelled total under the table is listed with no label.
    expect(rows.find((row) => row.line === 13)).toEqual({ line: 13, values: { "סכום": "7300" }, why: "the sum of the rows above, with no label" });
    expect(fields.printed_total_check).toEqual([{ column: "סכום", line: 13, printed: 7300, rows_add_to: 7300, match: true }]);
    expect(fields.total_rows_note).toBe("5 total or subtotal rows were left out of the metrics and rows_matched (rows_read counts them). include_total_rows: true counts them.");
    expect(fields.possible_total_rows).toBeUndefined();
    const suppliers = await aggregateTable(csv(...EXPENSES), { metrics: ["sum:סכום"], groupBy: ["ספק"], limit: 50 });
    expect(suppliers.groups.map((group) => group.key["ספק"]).sort()).toEqual(["Grand Total Cleaning", "Subtotal Software", "Total Energies", "Totally Spies", "חברת חשמל", "סה״כ הובלות בע\"מ", "סך הכל ציוד"].sort());
    // A description that starts with a total word is data.
    const advance = await aggregateTable(csv(...EXPENSES), { metrics: ["sum:סכום"], filters: [{ column: "תיאור", op: "contains", value: "לתשלום מקדמה" }] });
    expect([advance.rowsMatched, advance.groups[0]!.values["sum:סכום"]]).toEqual([1, 800]);
  });

  it("reads every spelling of the vocabulary as a total label", async () => {
    for (const label of ['סה"כ', "סה״כ", "סה''כ", "סהכ", "סה'כ", "סה׳כ", "סך הכל", "סך הכל:", "סך הכול", "סיכום", "Total", "TOTAL", "Totals", "Total:", "Subtotal", "Sub-total", "Grand total", "Grand Totals", "All", "‏סה\"כ‏"]) {
      const { values, leftOut } = await totalsOf(csv("פריט,סכום", "א,100", "ב,200", "ג,300", `"${label.replace(/"/g, '""')}",600`), { metrics: ["sum:סכום", "count"] });
      expect([label, values, leftOut]).toEqual([label, { "sum:סכום": 600, count: 3 }, [5]]);
    }
    // Not a total word: a longer word, or "All" inside a label.
    for (const label of ["Totally Spies", "סיכומים", "Allianz", "All Saints", "Subtotals Inc."]) expect([label, totalLabelOf(label)?.average]).toEqual([label, label === "Subtotals Inc." ? false : undefined]);
  });

  it("keeps Total Energies whose amount equals the two rows above it, and lists it as possible", async () => {
    const { values, leftOut, possible, fields } = await totalsOf(csv("ספק,סכום", "Shell,100", "Paz,250", "Total Energies,350"), { metrics: ["sum:סכום", "count"] });
    expect(values).toEqual({ "sum:סכום": 700, count: 3 });
    expect(leftOut).toBeUndefined();
    expect(possible).toEqual([4]);
    expect(fields.total_rows_note).toBe("1 row looks like a total but was counted in the metrics: possible_total_rows.");
    // Over three rows the sum is taken for proof: the known false positive, listed with its values.
    const three = await totalsOf(csv("ספק,סכום", "Shell,100", "Paz,250", "Delek,50", "Total Energies,400"), { metrics: ["sum:סכום"] });
    expect([three.values, three.leftOut]).toEqual([{ "sum:סכום": 400 }, [5]]);
  });

  it("keeps Total Wine & More on a row with an empty invoice number, and a quantity with no SKU", async () => {
    // Invoice numbers of text: a key column, empty on the row. An English prefix with no sum over 3 rows is only possible.
    const text = await totalsOf(csv("Invoice,Supplier,Amount", "INV-1,Costco,100", "INV-2,Walmart,250", ",Total Wine & More,350"), { metrics: ["sum:Amount", "count"] });
    expect([text.values, text.leftOut, text.possible]).toEqual([{ "sum:Amount": 700, count: 3 }, undefined, [4]]);
    // Invoice numbers of digits: no key column, a narrow table.
    const digits = await totalsOf(csv("Invoice,Supplier,Amount", "17,Costco,100", "18,Walmart,250", ",Total Wine & More,350"), { metrics: ["sum:Amount", "count"] });
    expect([digits.values, digits.leftOut, digits.possible]).toEqual([{ "sum:Amount": 700, count: 3 }, undefined, [4]]);
    // A quantity of 2 after 1 and 1, its SKU empty, its item named: possible, kept.
    const quantity = await totalsOf(csv("SKU,Item,Qty", "A1,Bolt,1", "A2,Nut,1", ",Washer,2"), { metrics: ["sum:Qty"] });
    expect([quantity.values, quantity.leftOut, quantity.possible]).toEqual([{ "sum:Qty": 4 }, undefined, [4]]);
  });

  it("lists an average row as possible and keeps it in the metrics", async () => {
    for (const label of ["ממוצע", "Average", "Avg", "avg."]) {
      const { values, leftOut, fields } = await totalsOf(csv("סוכן,מכירות", "דנה,1000", "אבי,3000", `${label},2000`), { metrics: ["sum:מכירות", "count"] });
      expect([label, values, leftOut]).toEqual([label, { "sum:מכירות": 6000, count: 3 }, undefined]);
      expect(fields.possible_total_rows).toEqual([{ line: 4, label, values: { "מכירות": "2000" }, why: "an average row: kept in the metrics" }]);
    }
    // A total under an average row is still a total, and the average is no part of the sums it is checked against.
    const both = await totalsOf(csv("סוכן,מכירות", "דנה,1000", "אבי,3000", "רון,2000", "ממוצע,2000", "Total X,6000"), { metrics: ["sum:מכירות"] });
    expect([both.values, both.leftOut, both.possible]).toEqual([{ "sum:מכירות": 8000 }, [6], [5]]);
    const hebrew = await totalsOf(csv("סוכן,מכירות", "דנה,1000", "אבי,3000", "ממוצע,2000", '"סה""כ סוכנים",4000'), { metrics: ["sum:מכירות"] });
    expect([hebrew.values, hebrew.leftOut, hebrew.possible]).toEqual([{ "sum:מכירות": 6000 }, [5], [4]]);
  });

  it("reads the suffix labels of Excel's Subtotal command, gated by structure", async () => {
    const wide = await totalsOf(csv("State,City,Sales", "Kansas,Wichita,100", "Kansas,Topeka,200", "Kansas Total,,300", "Iowa,Ames,50", "Iowa,Davenport,25", "Iowa Total,,75", "Grand Total,,375"), { metrics: ["sum:Sales", "count"], groupBy: ["State"] });
    expect(wide.leftOut).toEqual([4, 7, 8]);
    expect(wide.result.groups.map((group) => [group.key.State, group.values["sum:Sales"]])).toEqual([["Kansas", 300], ["Iowa", 75]]);
    const narrow = await totalsOf(csv("State,Sales", "Kansas,100", "Kansas,200", "Kansas Total,300", "Iowa,50", "Iowa,25", "Iowa Total,75"), { metrics: ["sum:Sales"] });
    expect([narrow.values, narrow.leftOut]).toEqual([{ "sum:Sales": 375 }, [4, 7]]);
    // A name that ends in "Total", not after its group and not a sum: possible, kept.
    const name = await totalsOf(csv("Supplier,Amount", "Acme,100", "Globex,250", "Elf Total,90"), { metrics: ["sum:Amount"] });
    expect([name.values, name.leftOut, name.possible]).toEqual([{ "sum:Amount": 440 }, undefined, [4]]);
  });

  it("finds subtotals and a grand total in nested groups, before the filters", async () => {
    const nested = () => csv("אזור,סניף,סכום", "צפון,חיפה,100", "צפון,עכו,50", '"סה""כ צפון",,150', "דרום,אשדוד,70", "דרום,אילת,30", '"סה""כ דרום",,100', '"סה""כ כללי",,250');
    const all = await totalsOf(nested(), { metrics: ["sum:סכום", "count"] });
    expect([all.values, all.leftOut]).toEqual([{ "sum:סכום": 250, count: 4 }, [4, 7, 8]]);
    expect(all.fields.printed_total_check).toEqual([{ column: "סכום", line: 8, printed: 250, rows_add_to: 250, match: true }]);
    // The rows left out are those the filter keeps; the printed total is checked against all rows, and says so.
    const north = await totalsOf(nested(), { metrics: ["sum:סכום"], filters: [{ column: "אזור", op: "contains", value: "צפון" }] });
    expect([north.values, north.leftOut]).toEqual([{ "sum:סכום": 150 }, [4]]);
    expect(north.fields.printed_total_check).toEqual([{ column: "סכום", line: 8, printed: 250, rows_add_to: 250, match: true, over: "all rows of the table, before the filters" }]);
    // include_total_rows counts them, and still lists them.
    const kept = await totalsOf(nested(), { metrics: ["sum:סכום"], includeTotalRows: true });
    expect(kept.values).toEqual({ "sum:סכום": 750 });
    expect((kept.fields.total_rows_counted as Array<{ line: number }>).map((row) => row.line)).toEqual([4, 7, 8]);
    expect(kept.fields.total_rows_left_out).toBeUndefined();
    expect(kept.fields.total_rows_note).toBe("3 total or subtotal rows were counted in the metrics, as include_total_rows asked.");
    // Subtotals with no grand total: no printed total to check.
    const parts = await totalsOf(csv("אזור,סניף,סכום", "צפון,חיפה,100", "צפון,עכו,50", '"סה""כ צפון",,150', "דרום,אשדוד,70", "דרום,אילת,30", '"סה""כ דרום",,100'), { metrics: ["sum:סכום"] });
    expect([parts.values, parts.leftOut, parts.fields.printed_total_check]).toEqual([{ "sum:סכום": 250 }, [4, 7], undefined]);
  });

  it("checks a printed total that does not add up, a rounded one, and one at the top", async () => {
    const wrong = await totalsOf(csv("אזור,סכום", "צפון,100", "דרום,200", '"סה""כ",350'), { metrics: ["sum:סכום"] });
    expect([wrong.values, wrong.fields.printed_total_check]).toEqual([{ "sum:סכום": 300 }, [{ column: "סכום", line: 4, printed: 350, rows_add_to: 300, match: false }]]);
    const rounded = await totalsOf(csv("פריט,מחיר", "א,10.004", "ב,20.004", '"סה""כ",30.01'), { metrics: ["sum:מחיר"] });
    expect(rounded.fields.printed_total_check).toEqual([{ column: "מחיר", line: 4, printed: 30.01, rows_add_to: 30.008, match: true }]);
    const top = await totalsOf(csv("חשבונית,ספק,סכום", ',"סה""כ",300', "1,א,100", "2,ב,200"), { metrics: ["sum:סכום", "count"] });
    expect([top.values, top.leftOut, top.fields.printed_total_check]).toEqual([{ "sum:סכום": 300, count: 2 }, [2], [{ column: "סכום", line: 2, printed: 300, rows_add_to: 300, match: true }]]);
    // An average column on the total row is not a sum: the label is enough, and the average leaves the total out.
    const rate = await totalsOf(csv("סוכן,מכירות,אחוז עמלה", "דנה,1000,5", "אבי,3000,7", '"סה""כ",4000,6.5'), { metrics: ["sum:מכירות", "avg:אחוז עמלה"] });
    expect(rate.values).toEqual({ "sum:מכירות": 4000, "avg:אחוז עמלה": 6 });
  });

  it("tells a total word in a description from a total row, and keeps \"סיכום פגישה\" as data", async () => {
    const phrase = await totalsOf(csv("חשבונית,תיאור,סכום", "17,מקדמה,100", "18,יתרה,200", '19,"סה""כ לתשלום מקדמה",300'), { metrics: ["sum:סכום", "count"] });
    expect([phrase.values, phrase.leftOut, phrase.possible]).toEqual([{ "sum:סכום": 600, count: 3 }, undefined, undefined]);
    const meeting = await totalsOf(csv("תאריך,נושא,שעות", "2026-01-05,סיכום פגישה,2", "2026-01-06,תכנון,3", "2026-01-07,סיכום פגישה,5"), { metrics: ["sum:שעות"] });
    expect([meeting.values, meeting.leftOut, meeting.possible]).toEqual([{ "sum:שעות": 10 }, undefined, undefined]);
  });

  it("reads total rows of `| cell |` tables (DOCX, PDF) the same way", async () => {
    const table = doc("pdf", ["| Item | Amount |", "| Paper | 10 |", "| Ink | 20 |", "| Total | 30 |"].join("\n"));
    const { values, leftOut } = await totalsOf(table, { metrics: ["sum:Amount", "count"] });
    expect([values, leftOut]).toEqual([{ "sum:Amount": 30, count: 2 }, [4]]);
  });

  it("lists 20 total rows and counts the rest", async () => {
    const lines = ["Region,Amount"];
    for (let block = 0; block < 25; block++) lines.push(`R${block},1`, `R${block},2`, `"סה""כ R${block}",3`);
    const { fields, values } = await totalsOf(csv(...lines), { metrics: ["sum:Amount"] });
    expect(values).toEqual({ "sum:Amount": 75 });
    expect((fields.total_rows_left_out as unknown[]).length).toBe(MAX_LISTED_TOTAL_ROWS);
    expect(fields.total_rows_left_out_count).toBe(25);
  });

  it("adds no field to a table with no total row", async () => {
    const result = await aggregateTable(csv("Name,Amount", "A,1", "B,2", "C,3"), { metrics: ["sum:Amount", "count"] });
    expect(result.totals).toBeUndefined();
    const fields = Object.keys(aggregateToolResult(result, { metrics: ["sum:Amount", "count"] }, { id: "doc_a", name: "t.csv", format: "csv" } as DocumentMeta, false, { ...ALL_UNITS_ON, u1: false, u2: false }));
    expect(fields).toEqual(["document", "table", "header_line", "columns", "rows_read", "rows_matched", "groups"]);
  });
});

describe("total rows and merged cells (classic edge cases, decision 38)", () => {
  const SHEET = ["## Sheet 1: מכירות", "Columns: | A | B | C |", "Row 1: | אזור | ספק | סכום |"];

  it("tells a total row by its cells as the file wrote them, before the merged-cell fill", async () => {
    // A2:A5 merged צפון, filled down into rows 3 to 5 (lines 5 to 7): the subtotal's key cell is empty as written.
    const text = [...SHEET, "Row 2: | צפון | חיפה | 100 |", "Row 3: | צפון | עכו | 50 |", "Row 4: | צפון | נהריה | 25 |", "Row 5: | צפון | סה\"כ צפון | 175 |", "Row 6: | דרום | אשדוד | 70 |", "Row 7: | דרום | אילת | 30 |", "Row 8: | דרום | סה\"כ דרום | 100 |", "Row 9: | סה\"כ כללי | סה\"כ כללי | 275 |"].join("\n");
    const filledCells = { cells: [[5, 0], [6, 0], [7, 0], [9, 0], [10, 0], [11, 1], [11, 1]] as Array<[number, number]>, total: 7 };
    const merged = doc("xlsx", text, { filledCells });
    const { values, leftOut, result } = await totalsOf(merged, { metrics: ["sum:סכום"], groupBy: ["אזור"] });
    expect(leftOut).toEqual([7, 10, 11]);
    expect(result.groups.map((group) => [group.key["אזור"], group.values["sum:סכום"]])).toEqual([["צפון", 175], ["דרום", 100]]);
    expect(values).toEqual({ "sum:סכום": 175 });
  });

  it("keeps a real supplier named Total Energies inside a merged block", async () => {
    const text = [...SHEET, "Row 2: | צפון | Shell | 100 |", "Row 3: | צפון | Paz | 250 |", "Row 4: | צפון | Total Energies | 350 |"].join("\n");
    const merged = doc("xlsx", text, { filledCells: { cells: [[5, 0], [6, 0]], total: 2 } });
    const { values, leftOut, possible } = await totalsOf(merged, { metrics: ["sum:סכום", "count"] });
    expect([values, leftOut, possible]).toEqual([{ "sum:סכום": 700, count: 3 }, undefined, [6]]);
  });

  it("does not take a row for a total because a merged total label was filled into it", async () => {
    // A5:A6 merged "סה"כ" over a total row and a data row: row 6 as written has no label.
    const text = ["## Sheet 1: S", "Columns: | A | B | C |", "Row 1: | פריט | הערה | סכום |", "Row 2: | א | x | 100 |", "Row 3: | ב | y | 200 |", "Row 4: | ג | z | 300 |", "Row 5: | סה\"כ |  | 600 |", "Row 6: | סה\"כ | w | 40 |"].join("\n");
    const { values, leftOut } = await totalsOf(doc("xlsx", text, { filledCells: { cells: [[8, 0]], total: 1 } }), { metrics: ["sum:סכום", "count"] });
    expect([values, leftOut]).toEqual([{ "sum:סכום": 640, count: 4 }, [7]]);
  });
});

describe("total rows and numbers (classic edge cases, decision 38)", () => {
  it("checks a printed total as Excel's SUM made it: numbers stored as text are left out of what the rows add to", async () => {
    // B3 is "200" stored as text: Excel's SUM printed 400.
    const text = ["## Sheet 1: S", "Columns: | A | B |", "Row 1: | פריט | סכום |", "Row 2: | א | 100 |", "Row 3: | ב | 200 |", "Row 4: | ג | 300 |", "Row 5: | סה\"כ | 400 |"].join("\n");
    const { leftOut, fields } = await totalsOf(doc("xlsx", text, { textNumberCells: { cells: [[5, 1]], total: 1 } }), { metrics: ["sum:סכום"] });
    expect(leftOut).toEqual([7]);
    expect(fields.printed_total_check).toEqual([{ column: "סכום", line: 7, printed: 400, rows_add_to: 400, match: true }]);
  });

  it("leaves out a SUM row whose cached value is a zero never calculated (fullCalcOnLoad), and checks no printed 0", async () => {
    const text = ["## Sheet 1: S", "Columns: | A | B |", "Row 1: | פריט | סכום |", "Row 2: | א | 100 |", "Row 3: | ב | 200 |", "Row 4: | Energies Corp | 0 |"].join("\n");
    const meta = { totalHints: [{ line: 6, kind: "formula" as const }], formulaZeros: { cells: [[6, 1]] as Array<[number, number]>, total: 1 } };
    const { values, leftOut, fields } = await totalsOf(doc("xlsx", text, meta), { metrics: ["sum:סכום", "count"] });
    expect([values, leftOut, fields.printed_total_check]).toEqual([{ "sum:סכום": 300, count: 2 }, [6], undefined]);
  });

  it("reads negative amounts written with direction marks and a minus sign (RTL exports)", async () => {
    const { leftOut, fields } = await totalsOf(csv("תנועה,סכום", "זיכוי,‎-100", "זיכוי,‎−250.50", "‏סה\"כ‏,‎-350.50"), { metrics: ["sum:סכום"] });
    expect(leftOut).toEqual([4]);
    expect(fields.printed_total_check).toEqual([{ column: "סכום", line: 4, printed: -350.5, rows_add_to: -350.5, match: true }]);
    const brackets = await totalsOf(csv("Account,Amount", "Refund,(100)", "Refund,(250)", ",(350)"), { metrics: ["sum:Amount"] });
    expect([brackets.values, brackets.leftOut]).toEqual([{ "sum:Amount": -350 }, [4]]);
  });
});

describe("the workbook's own marks: formulas and an Excel table's totals row", () => {
  it("knows a total formula from a row total, a running balance and other formulas", () => {
    const yes: Array<[string, number, number]> = [
      ["SUM(B2:B9)", 2, 10], ["=SUM($B$2:$B$9)", 2, 10], ["SUM(B2,B5)", 2, 10], ["sum(b2:b9)", 2, 10], ["SUBTOTAL(9,B2:B9)", 2, 10], ["SUBTOTAL(109, B2:B9)", 2, 10],
      ["AGGREGATE(9,3,B2:B9)", 2, 10], ["SUBTOTAL(109,[Amount])", 2, 10], ["SUM(Table1[Amount])", 2, 10], ["SUM(Table1[[#Data],[Amount]])", 2, 10], ["SUM(B3:B9)", 2, 2], ["_xlfn.AGGREGATE(9,0,B2:B9)", 2, 10],
      ["SUBTOTAL(4,B2:B9)", 2, 10],
      // Lotus's leading "+", and a chain of the cells above (review fixes, 0.99.15).
      ["=+SUM(B2:B9)", 2, 10], ["+SUM(B2:B3)", 2, 4], ["B2+B3", 2, 10], ["=B2+B3+B4", 2, 5],
    ];
    const no: Array<[string, number, number]> = [
      ["SUM(B5:D5)", 5, 5], ["SUM($B$2:B5)", 3, 5], ["SUM(Sheet2!B2:B9)", 2, 10], ["SUM('Q 1'!B2:B9)", 2, 10], ["SUM(B2)", 2, 10], ["SUM(B2:B12)", 2, 10], ["SUM(B2,B12)", 2, 10],
      ["SUBTOTAL(1,B2:B9)", 2, 10], ["SUBTOTAL(101,B2:B9)", 2, 10], ["AGGREGATE(1,3,B2:B9)", 2, 10], ["AGGREGATE(14,6,B2:B9,1)", 2, 10], ["ROUND(SUM(B2:B9),2)", 2, 10], ["SUM(B2:B9)*2", 2, 10],
      ["SUM(Table1[@Amount])", 2, 10], ["SUM([@Amount],[@Tax])", 2, 10], ["SUM(Sales)", 2, 10], ["SUM(B:B)", 2, 10], ["B2+C3", 2, 10], ["B2+B12", 2, 10], ["B2", 2, 10], ["B2+B3*2", 2, 10], ["AVERAGE(B2:B9)", 2, 10], ["SUM()", 2, 10],
    ];
    for (const [formula, column, row] of yes) expect([formula, isTotalFormula(formula, column, row)]).toEqual([formula, true]);
    for (const [formula, column, row] of no) expect([formula, isTotalFormula(formula, column, row)]).toEqual([formula, false]);
  });

  const SHEET_XML = (rows: string) => `<worksheet ${S}><sheetData>${rows}</sheetData></worksheet>`;
  const cell = (reference: string, value: string | number, formula?: string) =>
    typeof value === "number" ? `<c r="${reference}">${formula ? `<f>${formula}</f>` : ""}<v>${value}</v></c>` : `<c r="${reference}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const row = (number: number, ...cells: string[]) => `<row r="${number}">${cells.join("")}</row>`;

  it("records the rows a SUM or SUBTOTAL formula marks, at their lines, on every sheet", async () => {
    const first = [row(1, cell("A1", "Item"), cell("B1", "Amount"), cell("C1", "Balance")),
      row(2, cell("A2", "Paper"), cell("B2", 100), cell("C2", 100, "SUM($B$2:B2)")),
      row(3, cell("A3", "Ink"), cell("B3", 250), cell("C3", 350, "SUM($B$2:B3)")),
      row(4, cell("A4", "Energies Corp"), cell("B4", 350, "SUM(B2:B3)"))].join("");
    const second = [row(1, cell("A1", "Name"), cell("B1", "Q1"), cell("C1", "Q2"), cell("D1", "Year")),
      row(2, cell("A2", "Dana"), cell("B2", 1), cell("C2", 2), cell("D2", 3, "SUM(B2:C2)")),
      row(3, cell("A3", "Avi"), cell("B3", 3), cell("C3", 4), cell("D3", 7, "SUM(B3:C3)")),
      row(4, cell("A4", "Grand"), cell("B4", 4, "SUBTOTAL(9,B2:B3)"), cell("C4", 6, "SUBTOTAL(9,C2:C3)"), cell("D4", 10, "SUBTOTAL(9,D2:D3)"))].join("");
    const bytes = await zip({
      "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="One" sheetId="1" r:id="rId1"/><sheet name="Two" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": SHEET_XML(first),
      "xl/worksheets/sheet2.xml": SHEET_XML(second),
    });
    const extracted = await read(bytes);
    const lines = extracted.text.split("\n");
    expect(extracted.totalHints).toEqual([{ line: 6, kind: "formula", columns: [1, 1] }, { line: 13, kind: "formula", columns: [1, 3] }]);
    expect([lines[5], lines[12]]).toEqual(["Row 4: | Energies Corp | 350 |", "Row 4: | Grand | 4 | 6 | 10 |"]);
    // The text is the same as before: the formula is a mark of the metadata, not of the text.
    expect(lines[4]).toBe("Row 3: | Ink | 250 | 350 |");
    const result = await aggregateTable(doc("xlsx", extracted.text, { totalHints: extracted.totalHints }), { metrics: ["sum:Amount", "count"] });
    expect(result.groups[0]!.values).toEqual({ "sum:Amount": 350, count: 2 });
    expect(totalsResultFields(result.totals).total_rows_left_out).toEqual([{ line: 6, label: "Energies Corp", values: { Amount: "350" }, why: "a SUM or SUBTOTAL formula" }]);
    const year = await aggregateTable(doc("xlsx", extracted.text, { totalHints: extracted.totalHints }), { table: 2, metrics: ["sum:Year"] });
    expect(year.groups[0]!.values).toEqual({ "sum:Year": 10 });
  });

  it("records the totals row of an Excel table from its table part, whatever its cells hold", async () => {
    const rows = [row(1, cell("A1", "Region"), cell("B1", "Amount")), row(2, cell("A2", "North"), cell("B2", 100)), row(3, cell("A3", "South"), cell("B3", 200)),
      row(4, cell("A4", "East"), cell("B4", 300)), row(5, cell("A5", "Summary"), cell("B5", 600))].join("");
    const bytes = await zip({
      "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet ${S}><sheetData>${rows}</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>`,
      "xl/worksheets/_rels/sheet1.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/table" Target="../tables/table1.xml"/></Relationships>`,
      "xl/tables/table1.xml": `<table ${S} id="1" name="Table1" displayName="Table1" ref="A1:B5" totalsRowCount="1"><tableColumns count="2"><tableColumn id="1" name="Region" totalsRowLabel="Summary"/><tableColumn id="2" name="Amount" totalsRowFunction="sum"/></tableColumns></table>`,
    });
    const extracted = await read(bytes);
    expect(extracted.totalHints).toEqual([{ line: 7, kind: "table", columns: [0, 1] }]);
    const result = await aggregateTable(doc("xlsx", extracted.text, { totalHints: extracted.totalHints }), { metrics: ["sum:Amount", "count"] });
    expect(result.groups[0]!.values).toEqual({ "sum:Amount": 600, count: 3 });
    expect(totalsResultFields(result.totals).printed_total_check).toEqual([{ column: "Amount", line: 7, printed: 600, rows_add_to: 600, match: true }]);
    // A table with no totals row marks nothing.
    const plain = await read(await zip({
      "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet ${S}><sheetData>${rows}</sheetData></worksheet>`,
      "xl/worksheets/_rels/sheet1.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/table" Target="../tables/table1.xml"/></Relationships>`,
      "xl/tables/table1.xml": `<table ${S} id="1" name="Table1" displayName="Table1" ref="A1:B5" totalsRowShown="0"/>`,
    }));
    expect(plain.totalHints).toBeUndefined();
  });
});

describe("what reaches events of total rows (principle 9)", () => {
  it("gives evidence and steps lines and counts only, and keeps the totals in a stand-in", async () => {
    const result = await aggregateTable(csv(...EXPENSES), { metrics: ["sum:סכום"] });
    const meta = { id: "doc_a", name: "t.csv", format: "csv" } as DocumentMeta;
    const tool = aggregateToolResult(result, { metrics: ["sum:סכום"] }, meta, false);
    const call = { id: "c1", name: "aggregate_table", args: { document_id: "doc_a", metrics: ["sum:סכום"] } };
    const evidence = evidenceOf(call, tool)!;
    // The printed total and the rows left out can be cited.
    expect(evidence.lines).toEqual([[1, 5], [9, 9], [11, 13]]);
    expect(JSON.stringify(evidence)).not.toContain("סה");
    expect(toolResultSummary("Aggregate t.csv", tool)).toBe(" — 7 rows");
    const big = { ...tool, groups: Array.from({ length: 60 }, (_, index) => ({ group: { ספק: `ספק ${index}` }, "sum:סכום": index, lines: [index + 2] })) };
    const stub = stubResult(call, big)!;
    expect(stub.printed_total_check).toEqual(tool.printed_total_check);
    expect(stub.total_rows_left_out).toEqual(tool.total_rows_left_out);
  });
});

describe("the rows of a minimum or a maximum, and show_rows (TOOLS-5)", () => {
  const PAY = () => csv("Name,Team,Pay,Start", "Dana,A,9000,2026-03-01", "Avi,A,12000,2025-01-15", "Ron,B,7000,2024-06-30", "Noa,B,12000,2026-01-02", "Eli,A,5000,2023-09-09", "Tal,B,7000,2022-02-02");

  it("keeps the rows of each minimum and maximum, every tied row", async () => {
    const result = await aggregateTable(PAY(), { metrics: ["max:Pay", "min:Pay", "count"] });
    expect(result.groups[0]).toEqual({ key: {}, count: 6, values: { "max:Pay": 12000, "min:Pay": 5000, count: 6 }, lines: [2, 3, 4], extremes: { "max:Pay": [3, 5], "min:Pay": [6] } });
    const teams = await aggregateTable(PAY(), { metrics: ["min:Pay"], groupBy: ["Team"], orderBy: "key" });
    expect(teams.groups.map((group) => [group.key.Team, group.extremes])).toEqual([["A", { "min:Pay": [6] }], ["B", { "min:Pay": [4, 7] }]]);
    // A column of dates: the row of the earliest.
    const dates = await aggregateTable(PAY(), { metrics: ["min:Start"] });
    expect(dates.groups[0]!.extremes).toEqual({ "min:Start": [7] });
    // In the tool's result, and in its evidence.
    const meta = { id: "doc_a", name: "t.csv", format: "csv" } as DocumentMeta;
    const tool = aggregateToolResult(result, { metrics: ["max:Pay", "min:Pay", "count"] }, meta, false);
    expect((tool.groups as Array<Record<string, unknown>>)[0]!.extreme_lines).toEqual({ "max:Pay": [3, 5], "min:Pay": [6] });
    expect(evidenceOf({ id: "c", name: "aggregate_table", args: { document_id: "doc_a" } }, tool)!.lines).toEqual([[1, 6]]);
  });

  it("lists the top rows by the first metric, the smallest first for min, and the first rows for a count", async () => {
    const top = await aggregateTable(PAY(), { metrics: ["sum:Pay"], showRows: 3 });
    expect(top.top).toEqual({ by: "sum:Pay", cut: false, rows: [
      { line: 3, cells: { Name: "Avi", Team: "A", Pay: "12000", Start: "2025-01-15" } },
      { line: 5, cells: { Name: "Noa", Team: "B", Pay: "12000", Start: "2026-01-02" } },
      { line: 2, cells: { Name: "Dana", Team: "A", Pay: "9000", Start: "2026-03-01" } },
    ] });
    const lowest = await aggregateTable(PAY(), { metrics: ["min:Pay"], showRows: 2, filters: [{ column: "Team", op: "=", value: "B" }] });
    expect(lowest.top!.rows.map((row) => row.line)).toEqual([4, 7]);
    const first = await aggregateTable(PAY(), { metrics: ["count"], showRows: 2 });
    expect([first.top!.by, first.top!.rows.map((row) => row.line)]).toEqual(["the order of the table", [2, 3]]);
    const tool = aggregateToolResult(top, { metrics: ["sum:Pay"], showRows: 3 }, { id: "doc_a", name: "t.csv", format: "csv" } as DocumentMeta, false);
    expect([tool.top_rows_by, (tool.top_rows as unknown[]).length]).toEqual(["sum:Pay", 3]);
    // Total rows are not top rows.
    const totals = await aggregateTable(csv("Name,Pay", "Dana,9000", "Avi,12000", "Total,21000"), { metrics: ["max:Pay"], showRows: 5 });
    expect(totals.top!.rows.map((row) => row.line)).toEqual([3, 2]);
    expect(totals.groups[0]!.extremes).toEqual({ "max:Pay": [3] });
  });

  it("keeps the top rows within a size, and says so when it cut them", async () => {
    const notes = Array.from({ length: 20 }, (_, index) => `Note ${index}`);
    const wide = [`Name,${notes.join(",")},Pay`, ...Array.from({ length: 50 }, (_, index) => `N${index},${notes.map(() => "x".repeat(300)).join(",")},${index}`)];
    const result = await aggregateTable(csv(...wide), { metrics: ["max:Pay"], showRows: 50 });
    expect(result.top!.cut).toBe(true);
    expect(result.top!.rows.length).toBeLessThan(50);
    expect(result.top!.rows[0]!.cells["Note 0"]).toHaveLength(120);
  });
});
