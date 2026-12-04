// How a citation that names a sheet is resolved (0.99.16, decision 69, D13): the sheet written beside
// a workbook row or line ("Sheet 2", "גיליון 2", the sheet's own name) picks the row's sheet. And how
// an L-number on a workbook shown without "N|" is read (decision 61, D5). The reading of a sheet in
// an answer is the mark reader's since 0.99.17 (test/citation-marks.test.ts).
import { describe, expect, it } from "vitest";
import { claimAround, deriveLocatorTables, fieldLinesOf, KNOWN_TEXT_VERSIONS, resolveCitation, sheetIndexOf, sheetNamesOf, type CitationToResolve, type LocatorTables } from "../src/locators.js";
import type { Evidence } from "../src/evidence.js";
import type { DocumentMeta } from "../src/types.js";

const SALES_TEXT = [
  "## Sheet 1: Sales Summary", "Columns: | A | B |", "Row 1: | אזור | סכום |", "Row 2: | צפון | 999 |", "",
  "## Sheet 2: Sales", "Columns: | A | B |", "Row 1: | אזור | סכום |", "Row 2: | צפון | 100 |", "",
  "## Sheet 3: 2", "Columns: | A | B |", "Row 1: | אזור | סכום |", "Row 2: | צפון | 222 |", "",
  "## Sheet 4: 2025", "Columns: | A | B |", "Row 1: | אזור | סכום |", "Row 2: | צפון | 2025 |",
].join("\n");
const metaOf = (id: string, text: string, sheets: string[]): DocumentMeta => ({
  id, name: `${id}.xlsx`, format: "xlsx", bytes: text.length, textBytes: text.length, lines: text.split("\n").length, pages: sheets.length,
  outline: sheets.map((name, index) => ({ line: text.split("\n").indexOf(`## Sheet ${index + 1}: ${name}`) + 1, level: 1, title: `Sheet ${index + 1}: ${name}` })),
  textVersion: KNOWN_TEXT_VERSIONS.xlsx, wrappedLines: 0, estimatedTokens: 100, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-02-01T00:00:00.000Z",
} as unknown as DocumentMeta);

