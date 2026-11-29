// The header and the rows of a table, as the three places that read them give them:
// `aggregate_table` (its columns and `rows_read`), `get_document_overview` (the header and the rows
// of each table) and the card's profile of a workbook (the names of its columns and its rows). Each
// table here is built once and read by all three: they give the same header and the same count of
// rows of data. Two shapes were read differently until 0.99.17:
// - a header of two rows written again inside its table (a PDF table that goes on to the next page):
//   the overview and the profile left out only its last row, and counted its upper row as a row;
// - a header decided by `aggregate_table` at its first row with a number, before the rows that say
//   what that row is were read: a title above a header that holds years, and a title that is a number.
// Total rows are not read alike on purpose (the overview counts them, the profile leaves them out,
// `aggregate_table` reports them), so no table here has one.
import { describe, expect, it } from "vitest";
import { aggregateTable } from "../src/aggregate.js";
import { SearchableDocument } from "../src/search.js";
import { overviewTables, profileLines, profileTables } from "../src/table-profile.js";
import type { DocumentFormat, DocumentMeta } from "../src/types.js";

const doc = (format: DocumentFormat, lines: string[], meta: Partial<DocumentMeta> = {}) =>
  new SearchableDocument({ meta: { id: "doc_a", name: `t.${format}`, format, ...meta } as never, text: lines.join("\n") });

/** The rows of a table as a sheet of a workbook, as the XLSX extractor writes them. */
const sheetLines = (rows: string[], heading = "## Sheet 1: Sales") => [heading, "Columns: | A | B | C |", ...rows.map((row, index) => `Row ${index + 1}: ${row}`)];

/** What a reader says of a table: its header (the names of its columns joined with " | ", none for a table with no header) and its rows of data. */
type Reading = { header: string | undefined; rows: number };

async function aggregateReading(source: SearchableDocument): Promise<Reading> {
  const result = await aggregateTable(source, {});
  return { header: result.headerRows > 0 ? result.columns.join(" | ") : undefined, rows: result.rowsRead };
}

async function overviewReading(source: SearchableDocument): Promise<Reading> {
  const overview = await overviewTables(source);
  expect(overview?.total).toBe(1);
  const table = overview!.tables[0]!;
  return { header: table.header, rows: table.rows };
}

const profileOf = async (lines: string[]) => (await profileTables(lines, "xlsx", undefined, { format: "xlsx" } as DocumentMeta))!;

/** The profile names every column: by its header, or by its letter when the sheet has none (as `aggregate_table` does). */
async function profileReading(lines: string[]): Promise<Reading> {
  const table = (await profileOf(lines)).tables[0]!;
  return { header: table.columns.map((column) => column.name).join(" | "), rows: table.rows };
}

/** The rows as a sheet of a workbook, read by the three, and as `| cell |` text, read by the two that read it (a card has a profile for a workbook or a CSV file only). */
async function readings(rows: string[]) {
  const sheet = sheetLines(rows);
  return {
    sheet: { aggregate_table: await aggregateReading(doc("xlsx", sheet)), overview: await overviewReading(doc("xlsx", sheet)), profile: await profileReading(sheet) },
    pipes: { aggregate_table: await aggregateReading(doc("markdown", rows)), overview: await overviewReading(doc("markdown", rows)) },
  };
}

/** All of them give `expected`. */
const all = (expected: Reading) => ({ sheet: { aggregate_table: expected, overview: expected, profile: expected }, pipes: { aggregate_table: expected, overview: expected } });

const ONE_ROW = ["| Item | USD | EUR |"];
const TWO_ROWS = ["| Item | Amount | Amount |", "| Name | USD | EUR |"];
const TWO_ROWS_HEADER = "Item / Name | Amount / USD | Amount / EUR";

