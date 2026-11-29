// The converter forms learned in 0.99.16 (decision 69, D13): a sheet written beside a workbook
// row or line ("Sheet 2", "גיליון 2", the sheet's own name, with or without commas, "Sales!2"),
// the markdown link around a citation, lists of numbers, and the "Row R (continued):" marker. And
// how an L-number on a workbook shown without "N|" is read (decision 61, D5). Converter work: no
// unit switch, it stays when a unit is rolled back.
import { describe, expect, it } from "vitest";
import { attributedCitations, hideCitations, CitationHider, type HiderEntry } from "llm-large-files";
import { claimAround, deriveLocatorTables, fieldLinesOf, KNOWN_TEXT_VERSIONS, resolveCitation, sheetIndexOf, sheetNamesOf, type CitationToResolve, type LocatorTables } from "../src/locators.js";
import type { Evidence } from "../src/evidence.js";
import type { DocumentMeta } from "../src/types.js";

/** Runs a text through a hider in pieces of `size` (0: whole): what was shown and every entry. */
function run(text: string, names: Record<string, string>, sheets: Record<string, string[]>, size = 0) {
  const hider = new CitationHider(names, [], { sheets });
  let shown = "";
  const pieces = size > 0 ? Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, (index + 1) * size)) : [text];
  for (const piece of pieces) shown += hider.push(piece);
  shown += hider.flush();
  return { shown, entries: hider.entries() };
}

const SALES = { "sales-sheets-1": "sales-report-2026.xlsx" };
const SALES_SHEETS = { "sales-sheets-1": ["Sales Summary", "Sales", "2", "2025", "תקציב 2026", "תקציב 2027"] };
const numbersOf = (entries: HiderEntry[]) => entries.filter((entry) => entry.kind !== "kept").flatMap((entry) => entry.numbers);

