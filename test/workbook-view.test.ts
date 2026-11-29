// How a workbook's lines are shown without "N|" (CIT-11, unit u2, decisions 57, 58, 62): one shown
// line per stored line, a piece of a split row marked "Row R (continued): ", and which stored
// results of 0.99.15 are replaced by their stand-in: those that show a workbook as it was shown then.
import { describe, expect, it } from "vitest";
import { continuedMark, needsStandIn, piecesOf, presentWorkbookLines, storedStandIn, withoutContinuedMark } from "../src/workbook-view.js";

const STORED = [
  "## Sheet 1: Sales",
  "Columns: | A | B |",
  "Row 1: | Region | Notes |",
  "Row 6: | East | aaaa",
  "bbbb |",
  "cccc |",
  "Row 7 (hidden): | West | x |",
  "Notes:",
  "Note B6: a long note",
  "more of the note",
  "",
  "## Sheet 2: 2",
  "Row 1: | a |",
];

describe("presentWorkbookLines", () => {
  it("shows the stored lines, one for one, with the pieces ingest recorded marked by their row", () => {
    const shown = presentWorkbookLines(STORED, 1, piecesOf({ wrappedLines: 2, lineSplits: [5, 6, 10] }));
    expect(shown).toHaveLength(STORED.length);
    expect(shown[3]).toBe("Row 6: | East | aaaa");
    expect(shown[4]).toBe("Row 6 (continued): bbbb |");
    expect(shown[5]).toBe("Row 6 (continued): cccc |");
    // A piece of a note is shown as stored: it is no row.
    expect(shown[9]).toBe("more of the note");
    // Every other line as stored.
    for (const index of [0, 1, 2, 6, 7, 8, 10, 11, 12]) expect(shown[index]).toBe(STORED[index]);
  });

  it("falls back on the text rule when the pieces were not recorded, and shows no mark when no line was split", () => {
    const shown = presentWorkbookLines(STORED, 1, piecesOf({ wrappedLines: 2 }));
    expect(shown[4]).toBe("Row 6 (continued): bbbb |");
    expect(shown[5]).toBe("Row 6 (continued): cccc |");
    // By the text rule, a line after a note that is no sheet line is a piece too, of no row.
    expect(shown[9]).toBe("more of the note");
    expect(presentWorkbookLines(STORED, 1, piecesOf({ wrappedLines: 0 }))).toEqual(STORED);
  });

  it("marks a piece at the start of a range with the row given for the line before it", () => {
    const pieces = piecesOf({ wrappedLines: 2, lineSplits: [5, 6] });
    expect(presentWorkbookLines(STORED.slice(4, 7), 5, pieces, 6)).toEqual(["Row 6 (continued): bbbb |", "Row 6 (continued): cccc |", "Row 7 (hidden): | West | x |"]);
    // Without it, the piece is shown as stored.
    expect(presentWorkbookLines(STORED.slice(4, 5), 5, pieces)).toEqual(["bbbb |"]);
  });

  it("takes the mark off again", () => {
    expect(withoutContinuedMark(`${continuedMark(6)}bbbb |`)).toBe("bbbb |");
    expect(withoutContinuedMark("Row 6: | East |")).toBe("Row 6: | East |");
  });
});

const numbered = (lines: string[], from: number) => lines.map((text, index) => `${from + index}| ${text}`).join("\n");

/** What the stand-in of a later question says. */
const LATER_NOTE = "This result was shown to you in an earlier question, in a form that is no longer sent. Call the tool again if you need it.";

