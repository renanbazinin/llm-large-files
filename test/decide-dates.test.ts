// Decisions 40 and 41 (Nov 28, after the 0.99.15 build's second review), refining decision 34:
// - 41: each date column of a table lends the order it decided by majority (a tie decides none,
//   and, since decision 48, lends nothing and blocks nothing), so one typo cell no longer blocks
//   lending; a conflict is when different columns decide opposite orders. The same holds for the
//   columns of the file's other tables. Since decision 47 the borrowing column names its lenders
//   (`borrowed_from`, test/round3-dates2.test.ts).
// - 40: the table wins over the file. A table's own proof still lends to its ambiguous columns,
//   plus a flag (`file_disagrees` and a sentence) naming the other tables of the file that decide
//   the opposite order, by number only.
// Also the singular year-first sentence ("proves no order").
import { describe, expect, it } from "vitest";
import type { DocumentMeta } from "../src/index.js";
import { aggregateTable, type AggregateRequest } from "../src/aggregate.js";
import { SearchableDocument } from "../src/search.js";
import { datesResultFields } from "../src/table-dates.js";
import type { DocumentFormat } from "../src/types.js";

const doc = (format: DocumentFormat, text: string, meta: Partial<DocumentMeta> = {}) => new SearchableDocument({ meta: { id: "doc_a", name: `t.${format}`, format, ...meta } as never, text });
const csv = (rows: string[], meta: Partial<DocumentMeta> = {}) => doc("csv", rows.join("\n"), meta);

/** A workbook's stored text: each sheet a name and its rows, the first row its header. */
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

describe("decision 41: a column lends the order it decided by majority", () => {
  // Shipped: 3 cells only day/month, 1 typo only month/day (line 5); Ordered: ambiguous only.
  const TYPO = ["Ordered,Shipped,Amount", "03/04/2026,25/03/2026,1", "04/05/2026,26/04/2026,2", "05/06/2026,27/05/2026,4", "06/07/2026,03/28/2026,8"];

  it("borrows the majority of a lending column with one typo cell, over the configured default", async () => {
    const { result, date_order, date_note } = await fields(csv(TYPO), BY_ORDERED, "month-first");
    expect(sums(result, "Ordered:month", "sum:Amount")).toEqual({ "2026-04": 1, "2026-05": 2, "2026-06": 4, "2026-07": 8 });
    expect(date_order?.Ordered).toEqual({ order: "day-first", ambiguous_read_as: "day-first", basis: "table", proof_cells: 0, ambiguous_cells: 4, assumed: false, borrowed_from: [{ column: "Shipped", other_order_cells: 1, lines: [5] }] });
    // Decision 47: the lender's odd cell is named on the borrowing column, with its line.
    expect(date_note).toContain('borrowed from column "Shipped" of this table, whose dates are mostly day/month, but 1 of its cells fits only month/day (line 5)');
  });

  it("still reports the odd cell of the lending column, with its line, when the request uses that column", async () => {
    const { date_order, date_note } = await fields(csv(TYPO), { groupBy: ["Ordered:month"], metrics: ["sum:Amount", "max:Shipped"], orderBy: "key" }, "month-first");
    expect(date_order?.Shipped).toMatchObject({ order: "conflict", ambiguous_read_as: "day-first", basis: "column", day_first: { cells: 3, lines: [2, 3, 4] }, month_first: { cells: 1, lines: [5] } });
    expect(date_order?.Ordered).toMatchObject({ order: "day-first", basis: "table" });
    expect(date_note).toContain('Column "Shipped" mixes date orders');
  });

  it("two columns of one table that decide opposite orders lend nothing: the default, flagged", async () => {
    // Paid decides day/month (2 to 1), Shipped month/day (2 to 1).
    const OPPOSITE = ["Ordered,Paid,Shipped,Amount", "03/04/2026,25/03/2026,03/25/2026,1", "04/05/2026,26/04/2026,04/26/2026,2", "05/06/2026,05/27/2026,27/05/2026,4"];
    for (const fallback of ["day-first", "month-first"] as const) {
      const { date_order, date_note } = await fields(csv(OPPOSITE), BY_ORDERED, fallback);
      expect(date_order?.Ordered).toEqual({ order: fallback, ambiguous_read_as: fallback, basis: "fallback", proof_cells: 0, ambiguous_cells: 3, assumed: true, borrow_conflict: { from: "table", day_first_cells: 3, month_first_cells: 3 } });
      expect(date_note).toContain("the other date columns of this table prove both orders");
    }
  });

  it("a lending column with as many proofs of each order (a tie) decides no order (decision 48): the default, not flagged", async () => {
    const TIE = ["Ordered,Shipped,Amount", "03/04/2026,25/03/2026,1", "04/05/2026,03/26/2026,2"];
    const { date_order } = await fields(csv(TIE), BY_ORDERED, "month-first");
    expect(date_order?.Ordered).toMatchObject({ order: "month-first", basis: "fallback", assumed: true });
    expect(date_order?.Ordered).not.toHaveProperty("borrow_conflict");
  });

  it("the columns of the file's other tables lend by majority too: a typo cell there no longer blocks lending", async () => {
    const source = book([
      ["Orders", [["Ordered", "Amount"], ["03/04/2026", "1"], ["04/05/2026", "2"]]],
      ["Payments", [["Paid"], ["25/03/2026"], ["26/03/2026"], ["27/03/2026"], ["03/28/2026"]]],
      ["Notes", [["Note"], ["none"]]],
    ]);
    const { result, date_order, date_note } = await fields(source, { table: 1, ...BY_ORDERED }, "month-first");
    expect(sums(result, "Ordered:month", "sum:Amount")).toEqual({ "2026-04": 1, "2026-05": 2 });
    expect(date_order?.Ordered).toEqual({ order: "day-first", ambiguous_read_as: "day-first", basis: "file", proof_cells: 0, ambiguous_cells: 2, assumed: false, borrowed_from: [{ table: 2, column: 1, other_order_cells: 1, lines: [13] }] });
    expect(date_note).toContain("borrowed from column 1 of sheet 2 of this file, whose dates are mostly day/month, but 1 of its cells fits only month/day (line 13)");
  });
});

