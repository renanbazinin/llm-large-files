// Decisions 53 and 54 (Nov 28, after the 0.99.15 build's third review), and the wording minors of
// the dates2 recheck:
// - 53: a column whose own cells tie counts as no proof (extends 48): it borrows from the table's
//   other date columns, then the file; its entry keeps `tie: true` and the counts.
// - 54: when tied lenders were skipped and the default was used, the sentence says the other dates
//   of the table and file show both orders equally; the old sentence stays when nothing shows any
//   order.
// - 'first lines' only when the lenders' odd lines were capped; one sentence when a lender has odd
//   cells and the file disagrees; a custom-formats lender is sorted by its formats of the other order.
import { describe, expect, it } from "vitest";
import type { DocumentMeta } from "../src/index.js";
import { aggregateTable, type AggregateRequest } from "../src/aggregate.js";
import { SearchableDocument } from "../src/search.js";
import { datesResultFields } from "../src/table-dates.js";
import type { DocumentFormat } from "../src/types.js";

const doc = (format: DocumentFormat, text: string, meta: Partial<DocumentMeta> = {}) => new SearchableDocument({ meta: { id: "doc_a", name: `t.${format}`, format, ...meta } as never, text });
const csv = (rows: string[], meta: Partial<DocumentMeta> = {}) => doc("csv", rows.join("\n"), meta);

/** A workbook's stored text: each sheet a name and its rows, the first row its header. Line 1 is the first sheet's heading. */
const book = (sheets: Array<[string, string[][]]>, meta: Partial<DocumentMeta> = {}) => doc("xlsx", sheets.flatMap(([name, rows], index) => [
  `## Sheet ${index + 1}: ${name}`,
  `Columns: | ${rows[0]!.map((_, column) => String.fromCharCode(65 + column)).join(" | ")} |`,
  ...rows.map((cells, row) => `Row ${row + 1}: | ${cells.join(" | ")} |`),
  "",
]).join("\n"), meta);

function sums(result: Awaited<ReturnType<typeof aggregateTable>>, column: string, metric: string): Record<string, unknown> {
  return Object.fromEntries(result.groups.map((group) => [group.key[column], group.values[metric]]));
}

async function fields(source: SearchableDocument, request: AggregateRequest, dateOrder?: "day-first" | "month-first") {
  const result = await aggregateTable(source, request, undefined, dateOrder ? { dateOrder } : {});
  return { result, ...datesResultFields(result.dates) } as { result: typeof result; date_order?: Record<string, Record<string, unknown>>; date_note?: string };
}

const BY_ORDERED: AggregateRequest = { groupBy: ["Ordered:month"], metrics: ["sum:Amount"], orderBy: "key" };
const count = (text: string | undefined, part: string) => (text ?? "").split(part).length - 1;

