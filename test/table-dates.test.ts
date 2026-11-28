// TOOLS-2 (0.99.15): one reader of dates for aggregate_table. The order of day and month per column
// from what the whole column proves, borrowed from the table or the file when the column proves
// nothing (and not when they prove both orders: decision 38's guardrail 2), forced by ingest or by
// the date_order argument, the report (R2 + R4), end-of-day semantics, ISO keys, and Excel's own
// dates: the 1900 leap-year serial 60, the 1904 system and custom date formats.
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type DocumentMeta } from "../src/index.js";
import { aggregateTable, type AggregateRequest } from "../src/aggregate.js";
import { evidenceOf, stubResult } from "../src/evidence.js";
import { extractText } from "../src/extract.js";
import { extractedMetaFields, storedMetaFields } from "../src/meta-fields.js";
import { SearchableDocument } from "../src/search.js";
import { dateSettingsOf, fullYear, isoText, readDate, TableDates } from "../src/table-dates.js";
import type { DocumentFormat } from "../src/types.js";
import { dateFormatOrder, excelDate } from "../src/xlsx.js";

const doc = (format: DocumentFormat, text: string, meta: Partial<DocumentMeta> = {}) => new SearchableDocument({ meta: { id: "doc_a", name: `t.${format}`, format, ...meta } as never, text });
const csv = (rows: string[], meta: Partial<DocumentMeta> = {}) => doc("csv", rows.join("\n"), meta);
const LRM = String.fromCharCode(0x200e);
const RLM = String.fromCharCode(0x200f);

/** The sums of a metric by the key of a grouped column. */
function sums(result: Awaited<ReturnType<typeof aggregateTable>>, column: string, metric: string): Record<string, unknown> {
  return Object.fromEntries(result.groups.map((group) => [group.key[column], group.values[metric]]));
}

/** The result's fields from the dates area, as the model gets them. */
async function fields(source: SearchableDocument, request: AggregateRequest, dateOrder?: "day-first" | "month-first") {
  const { datesResultFields } = await import("../src/table-dates.js");
  const result = await aggregateTable(source, request, undefined, dateOrder ? { dateOrder } : {});
  return { result, ...datesResultFields(result.dates) } as { result: typeof result; date_order?: Record<string, Record<string, unknown>>; date_filters?: Array<Record<string, unknown>>; date_note?: string };
}

