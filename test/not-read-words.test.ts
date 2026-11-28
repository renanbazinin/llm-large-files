// NOT-READ-WORDS (decision 71, unit u3): a search note says the matches it does not show in the
// user's units (clauses, headings, sheet and rows, rows, pages, slides), from the locators of the
// stored text, and keeps the next call's value as an argument (from_line, to_line). Only the line
// of the last match goes, which `matches` holds. A log's notes, a text's and a JSON file's stay as
// they were: their lines are the file's own. With u3 off, every note is the one of 0.99.15.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type ToolResult } from "../src/index.js";
import { deriveLocatorTables } from "../src/locators.js";
import { placeOfRange } from "../src/not-shown.js";
import { firstAndLastMatches, lastMatches, wholeFileHint } from "../src/search-notes.js";
import { alreadyShown } from "../src/tools.js";
import { serviceLog, utf8 } from "./fake-model.js";
import { contract, deck, diary, metaOf, pdfText, salesWorkbook, toolsOver, U3_OFF, UNITS_ON, withUnitsOption } from "./u3-fixtures.js";

/** A line number in prose: "line 12", "lines 12-14", "(line 12)". The arguments from_line and to_line are not prose. */
const LINE_IN_PROSE = /(?<![_\w])lines? \d/;
const search = (tools: ReturnType<typeof toolsOver>, args: Record<string, unknown>, room?: number) =>
  room ? tools.executeWithFiles("search_document", args, { maxResultCharacters: room }).then((out) => out.result) : tools.execute("search_document", args);

async function ingested(name: string, text: string) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const meta = await files.ingest({ name, bytes: utf8(text) });
  return { files, meta, on: files.tools([meta], withUnitsOption(UNITS_ON)), off: files.tools([meta], withUnitsOption(U3_OFF)) };
}