describe("decision 53: a column whose own cells tie borrows like a column with no proof", () => {
  // Ordered: 1 cell only day/month (line 2), 1 only month/day (line 3), 1 ambiguous (line 4). Shipped: day/month only.
  const OWN_TIE = ["Ordered,Shipped,Amount", "25/03/2026,25/03/2026,1", "03/26/2026,26/04/2026,2", "03/04/2026,27/05/2026,4"];

  it("borrows the order of the table's other date column, keeping tie and the counts", async () => {
    const { result, date_order, date_note } = await fields(csv(OWN_TIE), BY_ORDERED, "month-first");
    // 03/04/2026 read day/month is 3 April; month/day would put every row in March.
    expect(sums(result, "Ordered:month", "sum:Amount")).toEqual({ "2026-03": 3, "2026-04": 4 });
    expect(date_order?.Ordered).toEqual({
      order: "conflict", ambiguous_read_as: "day-first", basis: "table", proof_cells: 2, ambiguous_cells: 1,
      day_first: { cells: 1, lines: [2] }, month_first: { cells: 1, lines: [3] }, assumed: false, tie: true,
      borrowed_from: [{ column: "Shipped", other_order_cells: 0 }],
    });
    expect(date_note).toBe('Column "Ordered" has as many cells that fit only day/month as only month/day (1 each), so the 1 that fit both were read day/month, as the other date columns of this table prove; say so in your answer if it depends on them.');
  });

  it("names a lender with odd cells in the same one sentence", async () => {
    const rows = [...OWN_TIE, "05/05/2026,03/28/2026,8"];
    const { date_order, date_note } = await fields(csv(rows), BY_ORDERED, "month-first");
    expect(date_order?.Ordered).toMatchObject({ basis: "table", tie: true, borrowed_from: [{ column: "Shipped", other_order_cells: 1, lines: [5] }] });
    expect(date_note).toBe('Column "Ordered" has as many cells that fit only day/month as only month/day (1 each), so the 1 that fit both were read day/month, as column "Shipped" of this table proves (though 1 of its cells fits only month/day, line 5); say so in your answer if it depends on them.');
  });

  it("falls through to the file when the table lends nothing", async () => {
    const source = book([
      ["Orders", [["Ordered", "Amount"], ["25/03/2026", "1"], ["03/26/2026", "2"], ["03/04/2026", "4"]]],
      ["Payments", [["Paid"], ["25/03/2026"]]],
    ]);
    const { result, date_order, date_note } = await fields(source, { table: 1, ...BY_ORDERED }, "month-first");
    expect(sums(result, "Ordered:month", "sum:Amount")).toEqual({ "2026-03": 3, "2026-04": 4 });
    expect(date_order?.Ordered).toMatchObject({ order: "conflict", ambiguous_read_as: "day-first", basis: "file", assumed: false, tie: true, borrowed_from: [{ table: 2, column: 1, other_order_cells: 0 }] });
    expect(date_note).toContain("so the 1 that fit both were read day/month, as the other dates of this file prove;");
  });

  it("keeps the default, with tie, when the other columns decide opposite orders", async () => {
    const rows = ["Ordered,Paid,Shipped,Amount", "25/03/2026,25/03/2026,03/25/2026,1", "03/26/2026,26/04/2026,04/26/2026,2", "03/04/2026,27/05/2026,05/27/2026,4"];
    const { date_order, date_note } = await fields(csv(rows), BY_ORDERED, "month-first");
    expect(date_order?.Ordered).toMatchObject({ order: "conflict", ambiguous_read_as: "month-first", basis: "fallback", assumed: true, tie: true, borrow_conflict: { from: "table", day_first_cells: 3, month_first_cells: 3 } });
    expect(date_note).toContain("were read month/day, the default, as the other date columns of this table prove both orders;");
  });

  it("keeps the default when nothing else shows an order (unchanged)", async () => {
    const TIE = ["date,amount", "25/03/2026,1", "03/26/2026,2", "04/05/2026,3"];
    const { date_order, date_note } = await fields(csv(TIE), { groupBy: ["date:month"], metrics: ["sum:amount"], orderBy: "key" }, "month-first");
    expect(date_order?.date).toMatchObject({ order: "conflict", ambiguous_read_as: "month-first", basis: "fallback", assumed: true, tie: true });
    expect(date_note).toBe('Column "date" has as many cells that fit only day/month as only month/day (1 each), so the 1 that fit both were read month/day, the default; say so in your answer if it depends on them.');
  });

  it("an order given still overrides a tie", async () => {
    const { date_order } = await fields(csv(OWN_TIE), { ...BY_ORDERED, dateOrder: "month-first" });
    expect(date_order?.Ordered).toMatchObject({ order: "month-first", basis: "argument" });
    expect(date_order?.Ordered).not.toHaveProperty("tie");
    expect(date_order?.Ordered).not.toHaveProperty("borrowed_from");
  });
});

describe("decision 54: the default's sentence when only tied columns exist", () => {
  it("a workbook whose other columns all tie: says they show both orders equally, then the default", async () => {
    const source = book([
      ["Orders", [["Ordered", "Shipped", "Amount"], ["03/04/2026", "25/03/2026", "1"], ["04/05/2026", "03/26/2026", "2"]]],
      ["Payments", [["Paid"], ["03/25/2026"], ["25/03/2026"]]],
    ]);
    const { date_order, date_note } = await fields(source, { table: 1, ...BY_ORDERED });
    expect(date_order?.Ordered).toEqual({ order: "day-first", ambiguous_read_as: "day-first", basis: "fallback", proof_cells: 0, ambiguous_cells: 2, assumed: true });
    expect(date_note).toBe('The other dates of this table and file show both orders equally, so the dates of "Ordered" were read day/month, the default; if the file uses month/day dates, these dates are wrong: say so in your answer.');
  });

  it("a tied column of a CSV is enough", async () => {
    const TIE = ["Ordered,Shipped,Amount", "03/04/2026,25/03/2026,1", "04/05/2026,03/26/2026,2"];
    const { date_note } = await fields(csv(TIE), BY_ORDERED, "month-first");
    expect(date_note).toBe('The other dates of this table and file show both orders equally, so the dates of "Ordered" were read month/day, the default; if the file uses day/month dates, these dates are wrong: say so in your answer.');
  });

  it("the custom date formats split evenly count too", async () => {
    const { date_note } = await fields(csv(["date,amount", "03/04/2026,1"], { dateFormats: { dayFirst: 1, monthFirst: 1 } }), { metrics: ["min:date"] });
    expect(date_note).toContain("The other dates of this table and file show both orders equally");
  });

  it("the old sentence stays when nothing shows any order", async () => {
    const { date_note } = await fields(csv(["Ordered,Shipped,Amount", "03/04/2026,2026-03-25,1"]), BY_ORDERED);
    expect(date_note).toBe('No date of "Ordered" or of this file shows whether it is day/month or month/day, so its dates were read day/month, the default; if the file uses month/day dates, these dates are wrong: say so in your answer.');
  });
});

