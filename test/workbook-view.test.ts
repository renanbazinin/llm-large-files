// How a workbook's lines are shown without "N|" (CIT-11, unit u2, decisions 57, 58, 62): one shown
// line per stored line, a piece of a split row marked "Row R (continued): ", and stored rounds of
// 0.99.15 shown again the same way, or replaced by their stand-in when their shape is not known.
import { describe, expect, it } from "vitest";
import { continuedMark, needsStandIn, piecesOf, presentWorkbookLines, rePresentStoredResult, withoutContinuedMark } from "../src/workbook-view.js";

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

describe("rePresentStoredResult (OLD-ROUNDS)", () => {
  it("shows a stored read, passages and an overview of a workbook without \"N|\", content kept", () => {
    const read = { document: "budget.xlsx", lines: "3-7", total_lines: 13, text: numbered(STORED.slice(2, 7), 3), next_start_line: 8 };
    const shown = rePresentStoredResult(read, { name: "read_document" });
    expect(shown).toEqual({ ...read, text: ["Row 1: | Region | Notes |", "Row 6: | East | aaaa", "Row 6 (continued): bbbb |", "Row 6 (continued): cccc |", "Row 7 (hidden): | West | x |"].join("\n") });
    const search = { document: "budget.xlsx", mode: "keywords", passages: [{ lines: "1-3", score: 2, text: numbered(STORED.slice(0, 3), 1) }] };
    expect(rePresentStoredResult(search, { name: "search_document" })).toEqual({ ...search, passages: [{ lines: "1-3", score: 2, text: STORED.slice(0, 3).join("\n") }] });
    const overview = { document: "budget.xlsx", format: "xlsx", lines: 13, pages: 2, first_lines: numbered(STORED.slice(0, 3), 1), last_lines: "", outline: ["L1 Sheet 1: Sales", "L12 Sheet 2: 2"] };
    expect(rePresentStoredResult(overview, { name: "get_document_overview" })).toEqual({ ...overview, first_lines: STORED.slice(0, 3).join("\n"), outline: ["Sheet 1: Sales", "Sheet 2: 2"] });
  });

  it("drops an aggregate's \"(file L7)\" cite sentence and keeps everything else", () => {
    const aggregate = { document: "budget.xlsx", rows_matched: 2, groups: [{ key: null, count: 2, lines: [3, 4] }], cite: "Cite the lines listed in your answer, like (budget.xlsx L3, L4)." };
    const { cite: _cite, ...rest } = aggregate;
    expect(rePresentStoredResult(aggregate, { name: "aggregate_table" })).toEqual(rest);
  });

  it("leaves other files, errors, stand-ins, exact hits and whole-file reads as they are", () => {
    const log = { document: "app.log", lines: "5-6", text: "5| a\n6| b" };
    expect(rePresentStoredResult(log, { name: "read_document" })).toBe(log);
    const error = { error: "start_line 400 is past the end of the file, which has 13 lines." };
    expect(rePresentStoredResult(error, { name: "read_document" })).toBe(error);
    const hits = { document: "budget.xlsx", mode: "exact", total_matching_lines: 1, matches: [{ line: 4, section: "Sheet 1: Sales", text: "Row 6: | East | aaaa" }] };
    expect(rePresentStoredResult(hits, { name: "search_document" })).toBe(hits);
    const whole = { document: "budget.xlsx", answer: "Rows 1-6 (L3)." };
    expect(rePresentStoredResult(whole, { name: "analyze_whole_document" })).toBe(whole);
  });

  it("knows a workbook with no file name by its numbered lines", () => {
    const read = { lines: "1-2", text: numbered(STORED.slice(0, 2), 1) };
    expect(rePresentStoredResult(read, { name: "read_document" })).toEqual({ ...read, text: STORED.slice(0, 2).join("\n") });
  });

  it("calls for a stand-in when numbered lines are left in a shape it does not know", () => {
    // Lines that do not run on, numbered text in a field of its own, a tool it does not know.
    const broken = { document: "budget.xlsx", lines: "3-4", text: "3| Row 1: | a |\n9| Row 2: | b |" };
    expect(rePresentStoredResult(broken, { name: "read_document" })).toBe("unknown");
    expect(needsStandIn({ document: "budget.xlsx", lines: "3-4", rows_text: numbered(STORED.slice(2, 4), 3) }, { name: "read_document" })).toBe(true);
    expect(needsStandIn({ document: "budget.xlsx", text: numbered(STORED.slice(2, 4), 3) }, { name: "my_tool" })).toBe(true);
    expect(needsStandIn({ document: "budget.xlsx", lines: "3-4", text: numbered(STORED.slice(2, 4), 3) }, { name: "read_document" })).toBe(false);
  });
});
