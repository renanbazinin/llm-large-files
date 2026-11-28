// Decisions 47 and 48 (Nov 28, after the 0.99.15 build's second review), refining decision 41,
// and the dates recheck minors:
// - 47: a column that borrows its order names the column it borrowed from (`borrowed_from`: the
//   column's name for a column of this table; the table's number and the column's number, from 1,
//   for another table of the file; `date_formats` for a workbook's custom date formats) and how many
//   of that column's cells fit only the other order, with their line numbers (no cell text), plus a
//   sentence in `date_note` when some do.
// - 48: a column whose cells split evenly (a tie) decides no order: it lends nothing and blocks
//   nothing; the next lender (other columns, then the file) decides.
// - The rows of the file's other tables are split into cells as the chosen table's are (an escaped
//   pipe `\|` is no separator), so their column numbers match.
// - `file_disagrees.tables` is left out when only the workbook's date formats disagree.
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
  return { result, ...datesResultFields(result.dates) } as { result: typeof result; date_order?: Record<string, Record<string, unknown>>; date_filters?: Array<Record<string, unknown>>; date_note?: string };
}

const BY_ORDERED: AggregateRequest = { groupBy: ["Ordered:month"], metrics: ["sum:Amount"], orderBy: "key" };

describe("decision 47: the borrowing column names its lender and the lender's odd cells", () => {
  // Shipped: 3 cells only day/month, 1 typo only month/day (line 5); Ordered: ambiguous only.
  const TYPO = ["Ordered,Shipped,Amount", "03/04/2026,25/03/2026,1", "04/05/2026,26/04/2026,2", "05/06/2026,27/05/2026,4", "06/07/2026,03/28/2026,8"];

  it("a column of this table: its name, the count of its cells that fit only the other order, their lines, and a sentence", async () => {
    const { result, date_order, date_note } = await fields(csv(TYPO), BY_ORDERED, "month-first");
    expect(sums(result, "Ordered:month", "sum:Amount")).toEqual({ "2026-04": 1, "2026-05": 2, "2026-06": 4, "2026-07": 8 });
    expect(date_order?.Ordered).toEqual({
      order: "day-first", ambiguous_read_as: "day-first", basis: "table", proof_cells: 0, ambiguous_cells: 4, assumed: false,
      borrowed_from: [{ column: "Shipped", other_order_cells: 1, lines: [5] }],
    });
    expect(date_note).toBe('Column "Ordered" was read day/month, borrowed from column "Shipped" of this table, whose dates are mostly day/month, but 1 of its cells fits only month/day (line 5); if the answer depends on these dates, say so.');
    // No cell text.
    expect(JSON.stringify({ date_order, date_note })).not.toContain("03/28/2026");
  });

  it("a lender with no odd cell is named with 0, and no sentence", async () => {
    const CLEAN = ["Ordered,Shipped,Amount", "03/04/2026,25/03/2026,1", "04/05/2026,26/04/2026,2"];
    const { date_order, date_note } = await fields(csv(CLEAN), BY_ORDERED, "month-first");
    expect(date_order?.Ordered).toMatchObject({ basis: "table", borrowed_from: [{ column: "Shipped", other_order_cells: 0 }] });
    expect((date_order?.Ordered?.borrowed_from as Array<Record<string, unknown>>)[0]).not.toHaveProperty("lines");
    expect(date_note).toBeUndefined();
  });

  it("several lenders that agree: each named, the odd ones first, and one sentence for their odd cells", async () => {
    const TWO = ["Ordered,Paid,Shipped,Amount", "03/04/2026,25/03/2026,25/03/2026,1", "04/05/2026,26/04/2026,04/26/2026,2", "05/06/2026,27/05/2026,27/05/2026,4", "06/07/2026,28/06/2026,28/06/2026,8"];
    const { date_order, date_note } = await fields(csv(TWO), BY_ORDERED, "month-first");
    expect(date_order?.Ordered).toMatchObject({ order: "day-first", basis: "table" });
    expect(date_order?.Ordered?.borrowed_from).toEqual([{ column: "Shipped", other_order_cells: 1, lines: [3] }, { column: "Paid", other_order_cells: 0 }]);
    expect(date_note).toContain('borrowed from column "Shipped" of this table, whose dates are mostly day/month, but 1 of its cells fits only month/day (line 3)');
  });

  it("a column of another table: the table's number and the column's number, and the line of the odd cell", async () => {
    // Line 14 is the typo row of sheet 2 (sheet 1: lines 1-7; sheet 2: heading 8, Columns 9, rows 10-14).
    const source = book([
      ["Orders", [["Ordered", "Amount"], ["03/04/2026", "1"], ["04/05/2026", "2"], ["05/06/2026", "4"]]],
      ["Payments", [["Note", "Paid"], ["x", "25/03/2026"], ["y", "26/03/2026"], ["z", "27/03/2026"], ["w", "03/28/2026"]]],
    ]);
    const { result, date_order, date_note } = await fields(source, { table: 1, ...BY_ORDERED }, "month-first");
    expect(sums(result, "Ordered:month", "sum:Amount")).toEqual({ "2026-04": 1, "2026-05": 2, "2026-06": 4 });
    expect(date_order?.Ordered).toEqual({
      order: "day-first", ambiguous_read_as: "day-first", basis: "file", proof_cells: 0, ambiguous_cells: 3, assumed: false,
      borrowed_from: [{ table: 2, column: 2, other_order_cells: 1, lines: [14] }],
    });
    expect(date_note).toBe('Column "Ordered" was read day/month, borrowed from column 2 of sheet 2 of this file, whose dates are mostly day/month, but 1 of its cells fits only month/day (line 14); if the answer depends on these dates, say so.');
    expect(date_note).not.toContain("Payments");
    expect(date_note).not.toContain("Paid");
  });

  it("the lines are capped like other line lists, and the sentence says they are the first", async () => {
    const rows = ["Ordered,Shipped,Amount"];
    for (let day = 13; day <= 28; day++) rows.push(`03/04/2026,${day}/03/2026,1`);
    for (let day = 13; day <= 17; day++) rows.push(`04/05/2026,03/${day}/2026,1`);
    const { date_order, date_note } = await fields(csv(rows), BY_ORDERED, "month-first");
    expect(date_order?.Ordered?.borrowed_from).toEqual([{ column: "Shipped", other_order_cells: 5, lines: [18, 19, 20] }]);
    expect(date_note).toContain("but 5 of its cells fit only month/day (first lines 18, 19 and 20)");
  });

  it("a workbook's custom date formats: named as date_formats, with the formats of the other order", async () => {
    const rows = ["date,amount", "03/04/2026,1", "04/05/2026,2"];
    const { date_order, date_note } = await fields(csv(rows, { dateFormats: { dayFirst: 1, monthFirst: 3 } }), { metrics: ["min:date"] });
    expect(date_order?.date).toMatchObject({ order: "month-first", basis: "file", borrowed_from: [{ date_formats: true, other_order_formats: 1 }] });
    expect(date_note).toBeUndefined();
  });
});