describe("the note of an exact or regex search that does not show every match", () => {
  it("names the matches in between in clauses under their heading, and keeps from_line", async () => {
    const text = contract(30);
    const { on, off, meta } = await ingested("contract.md", text);
    const args = { document_id: meta.id, query: "fee", mode: "exact", max_results: 3 };
    const result = await search(on, args);
    // Clause k is on line 4 + k: the first 3 are lines 5-7, the last line 34.
    expect(result.note).toBe("4 of the 30 matching lines are shown: the first 3 and the last. The 26 in between (Payments · clauses 4–29) are not shown: search again with from_line 8, or count them with group_by.");
    expect(result.next_from_line).toBe(8);
    expect((result.matches as Array<{ line: number }>).map((match) => match.line)).toEqual([5, 6, 7, 34]);
    expect(String(result.note)).not.toMatch(LINE_IN_PROSE);
    // The words are those of the locators of the stored text, for the lines not shown.
    expect(placeOfRange(deriveLocatorTables({ meta, text }), 8, 33)).toBe("Payments · clauses 4–29");
    // With u3 off: 0.99.15's note.
    expect((await search(off, args)).note).toBe("4 of the 30 matching lines are shown: the first 3 and the last (line 34). To see the ones in between, search again with from_line 8, or count them with group_by.");
  });

  it("names a gap across headings by the headings at its two ends", async () => {
    const text = diary(10);
    const { on, meta } = await ingested("diary.md", text);
    const result = await search(on, { document_id: meta.id, query: "meeting", mode: "exact", max_results: 2 });
    expect(result.note).toBe("3 of the 10 matching lines are shown: the first 2 and the last. The 7 in between (from \"Day 2\" to \"Day 10\") are not shown: search again with from_line 9, or count them with group_by.");
  });

  it("names a workbook's gap by its sheet and rows, a CSV file's by rows, a PDF's by pages and a deck's by slides", async () => {
    const workbook = salesWorkbook(40);
    const xlsx = toolsOver(metaOf("doc_x", "sales.xlsx", "xlsx", workbook, { textVersion: 2 }), workbook);
    expect((await search(xlsx, { document_id: "doc_x", query: "sale", mode: "exact", max_results: 3 })).note)
      .toBe("4 of the 40 matching lines are shown: the first 3 and the last. The 36 in between (Sheet Ledger · rows 5–40) are not shown: search again with from_line 7, or count them with group_by.");

    const csv = ["item,amount", ...Array.from({ length: 40 }, (_, index) => `sale ${index + 1},${index + 1}`)].join("\n");
    const { on: csvTools, meta: csvMeta } = await ingested("sales.csv", csv);
    expect((await search(csvTools, { document_id: csvMeta.id, query: "sale", mode: "exact", max_results: 3 })).note)
      .toBe("4 of the 40 matching lines are shown: the first 3 and the last. The 36 in between (rows 5–40) are not shown: search again with from_line 5, or count them with group_by.");

    const pdf = pdfText(10);
    const pdfTools = toolsOver(metaOf("doc_p", "report.pdf", "pdf", pdf, { pages: 10, textVersion: 2 }), pdf);
    expect((await search(pdfTools, { document_id: "doc_p", query: "total", mode: "exact", max_results: 2 })).note)
      .toBe("3 of the 10 matching lines are shown: the first 2 and the last. The 7 in between (pages 3–10) are not shown: search again with from_line 6, or count them with group_by.");

    const slides = deck(10);
    const pptx = toolsOver(metaOf("doc_d", "deck.pptx", "pptx", slides, { pages: 10 }), slides);
    expect((await search(pptx, { document_id: "doc_d", query: "Revenue", mode: "exact", max_results: 2 })).note)
      .toBe("3 of the 10 matching lines are shown: the first 2 and the last. The 7 in between (slides 3–10) are not shown: search again with from_line 6, or count them with group_by.");
  });

  it("gives only the count when no unit is certain, never a line", async () => {
    const text = Array.from({ length: 30 }, (_, index) => `A paragraph with a fee, number ${index + 1}`).join("\n");
    const tools = toolsOver(metaOf("doc_w", "letter.docx", "docx", text, { textVersion: 2 }), text);
    const result = await search(tools, { document_id: "doc_w", query: "fee", mode: "exact", max_results: 3 });
    expect(result.note).toBe("4 of the 30 matching lines are shown: the first 3 and the last. The 26 in between are not shown: search again with from_line 4, or count them with group_by.");
    // Text a newer extractor wrote: its locators are not known, so neither are the words.
    const newer = toolsOver(metaOf("doc_w", "contract.md", "markdown", contract(30), { textVersion: 99 }), contract(30));
    expect((await search(newer, { document_id: "doc_w", query: "fee", mode: "exact", max_results: 3 })).note).toMatch(/^4 of the 30 matching lines are shown: the first 3 and the last\. The 26 in between are not shown: search again with from_line 8/);
  });

  it("stays as it was for a log, a text and a JSON file, whose lines are the file's own", async () => {
    const log = serviceLog(3_000);
    const { on, off, meta } = await ingested("app.log", log);
    const args = { document_id: meta.id, query: "ERROR", mode: "exact" };
    const expected = "21 of the 30 matching lines are shown: the first 20 and the last (line 2910). To see the ones in between, search again with from_line 1941, or count them with group_by.";
    expect((await search(on, args)).note).toBe(expected);
    expect((await search(off, args)).note).toBe(expected);
    const text = Array.from({ length: 30 }, (_, index) => `fee ${index + 1}`).join("\n");
    for (const format of ["text", "json"] as const) {
      const tools = toolsOver(metaOf("doc_t", `notes.${format}`, format, text), text);
      expect((await search(tools, { document_id: "doc_t", query: "fee", mode: "exact", max_results: 3 })).note).toContain("the last (line 30)");
    }
  });

  it("keeps \"Showing \" when it is cut to its room, so that a call made later is run, not pointed back to", async () => {
    const text = contract(30);
    const { on, off, meta } = await ingested("contract.md", text);
    const args = { document_id: meta.id, query: "fee", mode: "exact", max_results: 20, context_lines: 3 };
    const cut = await search(on, args, 2_500);
    expect(JSON.stringify(cut).length).toBeLessThanOrEqual(2_500);
    const note = String(cut.note);
    expect(note).toMatch(/^Showing \d+ of the 30 matching lines to stay within the size limit: the first \d+ and the last\. The \d+ in between \(Payments · clauses \d+–29\) are not shown: search again with from_line \d+, or count them with group_by\.$/);
    expect(note).not.toMatch(LINE_IN_PROSE);
    expect(alreadyShown({ name: "search_document", args }, { call: { name: "search_document", args }, result: cut })).toBeUndefined();
    expect(String((await search(off, args, 2_500)).note)).toMatch(/the last \(line 34\)\. To see the ones in between/);
  });

  it("says the last match alone without its line when only it fits", () => {
    const last = { line: 34, text: "30. Clause 30 sets a fee." };
    const places = () => "Payments · clauses 4–29";
    // The room where the shorter note is the one that fits.
    const notes = (withPlaces: boolean) => Array.from({ length: 200 }, (_, index) => 150 + index)
      .map((room) => firstAndLastMatches({ document: "contract.md" }, [{ line: 5, text: "x".repeat(400) }], last, 30, room, withPlaces ? places : undefined).note);
    expect(notes(true)).toContain("Showing 1 of the 30 matching lines: the last. Narrow the search.");
    expect(notes(true).filter((note) => typeof note === "string" && note.includes("(line"))).toEqual([]);
    expect(notes(false)).toContain("Showing 1 of the 30 matching lines: the last (line 34). Narrow the search.");
  });
});