describe("a sheet written in a workbook citation (D13)", () => {
  const cases: Array<[string, Array<{ from: number; to: number; form: "line" | "row"; sheet: string }>]> = [
    ["Total 100 (sales-report-2026.xlsx Sheet 2 Row 2).", [{ from: 2, to: 2, form: "row", sheet: "Sheet 2" }]],
    ["Total 100 (sales-report-2026.xlsx Sales Row 2).", [{ from: 2, to: 2, form: "row", sheet: "Sales" }]],
    ["Total 100 (sales-report-2026.xlsx, Sales, Row 2).", [{ from: 2, to: 2, form: "row", sheet: "Sales" }]],
    ["Total 100 (sales-report-2026.xlsx, sheet Sales, Row 2).", [{ from: 2, to: 2, form: "row", sheet: "Sales" }]],
    ["Total 999 (sales-report-2026.xlsx, Sales Summary, Row 2).", [{ from: 2, to: 2, form: "row", sheet: "Sales Summary" }]],
    ["Total 100 (sales-report-2026.xlsx Sales!2).", [{ from: 2, to: 2, form: "row", sheet: "Sales" }]],
    ["Total 2025 (sales-report-2026.xlsx, 2025, Row 2).", [{ from: 2, to: 2, form: "row", sheet: "2025" }]],
    ["Total 222 (sales-report-2026.xlsx, 2, Row 2).", [{ from: 2, to: 2, form: "row", sheet: "2" }]],
    ["סך 50 (sales-report-2026.xlsx, תקציב 2026, שורה 2).", [{ from: 2, to: 2, form: "row", sheet: "תקציב 2026" }]],
    ["סך 100 (sales-report-2026.xlsx גיליון 2, שורה 2).", [{ from: 2, to: 2, form: "row", sheet: "גיליון 2" }]],
    ["סך 100 (sales-report-2026.xlsx בגיליון 2, שורה 2).", [{ from: 2, to: 2, form: "row", sheet: "גיליון 2" }]],
    ["Total 100 (sales-report-2026.xlsx Sheet 2 L9).", [{ from: 9, to: 9, form: "line", sheet: "Sheet 2" }]],
    ["Total 100 (sales-report-2026.xlsx Row 2, Sales).", [{ from: 2, to: 2, form: "row", sheet: "Sales" }]],
    ["Totals (sales-report-2026.xlsx, Sales, Rows 1-2).", [{ from: 1, to: 2, form: "row", sheet: "Sales" }]],
  ];
  it.each(cases)("%s: taken out whole, the sheet kept with the number", (text, numbers) => {
    for (const size of [0, 1, 7]) {
      const { shown, entries } = run(text, SALES, SALES_SHEETS, size);
      expect(shown).toBe(text.slice(0, text.indexOf(" (")) + ".");
      expect(numbersOf(entries)).toEqual(numbers);
    }
  });

  it("a number that is a sheet's name before the row is not read as a row or a list entry", () => {
    const { entries } = run("Total 2025 (sales-report-2026.xlsx, 2025, Row 7).", SALES, SALES_SHEETS);
    expect(numbersOf(entries)).toEqual([{ from: 7, to: 7, form: "row", sheet: "2025" }]);
  });

  it("a sheet name with a comma in it", () => {
    const names = { "book-1": "book.xlsx" };
    const sheets = { "book-1": ["Q1, Q2", "Summary"] };
    const { shown, entries } = run("Revenue 5 (book.xlsx, Q1, Q2, Row 5).", names, sheets);
    expect(shown).toBe("Revenue 5.");
    expect(numbersOf(entries)).toEqual([{ from: 5, to: 5, form: "row", sheet: "Q1, Q2" }]);
  });

  it("the recorded '(Sheet 1 L4–L12)' and '(Sheet 1 L8)' of a question over one workbook go whole", () => {
    const names = { "work-orders-1": "הזמנות עבודה.xlsx" };
    const sheets = { "work-orders-1": ["הזמנות"] };
    const text = "* **Total amount of all work orders:** **751,250.75** (Sheet 1 L4–L12)\n* **Amount of order 1004 (עיריית חיפה):** **250,000.25** (Sheet 1 L8)\n";
    const { shown, entries } = run(text, names, sheets);
    expect(shown).toBe("* **Total amount of all work orders:** **751,250.75**\n* **Amount of order 1004 (עיריית חיפה):** **250,000.25**\n");
    expect(numbersOf(entries)).toEqual([{ from: 4, to: 12, form: "line", sheet: "Sheet 1" }, { from: 8, to: 8, form: "line", sheet: "Sheet 1" }]);
  });

  it("a word that is no sheet of the file, a sheet past the last one, or a sheet with no citation, stays as without sheets", () => {
    for (const text of [
      "Total 100 (sales-report-2026.xlsx Revenue Row 2).",
      "Total 100 (sales-report-2026.xlsx Sheet 7 Row 2).",
      "Total 100 (sales-report-2026.xlsx, Sales).",
      "Look at the Sales sheet (Sales).",
      "Excel writes it Sales!A2 (a cell).",
      "Total 100 (sales-report-2026.xlsx Sale Row 2).",
    ]) {
      expect(run(text, SALES, SALES_SHEETS).shown).toBe(hideCitations(text, SALES));
    }
  });

  it("with no file named, only 'Sheet N' or 'גיליון N' counts, and only when the question has one workbook", () => {
    const names = { ...SALES, "contract-1": "contract.docx" };
    expect(run("Total 100 (Sheet 2 Row 2).", SALES, SALES_SHEETS).shown).toBe("Total 100.");
    // Two documents, one of them the workbook: still that workbook's sheet, and the entry names it.
    const mixed = run("Total 100 (Sheet 2 Row 2).", names, SALES_SHEETS);
    expect(mixed.shown).toBe("Total 100.");
    expect(mixed.entries[0]).toMatchObject({ documentId: "sales-sheets-1", numbers: [{ from: 2, to: 2, form: "row", sheet: "Sheet 2" }] });
    // A sheet's own name with no file named stays as without sheets: it may be the answer's words.
    expect(run("Total 100 (Sales Row 2).", SALES, SALES_SHEETS).shown).toBe(hideCitations("Total 100 (Sales Row 2).", SALES));
    // Two workbooks: whose sheet is not known.
    const two = { ...SALES, "book-1": "book.xlsx" };
    const twoSheets = { ...SALES_SHEETS, "book-1": ["Sales"] };
    expect(run("Total 100 (Sheet 2 Row 2).", two, twoSheets).shown).toBe(hideCitations("Total 100 (Sheet 2 Row 2).", two));
  });

  it("the 0.99.12 rules read no sheet", () => {
    const text = "Total 100 (sales-report-2026.xlsx Sales Row 2).";
    expect(hideCitations(text, SALES, [], { rules: "0.99.12", sheets: SALES_SHEETS })).toBe(hideCitations(text, SALES, [], { rules: "0.99.12" }));
  });
});