describe("needsStandIn (stored rounds of an earlier version)", () => {
  it("is true for a stored read, passages and an overview of a workbook with \"N|\", and the stand-in names the document and its lines", () => {
    const read = { document: "budget.xlsx", lines: "3-7", total_lines: 13, text: numbered(STORED.slice(2, 7), 3), next_start_line: 8 };
    expect(needsStandIn(read, { name: "read_document" })).toBe(true);
    expect(storedStandIn(read)).toEqual({ document: "budget.xlsx", dropped: true, lines: "3-7", total_lines: 13, note: LATER_NOTE });
    const search = { document: "budget.xlsx", mode: "keywords", passages: [{ lines: "1-3", score: 2, text: numbered(STORED.slice(0, 3), 1) }] };
    expect(needsStandIn(search, { name: "search_document" })).toBe(true);
    const overview = { document: "budget.xlsx", format: "xlsx", lines: 13, pages: 2, first_lines: numbered(STORED.slice(0, 3), 1), last_lines: "", outline: ["L1 Sheet 1: Sales", "L12 Sheet 2: 2"] };
    expect(needsStandIn(overview, { name: "get_document_overview" })).toBe(true);
    // An overview's `lines` is a count, not a range: its stand-in names the document only.
    expect(storedStandIn(overview)).toEqual({ document: "budget.xlsx", dropped: true, note: LATER_NOTE });
  });

  it("is true for a workbook's overview whose outline has line numbers, and false for another file's", () => {
    const overview = { document: "budget.xlsx", format: "xlsx", lines: 13, pages: 2, first_lines: "", last_lines: "", outline: ["L1 Sheet 1: Sales", "L12 Sheet 2: 2"] };
    expect(needsStandIn(overview, { name: "get_document_overview" })).toBe(true);
    // As this version writes a workbook's overview.
    expect(needsStandIn({ ...overview, first_lines: STORED.slice(0, 3).join("\n"), outline: ["Sheet 1: Sales", "Sheet 2: 2"] }, { name: "get_document_overview" })).toBe(false);
    // A Markdown file with such headings: its overview says its format, and is left as it is.
    const guide = { document: "guide.md", format: "markdown", lines: 7, first_lines: "1| # Guide\n2| \n3| ## Sheet 1: Inputs", last_lines: "", outline: ["L1 Guide", "L3 Sheet 1: Inputs"] };
    expect(needsStandIn(guide, { name: "get_document_overview" })).toBe(false);
  });

  it("is true for a sheet's aggregate with a cite of lines and no `sheet`, and false for this version's and for a CSV file's", () => {
    const aggregate = { document: "budget.xlsx", table: "Sheet 1: East", header_line: 0, rows_matched: 2, groups: [{ "sum:B": 3, rows: 2, lines: [3, 4] }], cite: "Cite the lines listed in your answer, like (budget.xlsx L3, L4)." };
    expect(needsStandIn(aggregate, { name: "aggregate_table" })).toBe(true);
    // Its name says nothing: the result itself does.
    expect(needsStandIn({ ...aggregate, document: "Budget Q3" }, { name: "aggregate_table" })).toBe(true);
    // This version: the sheet next to the table, whatever the cite names (a file named "L5.xlsx" among them).
    expect(needsStandIn({ ...aggregate, sheet: "East" }, { name: "aggregate_table" })).toBe(false);
    expect(needsStandIn({ ...aggregate, document: "L5.xlsx", sheet: "East", cite: "Cite the rows in your answer by sheet and Row number, like (L5.xlsx, East, Row 1, Row 2)." }, { name: "aggregate_table" })).toBe(false);
    // A CSV file and a `| cell |` table: no sheet.
    expect(needsStandIn({ ...aggregate, document: "data.csv", table: "the CSV file", cite: "Cite the lines listed in your answer, like (data.csv L3, L4)." }, { name: "aggregate_table" })).toBe(false);
    expect(needsStandIn({ ...aggregate, document: "report.pdf", table: "table 1 of 2" }, { name: "aggregate_table" })).toBe(false);
    // An old aggregate of a searched workbook had no cite: nothing in it is shown otherwise now.
    const { cite: _cite, ...noCite } = aggregate;
    expect(needsStandIn(noCite, { name: "aggregate_table" })).toBe(false);
  });

  it("is false for other files, errors, stand-ins, exact hits, whole-file reads and this version's rows", () => {
    const log = { document: "app.log", lines: "5-6", text: "5| a\n6| b" };
    expect(needsStandIn(log, { name: "read_document" })).toBe(false);
    const csv = { document: "data.csv", lines: "1-2", text: "1| Row,Amount\n2| Row 7,5" };
    expect(needsStandIn(csv, { name: "read_document" })).toBe(false);
    const notes = { document: "notes", lines: "1-2", text: "1| Row two of the plan\n2| done" };
    expect(needsStandIn(notes, { name: "read_document" })).toBe(false);
    const error = { error: "start_line 400 is past the end of the file, which has 13 lines." };
    expect(needsStandIn(error, { name: "read_document" })).toBe(false);
    const dropped = { document: "budget.xlsx", dropped: true, lines: "3-4", text: numbered(STORED.slice(2, 4), 3) };
    expect(needsStandIn(dropped, { name: "read_document" })).toBe(false);
    const hits = { document: "budget.xlsx", mode: "exact", total_matching_lines: 1, matches: [{ line: 4, section: "Sheet 1: Sales", text: "Row 6: | East | aaaa" }] };
    expect(needsStandIn(hits, { name: "search_document" })).toBe(false);
    const whole = { document: "budget.xlsx", answer: "Rows 1-6 (L3).\n3| Row 1: | Region | Notes |" };
    expect(needsStandIn(whole, { name: "analyze_whole_document" })).toBe(false);
    const rows = { document: "budget.xlsx", lines: "3-7", total_lines: 13, text: presentWorkbookLines(STORED.slice(2, 7), 3, piecesOf({ wrappedLines: 2, lineSplits: [5, 6] })).join("\n") };
    expect(rows.text).toContain("Row 6 (continued): bbbb |");
    expect(needsStandIn(rows, { name: "read_document" })).toBe(false);
  });

  it("knows a workbook with no file name by its numbered lines", () => {
    const read = { lines: "1-2", text: numbered(STORED.slice(0, 2), 1) };
    expect(needsStandIn(read, { name: "read_document" })).toBe(true);
    expect(storedStandIn(read)).toEqual({ dropped: true, lines: "1-2", note: LATER_NOTE });
  });

  it("is true wherever the numbered lines are, but in a note: lines that do not run on, a field of its own, a tool it does not know", () => {
    expect(needsStandIn({ document: "budget.xlsx", lines: "3-4", text: "3| Row 1: | a |\n9| Row 2: | b |" }, { name: "read_document" })).toBe(true);
    expect(needsStandIn({ document: "budget.xlsx", lines: "3-4", rows_text: numbered(STORED.slice(2, 4), 3) }, { name: "read_document" })).toBe(true);
    expect(needsStandIn({ document: "budget.xlsx", text: numbered(STORED.slice(2, 4), 3) }, { name: "my_tool" })).toBe(true);
    expect(needsStandIn({ document: "budget.xlsx", lines: "3-4", text: numbered(STORED.slice(2, 4), 3) }, { name: "read_document" })).toBe(true);
    // A note is the library's own words, and is not looked at.
    expect(needsStandIn({ document: "budget.xlsx", lines: "3-4", text: "Row 1: | a |", continued_note: "Lines are written like this:\n3| Row 1: | a |" }, { name: "read_document" })).toBe(false);
  });
});