describe("the note of a search with order \"last\"", () => {
  it("names where the first match is, and gives its line as a field", async () => {
    const text = contract(30);
    const { on, off, meta } = await ingested("contract.md", text);
    const args = { document_id: meta.id, query: "fee", mode: "exact", max_results: 3, order: "last" };
    const result = await search(on, args);
    expect(result.note).toBe("These are the last 3 of the 30 matching lines, in the order of the file. The first match is at Payments · clause 1.");
    expect(result.first_match_line).toBe(5);
    expect(Object.keys(result)).toEqual(["document", "mode", "total_matching_lines", "order", "note", "first_match_line", "matches"]);
    const old = await search(off, args);
    expect(old.note).toBe("These are the last 3 of the 30 matching lines, in the order of the file: the last match is on line 34, and the first on line 5.");
    expect(old.first_match_line).toBeUndefined();
  });

  it("keeps \"The scan stopped early\" and to_line when the scan stopped early", () => {
    const shown = [{ line: 20, text: "a" }, { line: 22, text: "b" }];
    const places = (from: number, to: number) => (from === 23 && to === 40 ? "Payments · clauses 19–36" : undefined);
    const stopped = lastMatches({ document: "contract.md" }, undefined, shown, 2, 10_000, { end: 40, toLine: 40 }, places);
    expect(stopped.note).toBe("The scan stopped early; the total is a lower bound. These are the last 2 matching lines it found, in the order of the file. There may be later ones (Payments · clauses 19–36): search again with from_line 23 and to_line 40.");
    const unknown = lastMatches({ document: "contract.md" }, undefined, shown, 2, 10_000, { end: 40 }, () => undefined);
    expect(unknown.note).toBe("The scan stopped early; the total is a lower bound. These are the last 2 matching lines it found, in the order of the file. There may be later ones: search again with from_line 23.");
    expect(lastMatches({ document: "contract.md" }, undefined, shown, 2, 10_000, { end: 40, toLine: 40 }).note).toBe("The scan stopped early; the total is a lower bound. These are the last 2 matching lines it found, in the order of the file. There may be later ones, after line 22: search again with from_line 23 and to_line 40.");
  });
});

describe("the hint of a read cut short of its range", () => {
  it("does not name the file's lines", () => {
    expect(wholeFileHint(1_348, 1, 16, false, true)).toBe("Only 16 lines fit here. To read the whole file for a task that needs all of it, such as a full summary or a timeline, use analyze_whole_document.");
    expect(wholeFileHint(1_348, 40, 0, true, true)).toBe("Not even one line fits here: the text of the first line asked for is cut. To read the whole file for a task that needs all of it, such as a full summary or a timeline, use analyze_whole_document.");
    expect(wholeFileHint(1_348, 1, 16, false)).toBe("Only 16 lines fit here. To read all 1,348 lines for a task that needs all of them, such as a full summary or a timeline, use analyze_whole_document.");
    expect(wholeFileHint(1_348, 1, 16, false, true)).not.toMatch(/1,348/);
  });
});

describe("the not-read words of every note u3 changes", () => {
  it("name no line in prose: only from_line and to_line, the next call's arguments", async () => {
    const text = contract(60);
    const { on, meta } = await ingested("contract.md", text);
    const notes: string[] = [];
    for (const [args, room] of [
      [{ query: "fee", mode: "exact", max_results: 5 }, undefined],
      [{ query: "fee", mode: "regex", max_results: 1 }, undefined],
      [{ query: "fee", mode: "exact", max_results: 30, context_lines: 2 }, 3_000],
      [{ query: "fee", mode: "exact", max_results: 4, order: "last" }, undefined],
      [{ query: "fee", mode: "exact", max_results: 30, order: "last", context_lines: 2 }, 3_000],
    ] as const) {
      const result: ToolResult = await search(on, { document_id: meta.id, ...args }, room);
      if (typeof result.note === "string") notes.push(result.note);
    }
    expect(notes).toHaveLength(5);
    for (const note of notes) expect(note).not.toMatch(LINE_IN_PROSE);
  });
});