describe("a header of two rows, written again inside its table", () => {
  const rows = [...TWO_ROWS, "| a | 1 | 2 |", "| b | 3 | 4 |", ...TWO_ROWS, "| c | 5 | 6 |"];

  it("is no row of data for any of the three: 3 rows", async () => {
    expect(await readings(rows)).toEqual(all({ header: TWO_ROWS_HEADER, rows: 3 }));
  });

  it("is left out row by row by aggregate_table, and its names are no values of the profile's columns", async () => {
    expect(await aggregateTable(doc("xlsx", sheetLines(rows)), {})).toMatchObject({ headerRows: 2, rowsRead: 3, repeatedHeaders: 2 });
    const profile = await profileOf(sheetLines(rows));
    // Until 0.99.17 the profile counted 4 rows, and "Amount" made a column of numbers "mixed".
    expect(profile.tables[0]!.columns.map((column) => [column.name, column.type, column.filled])).toEqual([["Item / Name", "text", 3], ["Amount / USD", "number", 3], ["Amount / EUR", "number", 3]]);
    expect(profileLines(profile)[1]).toBe("  Sheet 1: Sales: 3 rows; Item / Name (text, 3 values), Amount / USD (number, 3 values, 1 to 5), Amount / EUR (number, 3 values, 2 to 6)");
  });

  it("is no row on the second page of a PDF table joined across pages", async () => {
    // The lines between the two parts of the table (6 and 7) are joined over, and page 2 starts with the header again.
    const source = doc("pdf", ["--- Page 1 ---", ...TWO_ROWS, "| a | 1 | 2 |", "| b | 3 | 4 |", "", "--- Page 2 ---", ...TWO_ROWS, "| c | 5 | 6 |"], { tableJoins: [{ page: 2, lines: [6, 7] }] });
    const expected = { header: TWO_ROWS_HEADER, rows: 3 };
    expect({ aggregate_table: await aggregateReading(source), overview: await overviewReading(source) }).toEqual({ aggregate_table: expected, overview: expected });
    expect((await overviewTables(source))!.tables).toEqual([{ table: "table 1 of 1", lines: "2-10", header: TWO_ROWS_HEADER, rows: 3 }]);
  });

  it("is no row each time it is written", async () => {
    expect(await readings([...TWO_ROWS, "| a | 1 | 2 |", ...TWO_ROWS, "| b | 3 | 4 |", ...TWO_ROWS, "| c | 5 | 6 |"])).toEqual(all({ header: TWO_ROWS_HEADER, rows: 3 }));
  });

  it("is no row when the header has three rows", async () => {
    const header = ["| Sales | Sales | Sales |", ...TWO_ROWS];
    expect(await readings([...header, "| a | 1 | 2 |", ...header, "| b | 3 | 4 |"])).toEqual(all({ header: "Sales / Item / Name | Sales / Amount / USD | Sales / Amount / EUR", rows: 2 }));
  });
});

describe("a header decided once the rows that tell it are read", () => {
  // The row below a title is the first row of the header, where a year is a name: the header is the
  // rows above the first row with another number. aggregate_table decided it at the row of the
  // years, with one row of header, and read the header's second row as a row of data.
  it("reads a title above a header of two rows that holds years the same in all three", async () => {
    const rows = ["| Sales by region |  |  |", "| Region | 2025 | 2026 |", "| Name | USD | USD |", "| North | 10 | 12 |", "| South | 20 | 18 |"];
    expect(await readings(rows)).toEqual(all({ header: "Region / Name | 2025 / USD | 2026 / USD", rows: 2 }));
    expect(await aggregateTable(doc("markdown", rows), {})).toMatchObject({ title: "Sales by region", headerRows: 2, headerLine: 3, rowsRead: 2 });
  });

  it("reads a title above a header that starts with a year the same in all three", async () => {
    const rows = ["| Report |  |  |", "| 2025 | x | y |", "| a | b | c |", "| d | 1 | 2 |"];
    expect(await readings(rows)).toEqual(all({ header: "2025 / a | x / b | y / c", rows: 1 }));
    expect(await aggregateTable(doc("markdown", rows), {})).toMatchObject({ title: "Report", headerRows: 2, rowsRead: 1 });
    // The same rows with no title above them were always read so.
    expect(await readings(rows.slice(1))).toEqual(all({ header: "2025 / a | x / b | y / c", rows: 1 }));
  });

  // A first row with one value is a title when the row below it has more: told by that row, so it
  // is held until it is read, a number too. aggregate_table took the number for a row of data, and
  // read the table with no header.
  it("reads a title that is a number the same in all three", async () => {
    const rows = ["| 42 |  |  |", "| Name | Amount | Other |", "| a | 1 | 2 |"];
    expect(await readings(rows)).toEqual(all({ header: "Name | Amount | Other", rows: 1 }));
    expect(await aggregateTable(doc("markdown", rows), {})).toMatchObject({ title: "42", headerRows: 1, headerLine: 2, columns: ["Name", "Amount", "Other"], rowsRead: 1 });
  });
});