describe("readDate", () => {
  const seconds = (y: number, m: number, d: number, s = 0) => Date.UTC(y, m - 1, d) / 1000 + s;

  it("reads ISO, day-first and month-first dates, with the same separator twice", () => {
    expect(readDate("2026-03-14")).toEqual({ kind: "iso", dayFirst: seconds(2026, 3, 14), monthFirst: seconds(2026, 3, 14), timed: false, twoDigitYear: false });
    expect(readDate("2026/3/4")?.kind).toBe("iso");
    expect(readDate("2026.03.14")?.kind).toBe("iso");
    expect(readDate("2026-03-14T09:30:15.250Z")).toMatchObject({ kind: "iso", dayFirst: seconds(2026, 3, 14, 9 * 3600 + 30 * 60 + 15), timed: true });
    expect(readDate("2026-03-14 23:59+02:00")).toMatchObject({ dayFirst: seconds(2026, 3, 14, 86_340), timed: true });
    expect(readDate("14/03/2026")).toEqual({ kind: "day", dayFirst: seconds(2026, 3, 14), timed: false, twoDigitYear: false });
    expect(readDate("03/14/2026")).toEqual({ kind: "month", monthFirst: seconds(2026, 3, 14), timed: false, twoDigitYear: false });
    expect(readDate("05/03/2026")).toEqual({ kind: "both", dayFirst: seconds(2026, 3, 5), monthFirst: seconds(2026, 5, 3), timed: false, twoDigitYear: false });
    expect(readDate("05/05/2026")?.kind).toBe("same");
    for (const text of ["14.03.2026", "14-03-2026", "2.4.2026", "1.2.26"]) expect(readDate(text), text).toBeDefined();
    expect(readDate("2.4.2026")?.kind).toBe("both");
  });

  it("checks the calendar: 31/04, 29/02/2025 and 1900-02-29 are no dates; 29/02/2024 is", () => {
    expect(readDate("31/04/2026")).toBeUndefined();
    expect(readDate("29/02/2025")).toBeUndefined();
    expect(readDate("02/29/2025")).toBeUndefined();
    expect(readDate("29/02/2024")?.kind).toBe("day");
    expect(readDate("02/29/2024")?.kind).toBe("month");
    expect(readDate("29/02/2000")?.kind).toBe("day");
    expect(readDate("29/02/1900")).toBeUndefined();
    // Excel's fictitious day (serial 60) is no date.
    expect(readDate("1900-02-29")).toBeUndefined();
    expect(readDate("2026-13-01")).toBeUndefined();
    expect(readDate("32/01/2026")).toBeUndefined();
  });

  it("refuses two parts, one-digit and three-digit years, mixed separators, month names and words", () => {
    for (const text of ["14.03", "12/03", "1.2.3", "14/03/202", "14/03/6", "14/03-2026", "14.03/2026", "14 Mar 2026", "March 14, 2026", "n/a", "", "1234.56", "12,500", "2026", "INV-14/03/2026"]) {
      expect(readDate(text), text).toBeUndefined();
    }
  });

  it("reads two-digit years by Excel's 2029 rule, and never a year of two digits first", () => {
    expect(fullYear("00")).toBe(2000);
    expect(fullYear("29")).toBe(2029);
    expect(fullYear("30")).toBe(1930);
    expect(fullYear("99")).toBe(1999);
    expect(readDate("01.03.29")).toMatchObject({ dayFirst: seconds(2029, 3, 1), twoDigitYear: true });
    expect(readDate("01.03.30")).toMatchObject({ dayFirst: seconds(1930, 3, 1), twoDigitYear: true });
    // 99-03-01 fits no day and month first, and is not read year first.
    expect(readDate("99-03-01")).toBeUndefined();
    // 26-03-01 is day, month, year: 26 March 2001.
    expect(readDate("26-03-01")).toMatchObject({ kind: "day", dayFirst: seconds(2001, 3, 26) });
  });

  it("reads times, AM and PM, and ignores direction marks", () => {
    expect(readDate("31/03/2026 23:59")).toMatchObject({ kind: "day", dayFirst: seconds(2026, 3, 31, 86_340), timed: true });
    expect(readDate("03/31/2026 11:59 PM")).toMatchObject({ kind: "month", monthFirst: seconds(2026, 3, 31, 86_340), timed: true });
    expect(readDate("03/31/2026 12:00 am")).toMatchObject({ monthFirst: seconds(2026, 3, 31), timed: true });
    expect(readDate("31/03/2026, 08:05:09")).toMatchObject({ dayFirst: seconds(2026, 3, 31, 8 * 3600 + 5 * 60 + 9) });
    expect(readDate("31/03/2026 25:00")).toBeUndefined();
    expect(readDate("31/03/2026 13:00 PM")).toBeUndefined();
    expect(readDate(`${LRM}14/03/2026`)?.kind).toBe("day");
    expect(readDate(`${RLM}14/03/2026${RLM}`)?.kind).toBe("day");
    expect(readDate(` ${String.fromCharCode(0x2067)}2026-03-14${String.fromCharCode(0x2069)} `)?.kind).toBe("iso");
  });

  it("writes ISO text", () => {
    expect(isoText(seconds(2026, 3, 14), false)).toBe("2026-03-14");
    expect(isoText(seconds(2026, 3, 14, 9 * 3600 + 5 * 60), true)).toBe("2026-03-14 09:05");
    expect(isoText(seconds(2026, 3, 14, 9 * 3600 + 5 * 60 + 7), true)).toBe("2026-03-14 09:05:07");
    expect(isoText(seconds(1900, 1, 1), false)).toBe("1900-01-01");
    expect(isoText(seconds(2000, 2, 29), false)).toBe("2000-02-29");
  });
});