describe("resolveCitation with a written sheet (D13)", () => {
  const meta = metaOf("sales", SALES_TEXT, ["Sales Summary", "Sales", "2", "2025"]);
  const t = deriveLocatorTables({ meta, text: SALES_TEXT });
  const resolve = (citation: Omit<CitationToResolve, "documentId" | "ids">, claim = "") => resolveCitation({ citation: { documentId: "sales", ids: ["sales"], ...citation }, claim: { before: claim, after: "" }, group: [{ documentId: "sales", ids: ["sales"], ...citation }], tablesOf: () => t });

  it("finds the sheet as aggregate_table finds one: its name ignoring case, then Sheet N or גיליון N", () => {
    const names = sheetNamesOf(meta)!;
    expect(names).toEqual(["Sales Summary", "Sales", "2", "2025"]);
    expect(sheetIndexOf(names, "sales")).toBe(2);
    expect(sheetIndexOf(names, "Sheet 2")).toBe(2);
    expect(sheetIndexOf(names, "גיליון 3")).toBe(3);
    expect(sheetIndexOf(names, "2")).toBe(3);
    expect(sheetIndexOf(names, "2025")).toBe(4);
    expect(sheetIndexOf(names, "Sheet 9")).toBeUndefined();
    expect(sheetIndexOf(names, "Sale")).toBeUndefined();
    expect(sheetIndexOf(["Sheet 2", "Other"], "Sheet 2")).toBe(1);
  });

  it("the written sheet picks the row's sheet, where the cells could not", () => {
    expect(resolve({ from: 2, to: 2, form: "row", written: "Row 2" }, "North")).toMatchObject({ status: "ambiguous", reason: "english_row_in_several_sheets" });
    expect(resolve({ from: 2, to: 2, form: "row", written: "Row 2", sheet: "Sales" }, "North")).toMatchObject({ status: "resolved", locators: [{ kind: "row", sheet: "Sales", row: 2 }] });
    expect(resolve({ from: 2, to: 2, form: "row", written: "Row 2", sheet: "2025" })).toMatchObject({ status: "resolved", locators: [{ kind: "row", sheet: "2025", row: 2 }] });
    expect(resolve({ from: 2, to: 2, form: "row", sheet: "Sheet 3" })).toMatchObject({ status: "resolved", locators: [{ kind: "row", sheet: "2", row: 2 }] });
    expect(resolve({ from: 1, to: 2, form: "row", written: "Rows 1-2", sheet: "Sales" })).toMatchObject({ status: "resolved", locators: [{ kind: "row", sheet: "Sales", row: 1, toRow: 2 }] });
    // Hebrew שורה with a sheet: that sheet's row, the cells deciding only within it.
    expect(resolve({ from: 2, to: 2, form: "row", written: "שורה 2", sheet: "גיליון 1" }, "צפון 999")).toMatchObject({ status: "resolved", locators: [{ kind: "row", sheet: "Sales Summary", row: 2 }] });
  });

  it("a row the written sheet does not have names the sheet only, unresolved", () => {
    expect(resolve({ from: 9, to: 9, form: "row", written: "Row 9", sheet: "Sales" })).toMatchObject({ status: "unresolved", locators: [{ kind: "sheet", sheet: "Sales" }] });
  });

  it("a line on another sheet than the one written gives the written sheet alone, ambiguous", () => {
    // Line 9 is Sales row 2.
    expect(resolve({ from: 9, to: 9, form: "line", written: "L9", sheet: "Sales" })).toMatchObject({ status: "resolved", locators: [{ kind: "row", sheet: "Sales", row: 2 }] });
    expect(resolve({ from: 9, to: 9, form: "line", written: "L9", sheet: "2025" })).toMatchObject({ status: "ambiguous", locators: [{ kind: "sheet", sheet: "2025" }], reason: "sheet_written_differs" });
  });

  it("a sheet that is none of the file's changes nothing", () => {
    const without = resolve({ from: 9, to: 9, form: "line", written: "L9" });
    expect(resolve({ from: 9, to: 9, form: "line", written: "L9", sheet: "Nowhere" })).toEqual(without);
  });
});