describe("tables the three read the same before, and still do", () => {
  it("a header of one row, written again inside its table", async () => {
    const rows = [...ONE_ROW, "| a | 1 | 2 |", "| b | 3 | 4 |", ...ONE_ROW, "| c | 5 | 6 |"];
    expect(await readings(rows)).toEqual(all({ header: "Item | USD | EUR", rows: 3 }));
    expect(await aggregateTable(doc("markdown", rows), {})).toMatchObject({ headerRows: 1, rowsRead: 3, repeatedHeaders: 1 });
  });

  it("a header of one row on each page of a PDF table joined across pages", async () => {
    const source = doc("pdf", ["--- Page 1 ---", ...ONE_ROW, "| a | 1 | 2 |", "| b | 3 | 4 |", "", "--- Page 2 ---", ...ONE_ROW, "| c | 5 | 6 |"], { tableJoins: [{ page: 2, lines: [5, 6] }] });
    const expected = { header: "Item | USD | EUR", rows: 3 };
    expect({ aggregate_table: await aggregateReading(source), overview: await overviewReading(source) }).toEqual({ aggregate_table: expected, overview: expected });
  });

  it("a plain table whose first row of data holds numbers", async () => {
    expect(await readings(["| Name | Amount | Other |", "| a | 1 | 2 |", "| b | 3 | 4 |"])).toEqual(all({ header: "Name | Amount | Other", rows: 2 }));
  });

  it("a table whose first column holds years", async () => {
    expect(await readings(["| Year | Amount | Other |", "| 2024 | 1 | 2 |", "| 2025 | 3 | 4 |"])).toEqual(all({ header: "Year | Amount | Other", rows: 2 }));
  });

  it("a header of years, with a title above it or with none", async () => {
    const rows = ["| Item | 2024 | 2025 |", "| a | 1 | 2 |", "| b | 3 | 4 |"];
    expect(await readings(rows)).toEqual(all({ header: "Item | 2024 | 2025", rows: 2 }));
    expect(await readings(["| Report |  |  |", ...rows])).toEqual(all({ header: "Item | 2024 | 2025", rows: 2 }));
  });

  it("a title that is a year", async () => {
    const rows = ["| 2025 |  |  |", "| Name | Amount | Other |", "| a | 1 | 2 |"];
    expect(await readings(rows)).toEqual(all({ header: "Name | Amount | Other", rows: 1 }));
    expect(await aggregateTable(doc("markdown", rows), {})).toMatchObject({ title: "2025", headerRows: 1 });
  });

  it("a table of numbers with no header: every row is a row of data", async () => {
    const rows = ["| 1 | 2 | 3 |", "| 4 | 5 | 6 |"];
    const read = await readings(rows);
    expect(read.pipes).toEqual({ aggregate_table: { header: undefined, rows: 2 }, overview: { header: undefined, rows: 2 } });
    // With no header, aggregate_table and the profile name a sheet's columns by their letters.
    expect(read.sheet).toEqual({ aggregate_table: { header: undefined, rows: 2 }, overview: { header: undefined, rows: 2 }, profile: { header: "A | B | C", rows: 2 } });
    expect((await aggregateTable(doc("xlsx", sheetLines(rows)), {})).columns).toEqual(["A", "B", "C"]);
  });

  it("a table of one column of numbers: its first row is no title", async () => {
    const rows = ["| 42 |", "| 43 |", "| 44 |"];
    const read = await readings(rows);
    expect(read.pipes).toEqual({ aggregate_table: { header: undefined, rows: 3 }, overview: { header: undefined, rows: 3 } });
    expect(read.sheet).toEqual({ aggregate_table: { header: undefined, rows: 3 }, overview: { header: undefined, rows: 3 }, profile: { header: "A", rows: 3 } });
    expect((await aggregateTable(doc("markdown", rows), {})).title).toBeUndefined();
    // And below a header of one column.
    expect(await readings(["| Amount |", ...rows])).toEqual(all({ header: "Amount", rows: 3 }));
  });
});

describe("the title of a hidden sheet", () => {
  it("keeps its mark in the overview and in the profile, as in aggregate_table's result", async () => {
    const lines = [...sheetLines(["| Name | Amount |", "| a | 1 |"], "## Sheet 1: Sales"), "", ...sheetLines(["| Name | Amount |", "| b | 2 |"], "## Sheet 2: Old (hidden sheet)")];
    const source = doc("xlsx", lines);
    expect((await aggregateTable(source, { table: 2 })).table).toBe("Sheet 2: Old (hidden sheet)");
    expect((await overviewTables(source))!.tables.map((table) => table.table)).toEqual(["Sheet 1: Sales", "Sheet 2: Old (hidden sheet)"]);
    expect((await profileOf(lines)).tables.map((table) => table.table)).toEqual(["Sheet 1: Sales", "Sheet 2: Old (hidden sheet)"]);
  });
});