describe("the markdown link around a citation (D13)", () => {
  const BUDGET = { "budget-1": "תקציב מחלקות 2026.xlsx" };
  it("goes whole, with its target when that is the file", () => {
    for (const size of [0, 1, 5]) {
      expect(run("ביצוע 250 [(תקציב מחלקות 2026.xlsx Row 32)](תקציב מחלקות 2026.xlsx).", BUDGET, {}, size).shown).toBe("ביצוע 250.");
      expect(run("(כפי שמופיע בעמודה A) [(budget-1 L3)](budget-1).", BUDGET, {}, size).shown).toBe("(כפי שמופיע בעמודה A).");
      expect(run("ביצוע 250 [(L34)].", BUDGET, {}, size).shown).toBe("ביצוע 250.");
      expect(run("ביצוע 250 [תקציב מחלקות 2026.xlsx L34](budget-1).", BUDGET, {}, size).shown).toBe("ביצוע 250.");
    }
  });

  it("a link to anything else stays a link", () => {
    expect(hideCitations("See [the contract L4](https://example.com).", { "contract-1": "חוזה.txt" })).toBe("See [the contract L4](https://example.com).");
    const kept = hideCitations("See [(L4)](https://example.com).", { "contract-1": "חוזה.txt" });
    expect(kept).toContain("https://example.com");
  });

  it("records one entry, its text the whole link", () => {
    const { entries } = run("ביצוע 250 [(תקציב מחלקות 2026.xlsx Row 32)](תקציב מחלקות 2026.xlsx).", BUDGET, {});
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "removed", text: "[(תקציב מחלקות 2026.xlsx Row 32)](תקציב מחלקות 2026.xlsx)", numbers: [{ from: 32, to: 32, form: "row" }] });
  });
});

describe("lists of numbers (D13)", () => {
  const CONTRACT = { "contract-1": "חוזה.txt" };
  it("give one citation per number after a plural word or inside brackets", () => {
    const pick = (text: string) => attributedCitations(text, CONTRACT).map((one) => [one.from, one.to, one.form]);
    expect(pick("ראו שורות 96, 106, 116 בחוזה.txt")).toEqual([[96, 96, "row"], [106, 106, "row"], [116, 116, "row"]]);
    expect(pick("see lines 96, 106 and 120-122 of חוזה.txt")).toEqual([[96, 96, "line"], [106, 106, "line"], [120, 122, "line"]]);
    expect(pick("the fee (חוזה.txt L96, 106)")).toEqual([[96, 96, "line"], [106, 106, "line"]]);
    expect(pick("שבע חשבוניות (חוזה.txt שורות 2 עד 4, 6 עד 8)")).toEqual([[2, 4, "row"], [6, 8, "row"]]);
    // A bare L-number in prose with a number after it is not a list.
    expect(pick("חוזה.txt L4, 9 people came")).toEqual([[4, 4, "line"]]);
    expect(pick("line 4, 9 people came (חוזה.txt)")).toEqual([[4, 4, "line"]]);
  });
});

describe("the library's markers are not the file's words (D13, D1)", () => {
  it("'Row 6 (continued):' is the library's, as 'Row 6:' is", () => {
    const names = { "sheet-1": "book.xlsx" };
    const hider = new CitationHider(names, ["Row 7 (continued): | the rest of the row |", "12| Row 7 (continued): x"]);
    expect(hider.push("A long note (Row 7).") + hider.flush()).toBe("A long note.");
    const kept = new CitationHider(names, ["The plan names Row 7 as the target"]);
    expect(kept.push("A long note (Row 7).") + kept.flush()).toBe("A long note (Row 7).");
  });
});

// ------------------------------------------------------------------------------------------ resolver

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