describe("an L-number on a workbook shown as rows (D5, decision 61)", () => {
  // Line n + 2 is Excel row n: "L6" is row 4 as a line, and Excel's row 6 is another row.
  const rows = ["Dept | Amount", "Sales | 120", "Support | 80", "Research | 250", "Training | 31", "Legal | 40", "Audit | 75", "Design | 66"];
  const text = ["## Sheet 1: Budget", "Columns: | A | B |", ...rows.map((row, index) => `Row ${index + 1}: | ${row} |`)].join("\n");
  const meta = metaOf("budget", text, ["Budget"]);
  const t = deriveLocatorTables({ meta, text });
  // A read showed the workbook as rows: its evidence, and the question's set of documents shown so.
  const rowsShown: { evidence: Evidence[]; shownAsRows: ReadonlySet<string> } = { evidence: [{ tool: "read_document", documentId: "budget", lines: [[1, 10]] }], shownAsRows: new Set(["budget"]) };
  const resolve = (from: number, claim: string, extra: { evidence?: Evidence[]; shownAsRows?: ReadonlySet<string>; fieldLines?: ReadonlyMap<string, ReadonlySet<number>> } = {}) => {
    const citation: CitationToResolve = { documentId: "budget", ids: ["budget"], from, to: from, form: "line", written: `L${from}` };
    return resolveCitation({ citation, claim: { before: claim, after: "" }, group: [citation], tablesOf: () => t, ...extra });
  };

  it("on a workbook not shown as rows, as before", () => {
    expect(resolve(6, "Research spent 250")).toMatchObject({ status: "resolved", locators: [{ kind: "row", row: 4 }], reason: "row_prefix" });
    expect(resolve(6, "Legal spent 40")).toMatchObject({ status: "ambiguous", reason: "l_number_contradicts_claim" });
  });

  it("a number no field gave is read by the cells: the text line or Excel's row, the sheet on a tie", () => {
    expect(resolve(6, "Research spent 250", rowsShown)).toMatchObject({ status: "resolved", locators: [{ kind: "row", row: 4 }] });
    expect(resolve(6, "Legal spent 40", rowsShown)).toMatchObject({ status: "resolved", locators: [{ kind: "row", row: 6 }], reason: "l_number_by_cells+hebrew_row_cells_match_excel_row" });
    expect(resolve(6, "It is in the sheet", rowsShown)).toMatchObject({ status: "ambiguous", locators: [{ kind: "sheet", sheet: "Budget" }], reason: "l_number_by_cells+hebrew_row_tie" });
  });

  it("a number a field gave is read as that text line, with decision 16's guard", () => {
    const fieldLines = new Map([["budget", new Set([6])]]);
    expect(resolve(6, "It is in the sheet", { ...rowsShown, fieldLines })).toMatchObject({ status: "resolved", locators: [{ kind: "row", row: 4 }], reason: "row_prefix" });
    expect(resolve(6, "Legal spent 40", { ...rowsShown, fieldLines })).toMatchObject({ status: "ambiguous", reason: "l_number_contradicts_claim" });
  });

  it("another document shown as rows changes nothing", () => {
    expect(resolve(6, "Legal spent 40", { evidence: [{ ...rowsShown.evidence[0]!, documentId: "other" }], shownAsRows: new Set(["other"]) })).toMatchObject({ reason: "l_number_contradicts_claim" });
  });

  it("the lines a result gives in its fields", () => {
    const lines = fieldLinesOf({
      document: "b.xlsx", header_line: 3, total_matching_lines: 37, total_lines: 900, lines: "29-53", next_start_line: 54,
      groups: [{ group: { A: "x" }, count: 2, lines: [7, 9], extreme_lines: { "max:B": [11] } }],
      total_rows_left_out: [{ line: 60, label: "Total" }],
      matches: [{ line: 70, text: "Row 68: | 1 | 2 |", before: ["a"], after: [] }],
      passages: [{ lines: "80-81", text: "80| x\n81| y" }],
      outline: ["L12 Title"], note: "search again with from_line 109",
    });
    expect([...lines].sort((a, b) => a - b)).toEqual([3, 7, 9, 11, 29, 53, 54, 60, 70, 80, 81]);
    expect(fieldLinesOf("not json")).toEqual(new Set());
    expect(fieldLinesOf(JSON.stringify({ line: 5 }))).toEqual(new Set([5]));
  });
});

describe("the recorded budget-which-row 'L34' on a budget shown as rows", () => {
  it("opens Row 32, never Row 34", async () => {
    const { buildFixtures } = await import("../evals/fixtures.js");
    const { createLargeFiles, MemoryDocumentStore } = await import("../src/index.js");
    const { fixtures } = await buildFixtures();
    const store = new MemoryDocumentStore();
    const files = createLargeFiles({ store, requireOwner: false });
    const fixture = fixtures.find((one) => one.id === "budget-1")!;
    const meta = await files.ingest({ id: "budget-1", name: fixture.name, bytes: fixture.bytes });
    const t: LocatorTables = deriveLocatorTables({ meta, text: (await store.get("budget-1"))!.text });
    const answer = "מחלקת בקרת איכות - מרכז מופיעה בשורה 32 בגיליון, וביצוע רבעון 2 שלה הוא 250 [budget-1 L34].";
    const start = answer.indexOf("[");
    const citation: CitationToResolve = { documentId: "budget-1", ids: ["budget-1"], from: 34, to: 34, form: "line", written: "L34" };
    // The file was sent whole, and a passage of lines 29-53 was shown: 34 is in no field.
    const evidence: Evidence[] = [{ tool: "search_document", documentId: "budget-1", lines: [[29, 53]] }];
    const fieldLines = new Map([["budget-1", new Set([29, 53])]]);
    const found = resolveCitation({ citation, claim: claimAround(answer, start, answer.length - 1, []), group: [citation], tablesOf: () => t, evidence, shownAsRows: new Set(["budget-1"]), fieldLines });
    expect(found).toMatchObject({ status: "resolved", locators: [{ kind: "row", row: 32 }] });
  }, 60_000);
});