describe("the order of a column (TOOLS-2)", () => {
  const US = ["date,amount", "01/04/2026,10", "02/09/2026,11", "03/02/2026,12", "03/05/2026,5", "12/11/2026,309", "03/25/2026,1000"];

  it("decides month-first from one proof in the last row, over every row before the filters, and reads again once", async () => {
    // A filter on another column hides the proof's row: the proof still counts.
    const { result, date_order, date_note } = await fields(csv(US), { filters: [{ column: "amount", op: "<", value: "100" }], groupBy: ["date:month"], metrics: ["sum:amount"], orderBy: "key" });
    expect(sums(result, "date:month", "sum:amount")).toEqual({ "2026-01": 10, "2026-02": 11, "2026-03": 17 });
    expect(date_order).toEqual({ date: { order: "month-first", ambiguous_read_as: "month-first", basis: "column", proof_cells: 1, ambiguous_cells: 5, month_first: { cells: 1, lines: [7] }, assumed: false } });
    expect(date_note).toBeUndefined();
  });

  it("passes at most twice over the rows", async () => {
    let passes = 0;
    const original = TableDates.prototype.start;
    TableDates.prototype.start = function (this: TableDates, plan) {
      passes++;
      return original.call(this, plan);
    };
    try {
      await aggregateTable(csv(US), { groupBy: ["date:month"] });
      expect(passes).toBe(2);
      passes = 0;
      // Day-first proven, the fallback day-first: one pass.
      await aggregateTable(csv(["date,amount", "14/03/2026,1", "05/03/2026,2"]), { groupBy: ["date:month"] });
      expect(passes).toBe(1);
      passes = 0;
      // No dates used: one pass.
      await aggregateTable(csv(US), { metrics: ["sum:amount"] });
      expect(passes).toBe(1);
    } finally {
      TableDates.prototype.start = original;
    }
  });

  it("reads a filter's value in the column's order, and echoes how it was read (R4)", async () => {
    const { result, date_filters } = await fields(csv(US), { filters: [{ column: "date", op: ">=", value: "03/01/2026" }, { column: "date", op: "<", value: "04/01/2026" }], metrics: ["sum:amount"] });
    expect([result.rowsMatched, result.groups[0]!.values["sum:amount"]]).toEqual([3, 1017]);
    expect(date_filters).toEqual([
      { column: "date", op: ">=", value: "03/01/2026", read_as: "2026-03-01", how: "month-first, as the column's dates prove" },
      { column: "date", op: "<", value: "04/01/2026", read_as: "2026-04-01", how: "month-first, as the column's dates prove" },
    ]);
    const proof = await fields(csv(US), { filters: [{ column: "date", op: "=", value: "14/03/2026" }] });
    expect(proof.date_filters).toEqual([{ column: "date", op: "=", value: "14/03/2026", read_as: "2026-03-14", how: "only day-first fits" }]);
    // An ISO value has one reading, and is not echoed.
    expect((await fields(csv(US), { filters: [{ column: "date", op: ">=", value: "2026-03-01" }] })).date_filters).toBeUndefined();
  });

  it("reads Israeli day-first dates: >= 01/03/2026 is from 1 March, groups and min/max in ISO", async () => {
    const IL = ["תאריך,לקוח,סכום", "05/02/2026,א,100", "14/03/2026,ב,200", "02/04/2026,ג,300", "28/02/2026,ד,50"];
    const from = await fields(csv(IL), { filters: [{ column: "תאריך", op: ">=", value: "01/03/2026" }], metrics: ["sum:סכום"] });
    expect([from.result.rowsMatched, from.result.groups[0]!.values["sum:סכום"]]).toEqual([2, 500]);
    expect(from.date_order?.["תאריך"]).toMatchObject({ order: "day-first", basis: "column", proof_cells: 2, day_first: { cells: 2, lines: [3, 5] }, assumed: false });
    const range = await aggregateTable(csv(IL), { metrics: ["min:תאריך", "max:תאריך"] });
    expect(range.groups[0]!.values).toEqual({ "min:תאריך": "2026-02-05", "max:תאריך": "2026-04-02" });
  });

  it("in a conflict, reads each proof its only way and the ambiguous cells by the majority, with one note (decision 7)", async () => {
    const CONFLICT = ["date,amount", "25/03/2026,1", "14/04/2026,2", "30/04/2026,3", "03/26/2026,4", "04/05/2026,5", "06/07/2026,6"];
    const { result, date_order, date_note } = await fields(csv(CONFLICT), { groupBy: ["date:month"], metrics: ["sum:amount"], orderBy: "key" });
    expect(sums(result, "date:month", "sum:amount")).toEqual({ "2026-03": 5, "2026-04": 5, "2026-05": 5, "2026-07": 6 });
    expect(date_order).toEqual({ date: { order: "conflict", ambiguous_read_as: "day-first", basis: "column", proof_cells: 4, ambiguous_cells: 2, day_first: { cells: 3, lines: [2, 3, 4] }, month_first: { cells: 1, lines: [5] }, assumed: false } });
    expect(date_note).toBe('Column "date" mixes date orders: 3 cells fit only day/month and 1 only month/day, each read the only way it fits, and the 2 that fit both were read day/month, as most proofs show; if the answer depends on them, say so.');
    // No line numbers in the note (they invite line talk): they are in the fields.
    expect(date_note).not.toMatch(/L\d|line/i);
    // A month-first majority with a day-first fallback reads again.
    const MONTHLY = ["date,amount", "03/25/2026,1", "04/14/2026,2", "25/03/2026,3", "04/05/2026,5"];
    const monthly = await fields(csv(MONTHLY), { groupBy: ["date:month"], metrics: ["sum:amount"], orderBy: "key" });
    expect(sums(monthly.result, "date:month", "sum:amount")).toEqual({ "2026-03": 4, "2026-04": 7 });
    expect(monthly.date_order?.date).toMatchObject({ order: "conflict", ambiguous_read_as: "month-first" });
  });

  it("on a tie, reads the ambiguous cells by the fallback, and says so", async () => {
    const TIE = ["date,amount", "25/03/2026,1", "03/26/2026,2", "04/05/2026,3"];
    const { result, date_order, date_note } = await fields(csv(TIE), { groupBy: ["date:month"], metrics: ["sum:amount"], orderBy: "key" }, "month-first");
    expect(sums(result, "date:month", "sum:amount")).toEqual({ "2026-03": 3, "2026-04": 3 });
    expect(date_order?.date).toMatchObject({ order: "conflict", ambiguous_read_as: "month-first", basis: "fallback", assumed: true, tie: true });
    expect(date_note).toContain("as many cells that fit only day/month as only month/day (1 each)");
  });

  it("with no proof anywhere, assumes the fallback (day-first by default, or as configured) and says so", async () => {
    const AMBIGUOUS = ["date,amount", ...Array.from({ length: 12 }, (_, index) => `01/${String(index + 1).padStart(2, "0")}/2026,${(index + 1) * 100}`)];
    const dayFirst = await fields(csv(AMBIGUOUS), { metrics: ["max:date"] });
    expect(dayFirst.result.groups[0]!.values["max:date"]).toBe("2026-12-01");
    expect(dayFirst.date_order?.date).toEqual({ order: "day-first", ambiguous_read_as: "day-first", basis: "fallback", proof_cells: 0, ambiguous_cells: 11, assumed: true });
    expect(dayFirst.date_note).toBe('No date of "date" or of this file shows whether it is day/month or month/day, so its dates were read day/month, the default; if the file uses month/day dates, these dates are wrong: say so in your answer.');
    const monthFirst = await fields(csv(AMBIGUOUS), { metrics: ["max:date"] }, "month-first");
    expect(monthFirst.result.groups[0]!.values["max:date"]).toBe("2026-01-12");
    expect(monthFirst.date_order?.date).toMatchObject({ order: "month-first", basis: "fallback", assumed: true });
  });

  it("borrows the order other date columns of the table prove (basis table), and no note", async () => {
    const TABLE = ["Ordered,Shipped,Amount", "03/04/2026,03/25/2026,1", "04/05/2026,04/06/2026,2"];
    const { result, date_order, date_note } = await fields(csv(TABLE), { groupBy: ["Ordered:month"], metrics: ["sum:Amount"], orderBy: "key" });
    expect(sums(result, "Ordered:month", "sum:Amount")).toEqual({ "2026-03": 1, "2026-04": 2 });
    expect(date_order).toEqual({ Ordered: { order: "month-first", ambiguous_read_as: "month-first", basis: "table", proof_cells: 0, ambiguous_cells: 2, assumed: false, borrowed_from: [{ column: "Shipped", other_order_cells: 0 }] } });
    expect(date_note).toBeUndefined();
  });

  it("borrows nothing when the other date columns prove opposite orders: the fallback, flagged (guardrail 2)", async () => {
    const OPPOSITE = ["Ordered,Shipped,Paid,Amount", "03/04/2026,03/25/2026,25/03/2026,1", "04/05/2026,04/06/2026,06/04/2026,2"];
    const { result, date_order, date_note } = await fields(csv(OPPOSITE), { groupBy: ["Ordered:month"], metrics: ["sum:Amount"], orderBy: "key" }, "day-first");
    expect(sums(result, "Ordered:month", "sum:Amount")).toEqual({ "2026-04": 1, "2026-05": 2 });
    expect(date_order?.Ordered).toEqual({ order: "day-first", ambiguous_read_as: "day-first", basis: "fallback", proof_cells: 0, ambiguous_cells: 2, assumed: true, borrow_conflict: { from: "table", day_first_cells: 1, month_first_cells: 1 } });
    expect(date_note).toContain("the other date columns of this table prove both orders");
  });

  it("borrows the order the file's other tables prove (basis file), and nothing from a column of them that proves both as often (decision 48)", async () => {
    const pipes = (other: string) => doc("pdf", ["| Date | Amount |", "| 03/04/2026 | 1 |", "| 04/05/2026 | 2 |", "", "Payments", "", "| Paid | Sum |", ...other.split("\n")].join("\n"));
    const usFile = await fields(pipes("| 03/25/2026 | 5 |"), { table: 1, groupBy: ["Date:month"], metrics: ["sum:Amount"], orderBy: "key" });
    expect(sums(usFile.result, "Date:month", "sum:Amount")).toEqual({ "2026-03": 1, "2026-04": 2 });
    expect(usFile.date_order?.Date).toMatchObject({ order: "month-first", basis: "file", assumed: false });
    const mixed = await fields(pipes("| 03/25/2026 | 5 |\n| 25/03/2026 | 6 |"), { table: 1, groupBy: ["Date:month"], metrics: ["sum:Amount"], orderBy: "key" });
    expect(sums(mixed.result, "Date:month", "sum:Amount")).toEqual({ "2026-04": 1, "2026-05": 2 });
    expect(mixed.date_order?.Date).toMatchObject({ order: "day-first", basis: "fallback", assumed: true });
    expect(mixed.date_order?.Date).not.toHaveProperty("borrow_conflict");
    // The other sheets of a workbook too.
    const book = doc("xlsx", ["## Sheet 1: A", "Columns: | A | B |", "Row 1: | Date | Amount |", "Row 2: | 03/04/2026 | 1 |", "", "## Sheet 2: B", "Columns: | A |", "Row 1: | Paid |", "Row 2: | 03/25/2026 |"].join("\n"));
    expect((await fields(book, { table: 1, metrics: ["max:Date"] })).result.groups[0]!.values["max:Date"]).toBe("2026-03-04");
    // The column's own proof wins over the file's.
    const own = doc("pdf", ["| Date | Amount |", "| 03/04/2026 | 1 |", "| 14/04/2026 | 2 |", "", "x", "", "| Paid |", "| 03/25/2026 |"].join("\n"));
    expect((await fields(own, { table: 1, metrics: ["min:Date"] })).date_order?.Date).toMatchObject({ order: "day-first", basis: "column" });
  });

  it("borrows the order of a workbook's custom date formats (DocumentMeta.dateFormats)", async () => {
    const rows = ["date,amount", "03/04/2026,1", "04/05/2026,2"];
    const us = await fields(csv(rows, { dateFormats: { dayFirst: 0, monthFirst: 2 } }), { metrics: ["min:date"] });
    expect(us.result.groups[0]!.values["min:date"]).toBe("2026-03-04");
    expect(us.date_order?.date).toMatchObject({ order: "month-first", basis: "file" });
    // As many formats of each order decide none (decision 48): the default, not flagged.
    const both = await fields(csv(rows, { dateFormats: { dayFirst: 1, monthFirst: 1 } }), { metrics: ["min:date"] });
    expect(both.date_order?.date).toMatchObject({ basis: "fallback", assumed: true });
    expect(both.date_order?.date).not.toHaveProperty("borrow_conflict");
  });

  it("with an order forced at ingest, infers nothing, and reports the cells that fit only the other order", async () => {
    const rows = ["date,amount", "03/04/2026,1", "25/03/2026,2", "04/05/2026,3", "03/26/2026,4"];
    const source = csv(rows, { dateOrder: "month-first" });
    const { result, date_order, date_filters } = await fields(source, { filters: [{ column: "date", op: ">=", value: "04/01/2026" }], metrics: ["sum:amount"] });
    expect([result.rowsMatched, result.groups[0]!.values["sum:amount"]]).toEqual([1, 3]);
    expect(date_order?.date).toEqual({ order: "month-first", ambiguous_read_as: "month-first", basis: "forced", proof_cells: 2, ambiguous_cells: 2, day_first: { cells: 1, lines: [3] }, month_first: { cells: 1, lines: [5] }, assumed: false, values_not_dates: { cells: 1, lines: [3] } });
    expect(date_filters).toEqual([{ column: "date", op: ">=", value: "04/01/2026", read_as: "2026-04-01", how: "month-first, the order the file was uploaded with" }]);
    // A value that fits only the other order is no date: compared as text, and said so.
    const misfit = await fields(source, { filters: [{ column: "date", op: "=", value: "25/03/2026" }] });
    expect(misfit.result.rowsMatched).toBe(1);
    expect(misfit.date_filters?.[0]).toMatchObject({ read_as: null, how: "only day-first fits, not the order month-first given: compared as text" });
    // min and max leave the misfit out.
    expect((await aggregateTable(source, { metrics: ["max:date"] })).groups[0]!.values["max:date"]).toBe("2026-04-05");
  });

  it("the date_order argument forces the order for the call, over the file's", async () => {
    const rows = ["date,amount", "03/04/2026,1", "04/05/2026,2"];
    const { result, date_order } = await fields(csv(rows, { dateOrder: "month-first" }), { groupBy: ["date:month"], metrics: ["sum:amount"], orderBy: "key", dateOrder: "day-first" });
    expect(sums(result, "date:month", "sum:amount")).toEqual({ "2026-04": 1, "2026-05": 2 });
    expect(date_order?.date).toMatchObject({ order: "day-first", basis: "argument", assumed: false });
    expect(dateSettingsOf({ dateOrder: "month-first", dateFormats: { dayFirst: 1, monthFirst: 0 } } as DocumentMeta, "day-first", undefined)).toEqual({ asked: "day-first", forced: "month-first", fallback: "day-first", formats: { dayFirst: 1, monthFirst: 0 } });
  });

  it("counts hidden rows and total rows as proof", async () => {
    const book = doc("xlsx", ["## Sheet 1: Data", "Columns: | A | B |", "Row 1: | Date | Amount |", "Row 2: | 03/04/2026 | 1 |", "Row 3 (hidden): | 03/25/2026 | 2 |", "Row 4: | 04/05/2026 | 3 |"].join("\n"));
    const { result, date_order } = await fields(book, { metrics: ["min:Date", "max:Date"] });
    expect(result.groups[0]!.values).toEqual({ "min:Date": "2026-03-04", "max:Date": "2026-04-05" });
    expect(date_order?.Date).toMatchObject({ order: "month-first", month_first: { cells: 1, lines: [5] } });
  });

  it("lists at most 3 proof lines per order, and counts two-digit years", async () => {
    const rows = ["d,amount", ...Array.from({ length: 6 }, (_, index) => `${13 + index}/03/26,1`)];
    const { date_order } = await fields(csv(rows), { metrics: ["min:d"] });
    expect(date_order?.d).toMatchObject({ day_first: { cells: 6, lines: [2, 3, 4] }, two_digit_years: 6 });
  });

  it("says nothing of a column of ISO dates, or of a call that uses no dates", async () => {
    const iso = await fields(csv(["date,amount", "2026-03-01,10", "2026-04-02,20"]), { groupBy: ["date:month"], metrics: ["max:date"] });
    expect(iso.date_order).toBeUndefined();
    expect(iso.date_note).toBeUndefined();
    expect(iso.result.dates).toBeUndefined();
    const plain = await aggregateTable(csv(["date,amount", "14/03/2026,10", "03/14/2026,20"]), { metrics: ["sum:amount"] });
    expect(plain.dates).toBeUndefined();
  });
});