describe("decision 40: the table's order wins over the file's, flagged", () => {
  it("borrows the table's day/month when another sheet proves month/day, and names that sheet", async () => {
    const source = book([
      ["Orders", [["Ordered", "Shipped", "Amount"], ["03/04/2026", "25/03/2026", "1"], ["04/05/2026", "26/04/2026", "2"]]],
      ["Payments", [["Paid"], ["03/25/2026"]]],
    ]);
    const { result, date_order, date_note } = await fields(source, { table: 1, ...BY_ORDERED });
    expect(sums(result, "Ordered:month", "sum:Amount")).toEqual({ "2026-04": 1, "2026-05": 2 });
    expect(date_order?.Ordered).toEqual({ order: "day-first", ambiguous_read_as: "day-first", basis: "table", proof_cells: 0, ambiguous_cells: 2, assumed: false, borrowed_from: [{ column: "Shipped", other_order_cells: 0 }], file_disagrees: { order: "month-first", tables: [2] } });
    expect(date_note).toBe('Column "Ordered" was read day/month, as the other date columns of this table prove, but most dates of sheet 2 of this file that show the order are month/day; if the answer depends on these dates, say so.');
    // No cell text: only the sheet's number.
    expect(date_note).not.toContain("03/25/2026");
    expect(date_note).not.toContain("Payments");
  });

  it("names every table that decides the opposite order, in a PDF too, and not one whose majority agrees", async () => {
    const pipes = doc("pdf", [
      "| Ordered | Shipped | Amount |", "| 03/04/2026 | 25/03/2026 | 1 |", "| 04/05/2026 | 26/04/2026 | 2 |", "",
      "x", "", "| Paid |", "| 03/25/2026 |", "",
      "y", "", "| Due |", "| 25/03/2026 |", "| 26/03/2026 |", "| 03/27/2026 |", "",
      "z", "", "| Billed |", "| 04/30/2026 |",
    ].join("\n"));
    const { date_order, date_note } = await fields(pipes, { table: 1, ...BY_ORDERED });
    expect(date_order?.Ordered).toMatchObject({ order: "day-first", basis: "table", file_disagrees: { order: "month-first", tables: [2, 4] } });
    expect(date_note).toContain("but most dates of tables 2 and 4 of this file that show the order are month/day");
  });

  it("no flag when the file's other tables agree with the table, or prove nothing", async () => {
    const agree = book([
      ["Orders", [["Ordered", "Shipped", "Amount"], ["03/04/2026", "25/03/2026", "1"]]],
      ["Payments", [["Paid"], ["25/03/2026"], ["26/03/2026"], ["03/27/2026"]]],
    ]);
    const { date_order, date_note } = await fields(agree, { table: 1, ...BY_ORDERED });
    expect(date_order?.Ordered).toEqual({ order: "day-first", ambiguous_read_as: "day-first", basis: "table", proof_cells: 0, ambiguous_cells: 1, assumed: false, borrowed_from: [{ column: "Shipped", other_order_cells: 0 }] });
    expect(date_note).toBeUndefined();
  });

  it("a table that lends nothing, in a file whose other sheets decide opposite orders: the default, flagged", async () => {
    const source = book([
      ["Orders", [["Ordered", "Amount"], ["03/04/2026", "1"], ["04/05/2026", "2"]]],
      ["Payments", [["Paid"], ["25/03/2026"]]],
      ["Refunds", [["Refunded"], ["03/25/2026"]]],
    ]);
    for (const fallback of ["day-first", "month-first"] as const) {
      const { date_order, date_note } = await fields(source, { table: 1, ...BY_ORDERED }, fallback);
      expect(date_order?.Ordered).toEqual({ order: fallback, ambiguous_read_as: fallback, basis: "fallback", proof_cells: 0, ambiguous_cells: 2, assumed: true, borrow_conflict: { from: "file", day_first_cells: 1, month_first_cells: 1 } });
      expect(date_note).toContain("the other dates of this file prove both orders");
    }
  });

  it("an order given (the date_order argument, or the order given at ingest) overrides what the table and the file lend", async () => {
    const sheets: Array<[string, string[][]]> = [
      ["Orders", [["Ordered", "Shipped", "Amount"], ["03/04/2026", "25/03/2026", "1"], ["04/05/2026", "26/04/2026", "2"]]],
      ["Payments", [["Paid"], ["03/25/2026"]]],
    ];
    const asked = await fields(book(sheets), { table: 1, ...BY_ORDERED, dateOrder: "month-first" });
    expect(sums(asked.result, "Ordered:month", "sum:Amount")).toEqual({ "2026-03": 1, "2026-04": 2 });
    expect(asked.date_order?.Ordered).toEqual({ order: "month-first", ambiguous_read_as: "month-first", basis: "argument", proof_cells: 0, ambiguous_cells: 2, assumed: false });
    const forced = await fields(book(sheets, { dateOrder: "month-first" }), { table: 1, ...BY_ORDERED });
    expect(sums(forced.result, "Ordered:month", "sum:Amount")).toEqual({ "2026-03": 1, "2026-04": 2 });
    expect(forced.date_order?.Ordered).toEqual({ order: "month-first", ambiguous_read_as: "month-first", basis: "forced", proof_cells: 0, ambiguous_cells: 2, assumed: false });
    // The argument wins over the order given at ingest.
    const both = await fields(book(sheets, { dateOrder: "month-first" }), { table: 1, ...BY_ORDERED, dateOrder: "day-first" });
    expect(both.date_order?.Ordered).toMatchObject({ order: "day-first", basis: "argument" });
    expect(both.date_note).toBeUndefined();
  });
});

describe("the year-first sentence", () => {
  it("agrees in number: one cell proves no order, cells prove none", async () => {
    const one = await aggregateTable(csv(["D,Amount", "24-12-31,1", "14/03/2026,2"]), { metrics: ["sum:Amount"], groupBy: ["D:month"] });
    expect(one.dates?.note).toContain('1 cell of "D" could also be year-month-day with a year of 2 digits (24-12-31): it was read day, month, year, and proves no order;');
    const two = await aggregateTable(csv(["D,Amount", "24-12-31,1", "25-01-15,2"]), { metrics: ["sum:Amount"], groupBy: ["D:month"] });
    expect(two.dates?.note).toContain("they were read day, month, year, and prove no order;");
  });
});