describe("decision 48: a tied column decides no order, lends nothing and blocks nothing", () => {
  it("a tied column of the table: the file decides", async () => {
    const source = book([
      ["Orders", [["Ordered", "Shipped", "Amount"], ["03/04/2026", "25/03/2026", "1"], ["04/05/2026", "03/26/2026", "2"]]],
      ["Payments", [["Paid"], ["25/03/2026"]]],
    ]);
    const { result, date_order } = await fields(source, { table: 1, ...BY_ORDERED }, "month-first");
    expect(sums(result, "Ordered:month", "sum:Amount")).toEqual({ "2026-04": 1, "2026-05": 2 });
    expect(date_order?.Ordered).toEqual({
      order: "day-first", ambiguous_read_as: "day-first", basis: "file", proof_cells: 0, ambiguous_cells: 2, assumed: false,
      borrowed_from: [{ table: 2, column: 1, other_order_cells: 0 }],
    });
  });

  it("a tied column of the table next to one that decides: the one that decides lends", async () => {
    const CSV = ["Ordered,Shipped,Paid,Amount", "03/04/2026,25/03/2026,03/25/2026,1", "04/05/2026,03/26/2026,04/26/2026,2"];
    const { date_order } = await fields(csv(CSV), BY_ORDERED, "day-first");
    expect(date_order?.Ordered).toMatchObject({ order: "month-first", basis: "table", assumed: false, borrowed_from: [{ column: "Paid", other_order_cells: 0 }] });
    expect(date_order?.Ordered).not.toHaveProperty("borrow_conflict");
  });

  it("a tied column of another sheet does not block the sheet that decides", async () => {
    const source = book([
      ["Orders", [["Ordered", "Amount"], ["03/04/2026", "1"], ["04/05/2026", "2"]]],
      ["Payments", [["Paid"], ["25/03/2026"], ["03/26/2026"]]],
      ["Refunds", [["Refunded"], ["27/03/2026"]]],
    ]);
    const { date_order } = await fields(source, { table: 1, ...BY_ORDERED }, "month-first");
    expect(date_order?.Ordered).toMatchObject({ order: "day-first", basis: "file", assumed: false, borrowed_from: [{ table: 3, column: 1, other_order_cells: 0 }] });
    expect(date_order?.Ordered).not.toHaveProperty("borrow_conflict");
  });

  it("only tied lenders: the default, assumed, with no borrow_conflict", async () => {
    const TIE = ["Ordered,Shipped,Amount", "03/04/2026,25/03/2026,1", "04/05/2026,03/26/2026,2"];
    const { date_order } = await fields(csv(TIE), BY_ORDERED, "month-first");
    expect(date_order?.Ordered).toEqual({ order: "month-first", ambiguous_read_as: "month-first", basis: "fallback", proof_cells: 0, ambiguous_cells: 2, assumed: true });
  });
});

describe("the dates recheck minors", () => {
  it("an escaped pipe in another sheet's row does not shift its columns: a typo there no longer blocks lending", async () => {
    const source = book([
      ["Orders", [["Ordered", "Amount"], ["03/04/2026", "1"]]],
      ["Payments", [["Note", "Paid"], ["x", "25/03/2026"], ["y", "26/03/2026"], ["z", "27/03/2026"], ["a \\| b", "03/28/2026"]]],
    ]);
    const { date_order } = await fields(source, { table: 1, ...BY_ORDERED }, "month-first");
    expect(date_order?.Ordered).toMatchObject({ order: "day-first", basis: "file", borrowed_from: [{ table: 2, column: 2, other_order_cells: 1, lines: [12] }] });
    expect(date_order?.Ordered).not.toHaveProperty("borrow_conflict");
  });

  it("file_disagrees has no tables when only the workbook's date formats disagree", async () => {
    const source = book([["Orders", [["Ordered", "Shipped", "Amount"], ["03/04/2026", "25/03/2026", "1"]]]], { dateFormats: { dayFirst: 0, monthFirst: 2 } });
    const { date_order, date_note } = await fields(source, { table: 1, ...BY_ORDERED });
    expect(date_order?.Ordered?.file_disagrees).toEqual({ order: "month-first", date_formats: true });
    expect(date_note).toContain("but the workbook's date formats are month/day");
  });
});