describe("dates in filters, groups and order (TOOLS-2)", () => {
  const TIMES = ["date,amount", "2026-03-01 09:00,10", "2026-03-15 12:00,20", "2026-03-31 17:30,30", "2026-03-31,35", "2026-03-31 23:59,5", "2026-04-01 08:00,40"];

  it("takes a date alone as the whole day (end of day for date-time cells)", async () => {
    const run = async (op: "<=" | "=" | ">" | "<" | ">=" | "!=", value: string) => {
      const result = await aggregateTable(csv(TIMES), { filters: [{ column: "date", op, value }], metrics: ["sum:amount"] });
      return [result.rowsMatched, result.groups[0]?.values["sum:amount"] ?? null];
    };
    expect(await run("<=", "2026-03-31")).toEqual([5, 100]);
    expect(await run("=", "2026-03-31")).toEqual([3, 70]);
    expect(await run(">", "2026-03-31")).toEqual([1, 40]);
    expect(await run("<", "2026-04-01")).toEqual([5, 100]);
    expect(await run(">=", "2026-03-31")).toEqual([4, 110]);
    expect(await run("!=", "2026-03-31")).toEqual([3, 70]);
    // A value with a time is an instant; a date alone in the cell counts from its start.
    expect(await run("<", "2026-03-31 12:00")).toEqual([3, 65]);
    expect(await run("=", "31/03/2026 17:30")).toEqual([1, 30]);
    const days = await aggregateTable(csv(TIMES), { groupBy: ["date:day"], metrics: ["sum:amount"], orderBy: "key" });
    expect(sums(days, "date:day", "sum:amount")).toEqual({ "2026-03-01": 10, "2026-03-15": 20, "2026-03-31": 70, "2026-04-01": 40 });
    const range = await aggregateTable(csv(TIMES), { metrics: ["min:date", "max:date"] });
    expect(range.groups[0]!.values).toEqual({ "min:date": "2026-03-01 09:00", "max:date": "2026-04-01 08:00" });
  });

  it("a cell that is no date matches a date only with !=", async () => {
    // The row with no date holds 30, not 3: 3 is the sum of the two rows above, a total row (TOOLS-1).
    const rows = ["date,amount", "14/03/2026,1", "n/a,2", ",30", "2026-03-20,4"];
    const after = await aggregateTable(csv(rows), { filters: [{ column: "date", op: ">=", value: "01/03/2026" }], metrics: ["sum:amount"] });
    expect(after.groups[0]!.values["sum:amount"]).toBe(5);
    const before = await aggregateTable(csv(rows), { filters: [{ column: "date", op: "<", value: "2026-03-01" }] });
    expect(before.rowsMatched).toBe(0);
    const other = await aggregateTable(csv(rows), { filters: [{ column: "date", op: "!=", value: "14/03/2026" }], metrics: ["sum:amount"] });
    expect(other.groups[0]!.values["sum:amount"]).toBe(36);
  });

  it("mixes ISO and day/month cells in one column, groups by year, and keeps a cell that is no date as its own key", async () => {
    const rows = ["date,amount", "2026-03-02,1", "14/03/2026,2", "2025-12-31,3", "soon,4"];
    const years = await aggregateTable(csv(rows), { groupBy: ["date:year"], metrics: ["sum:amount"], orderBy: "key" });
    expect(sums(years, "date:year", "sum:amount")).toEqual({ "2025": 3, "2026": 3, soon: 4 });
    expect((await aggregateTable(csv(rows), { metrics: ["max:date"] })).groups[0]!.values["max:date"]).toBe("2026-03-14");
  });

  it("orders groups of whole dates in time order with order_by key", async () => {
    const rows = ["date,amount", "02/04/2026,1", "05/02/2026,2", "14/03/2026,3", "28/02/2026,4", "05/02/2026,5"];
    const result = await aggregateTable(csv(rows), { groupBy: ["date"], metrics: ["sum:amount"], orderBy: "key" });
    expect(result.groups.map((group) => group.key.date)).toEqual(["05/02/2026", "28/02/2026", "14/03/2026", "02/04/2026"]);
  });

  it("compares two date columns of a row in time order (a filter whose value names a column)", async () => {
    const rows = ["Order,Ordered,Shipped", "1,28/02/2026,05/03/2026", "2,05/03/2026,28/02/2026", "3,14/03/2026,14/03/2026"];
    const late = await aggregateTable(csv(rows), { filters: [{ column: "Shipped", op: ">", value: "Ordered" }] });
    expect(late.groups[0]!.lines).toEqual([2]);
    const same = await aggregateTable(csv(rows), { filters: [{ column: "Shipped", op: ">=", value: "Ordered" }] });
    expect(same.rowsMatched).toBe(2);
  });

  it("reads Hebrew-export dates with direction marks", async () => {
    const rows = ["date,amount", `${LRM}14/03/2026,1`, `${RLM}05/04/2026${RLM},2`];
    const months = await aggregateTable(csv(rows), { groupBy: ["date:month"], metrics: ["sum:amount"], orderBy: "key" });
    expect(sums(months, "date:month", "sum:amount")).toEqual({ "2026-03": 1, "2026-04": 2 });
  });

  it("keeps the dates in an aggregate stand-in, and out of the evidence lines", async () => {
    const CONFLICT = csv(["date,amount", "25/03/2026,1", "14/04/2026,2", "30/04/2026,3", "03/26/2026,4", "04/05/2026,5", "06/07/2026,6"]);
    const files = createLargeFiles({ store: new MemoryDocumentStore(), requireOwner: false });
    const meta = await files.ingest({ name: "c.csv", bytes: new TextEncoder().encode((await CONFLICT.readLines(1, 7)).join("\n")) });
    const args = { document_id: meta.id, group_by: ["date"], metrics: ["sum:amount"], filters: [{ column: "date", op: ">=", value: "01/03/2026" }] };
    const result = await files.tools([meta]).execute("aggregate_table", args);
    expect(result.date_order).toBeDefined();
    expect(result.date_note).toBeDefined();
    expect(result.date_filters).toBeDefined();
    const call = { id: "c1", name: "aggregate_table", args };
    // The evidence is the header line and the group lines, as in 0.99.14: no proof line is added.
    const groupLines = (result.groups as Array<{ lines: number[] }>).flatMap((group) => group.lines);
    const evidenceLines = (evidenceOf(call, result)?.lines ?? []).flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, index) => from + index));
    expect(new Set(evidenceLines)).toEqual(new Set([1, ...groupLines]));
    const padded = { ...result, padding: "x".repeat(5_000) };
    const stub = stubResult(call, padded);
    expect(stub).toMatchObject({ dropped: true, date_order: result.date_order, date_filters: result.date_filters, date_note: result.date_note });
  });
});