describe("the dates2 recheck wording minors", () => {
  it("'lines', not 'first lines', when every odd line of the lenders is listed", async () => {
    // P, Q and R have month/day typos on lines 8 and 9, T on line 8: 7 odd cells on 2 lines.
    const rows = ["Ordered,P,Q,R,T,Amount"];
    for (let i = 0; i < 6; i++) rows.push(`0${i + 1}/0${i + 2}/2026,${20 + i}/03/2026,${20 + i}/04/2026,${20 + i}/05/2026,${20 + i}/06/2026,${i}`);
    rows.push("01/02/2026,03/28/2026,04/28/2026,05/28/2026,06/28/2026,9");
    rows.push("01/02/2026,03/29/2026,04/29/2026,05/29/2026,26/06/2026,9");
    const { date_order, date_note } = await fields(csv(rows), BY_ORDERED, "month-first");
    expect(date_order?.Ordered).toMatchObject({ lenders_not_listed: 1 });
    expect(date_note).toContain("but 6 of their cells fit only month/day (lines 8 and 9)");
    expect(date_note).not.toContain("first lines");
  });

  it("'first lines' when the odd lines of several lenders are more than are listed", async () => {
    const rows = ["Ordered,P,Q,Amount", "01/02/2026,20/03/2026,20/04/2026,1", "01/02/2026,21/03/2026,21/04/2026,1", "01/02/2026,22/03/2026,22/04/2026,1",
      "01/02/2026,03/28/2026,23/04/2026,1", "01/02/2026,03/29/2026,24/04/2026,1", "01/02/2026,24/03/2026,04/28/2026,1", "01/02/2026,25/03/2026,04/29/2026,1"];
    const { date_note } = await fields(csv(rows), BY_ORDERED, "month-first");
    expect(date_note).toContain("but 4 of their cells fit only month/day (first lines 5, 6 and 7)");
  });

  it("one sentence when a lender has odd cells and the file disagrees", async () => {
    // Sheet 1: heading 1, Columns 2, header 3, rows 4-6; Shipped's typo is on line 6.
    const source = book([
      ["Orders", [["Ordered", "Shipped", "Amount"], ["03/04/2026", "25/03/2026", "1"], ["04/05/2026", "26/03/2026", "2"], ["05/06/2026", "03/27/2026", "4"]]],
      ["Payments", [["Paid"], ["03/25/2026"]]],
    ]);
    const { date_order, date_note } = await fields(source, { table: 1, ...BY_ORDERED });
    expect(date_order?.Ordered).toMatchObject({ basis: "table", file_disagrees: { order: "month-first", tables: [2] }, borrowed_from: [{ column: "Shipped", other_order_cells: 1, lines: [6] }] });
    expect(date_note).toBe('Column "Ordered" was read day/month, as column "Shipped" of this table proves (though 1 of its cells fits only month/day, line 6), but most dates of sheet 2 of this file that show the order are month/day; if the answer depends on these dates, say so.');
    expect(count(date_note, 'Column "Ordered" was read')).toBe(1);
  });

  it("a custom-formats lender with formats of the other order is listed before clean lenders", async () => {
    const source = book([
      ["Orders", [["Ordered", "Amount"], ["03/04/2026", "1"]]],
      ["P", [["A"], ["25/03/2026"]]], ["Q", [["B"], ["25/03/2026"]]], ["R", [["C"], ["25/03/2026"]]],
    ], { dateFormats: { dayFirst: 3, monthFirst: 1 } });
    const { date_order } = await fields(source, { table: 1, ...BY_ORDERED });
    expect(date_order?.Ordered?.borrowed_from).toEqual([{ date_formats: true, other_order_formats: 1 }, { table: 2, column: 1, other_order_cells: 0 }, { table: 3, column: 1, other_order_cells: 0 }]);
    expect(date_order?.Ordered?.lenders_not_listed).toBe(1);
  });
});