describe("Excel's own dates", () => {
  it("writes serial 60 as Excel shows it, 1900-02-29, and the serials around it as their days (the 1900 leap-year bug)", () => {
    expect(excelDate(1, "date")).toBe("1900-01-01");
    expect(excelDate(59, "date")).toBe("1900-02-28");
    expect(excelDate(60, "date")).toBe("1900-02-29");
    expect(excelDate(60.5, "date")).toBe("1900-02-29 12:00");
    expect(excelDate(61, "date")).toBe("1900-03-01");
    expect(excelDate(46_095, "date")).toBe("2026-03-14");
  });

  it("counts from 1 January 1904 in the 1904 date system, which has no such day", () => {
    expect(excelDate(0, "date", true)).toBe("1904-01-01");
    expect(excelDate(60, "date", true)).toBe("1904-03-01");
    expect(excelDate(44_633, "date", true)).toBe("2026-03-14");
  });

  it("tells the order a custom date format writes day and month in", () => {
    expect(dateFormatOrder("dd/mm/yyyy")).toBe("day-first");
    expect(dateFormatOrder("d.m.yy")).toBe("day-first");
    expect(dateFormatOrder("mm/dd/yyyy")).toBe("month-first");
    expect(dateFormatOrder("[$-409]m/d/yy\\ h:mm\\ AM/PM;@")).toBe("month-first");
    expect(dateFormatOrder("dd/mm/yyyy hh:mm")).toBe("day-first");
    for (const code of ["d-mmm-yy", "mmmm d, yyyy", "yyyy", "hh:mm", "dddd", "#,##0.00", "yyyy-mm", "[h]:mm"]) expect(dateFormatOrder(code), code).toBeUndefined();
  });

  const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  async function book(options: { date1904?: boolean; formats: string[]; rows: string }): Promise<Uint8Array> {
    const zip = new JSZip();
    zip.file("xl/workbook.xml", `<workbook ${S}><workbookPr${options.date1904 ? ' date1904="1"' : ""}/><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`);
    zip.file("xl/_rels/workbook.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
    const numFmts = options.formats.map((code, index) => `<numFmt numFmtId="${164 + index}" formatCode="${code}"/>`).join("");
    const xfs = ['<xf numFmtId="0"/>', '<xf numFmtId="14"/>', ...options.formats.map((_, index) => `<xf numFmtId="${164 + index}"/>`)].join("");
    zip.file("xl/styles.xml", `<styleSheet ${S}><numFmts count="${options.formats.length}">${numFmts}<numFmt numFmtId="200" formatCode="mm/dd/yyyy"/></numFmts><cellXfs>${xfs}</cellXfs></styleSheet>`);
    zip.file("xl/worksheets/sheet1.xml", `<worksheet ${S}><sheetData>${options.rows}</sheetData></worksheet>`);
    return zip.generateAsync({ type: "uint8array" });
  }

  it("writes date cells of both date systems, and returns the custom date formats the styles name", async () => {
    const rows = '<row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row>'
      + '<row r="2"><c r="A2" s="1"><v>60</v></c><c r="B2"><v>1</v></c></row>'
      + '<row r="3"><c r="A3" s="2"><v>46095</v></c><c r="B3"><v>2</v></c></row>'
      + '<row r="4"><c r="A4" t="inlineStr"><is><t>03/04/2026</t></is></c><c r="B4"><v>3</v></c></row>';
    const extracted = await extractText(await book({ formats: ["dd/mm/yyyy", "d-mmm-yy"], rows }), { name: "b.xlsx", mimeType: "", format: "xlsx" });
    expect(extracted.text.split("\n").slice(3)).toEqual(["Row 2: | 1900-02-29 | 1 |", "Row 3: | 2026-03-14 | 2 |", "Row 4: | 03/04/2026 | 3 |"]);
    // The unnamed mm/dd/yyyy (id 200) does not count; d-mmm-yy writes no number of a month.
    expect(extracted.dateFormats).toEqual({ dayFirst: 1, monthFirst: 0 });
    const old = await extractText(await book({ date1904: true, formats: [], rows: '<row r="1"><c r="A1" s="1"><v>0</v></c><c r="B1" s="1"><v>44633</v></c></row>' }), { name: "c.xlsx", mimeType: "", format: "xlsx" });
    expect(old.text.split("\n").at(-1)).toBe("Row 1: | 1904-01-01 | 2026-03-14 |");
    expect(old.dateFormats).toBeUndefined();
  });

  it("keeps the custom date formats in the stored metadata, and reads the text dates of the workbook by them", async () => {
    const store = new MemoryDocumentStore();
    const files = createLargeFiles({ store, requireOwner: false });
    const rows = '<row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row>'
      + '<row r="2"><c r="A2" s="2"><v>46095</v></c><c r="B2"><v>1</v></c></row>'
      + '<row r="3"><c r="A3" t="inlineStr"><is><t>03/04/2026</t></is></c><c r="B3"><v>2</v></c></row>'
      + '<row r="4"><c r="A4" t="inlineStr"><is><t>04/05/2026</t></is></c><c r="B4"><v>3</v></c></row>';
    const meta = await files.ingest({ name: "us.xlsx", bytes: await book({ formats: ["mm/dd/yyyy"], rows }) });
    expect(meta.dateFormats).toEqual({ dayFirst: 0, monthFirst: 1 });
    expect((await store.getMeta(meta.id))?.dateFormats).toEqual({ dayFirst: 0, monthFirst: 1 });
    const result = await files.tools([meta]).execute("aggregate_table", { document_id: meta.id, group_by: ["Date:month"], metrics: ["sum:Amount"], order_by: "key" });
    expect((result.groups as Array<{ group: Record<string, string>; "sum:Amount": number }>).map((group) => [group.group["Date:month"], group["sum:Amount"]])).toEqual([["2026-03", 3], ["2026-04", 3]]);
    expect((result.date_order as Record<string, unknown>).Date).toMatchObject({ order: "month-first", basis: "file" });
  });

  it("checks dateFormats as an extractor returns it, and keeps it when lines are not known", () => {
    expect(extractedMetaFields({ text: "", dateFormats: { dayFirst: 2, monthFirst: 0 } }).dateFormats).toEqual({ dayFirst: 2, monthFirst: 0 });
    for (const bad of [{ dayFirst: 0, monthFirst: 0 }, { dayFirst: -1, monthFirst: 1 }, { dayFirst: "1", monthFirst: 0 }, null, 3]) {
      expect(extractedMetaFields({ text: "", dateFormats: bad as never }).dateFormats).toBeUndefined();
    }
    const fields = extractedMetaFields({ text: "", dateFormats: { dayFirst: 1, monthFirst: 1 }, filledCells: { cells: [[2, 0]], total: 1 } });
    expect(storedMetaFields(fields, { keptLines: false, wrapped: 0, continued: undefined })).toEqual({ dateFormats: { dayFirst: 1, monthFirst: 1 } });
    expect(storedMetaFields(fields, { keptLines: true, wrapped: 0, continued: undefined })).toEqual({ dateFormats: { dayFirst: 1, monthFirst: 1 }, filledCells: { cells: [[2, 0]], total: 1 } });
  });
});
