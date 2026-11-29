// A workbook as the model sees it with u2 on (CIT-11, decisions 57-59, 64): sent whole, on its
// card, in keyword passages and in the overview, its rows without "N|", its sheets counted as
// sheets; the reading words name rows only when a workbook is in the question. With u2 off, every
// byte is 0.99.15's.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type PrepareOptions, type ToolOptions } from "llm-large-files";
import { stubResultFor } from "../src/evidence.js";
import { ALL_UNITS_OFF, ALL_UNITS_ON, UNITS } from "../src/units.js";
import { utf8 } from "./fake-model.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";

const OFF = { [UNITS]: { ...ALL_UNITS_OFF } };

async function library(inlineTokens: number) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens } });
  const workbook = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book(SALES_BOOK) });
  const log = await files.ingest({ id: "log-1", name: "app.log", bytes: utf8(Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n")) });
  return { files, workbook, log };
}

describe("a workbook sent whole", () => {
  it("has its sheets in its frame and its rows without \"N|\", a piece of a split row marked", async () => {
    const { files, workbook } = await library(100_000);
    const prepared = await files.prepare([workbook.id], { tokens: 0, bytes: 0 }, { numberInline: true, inlineTables: "tools" });
    const block = prepared.blocks.get(workbook.id)!;
    expect(block.split("\n")[0]).toMatch(/^--- Attached file \[mark [0-9a-f]{8}\]: "sales\.xlsx" \(xlsx, 3 sheets; document_id sales; it ends only at the line with mark [0-9a-f]{8}\) ---$/);
    const lines = block.split("\n").slice(1, -1);
    expect(lines).toHaveLength(21);
    expect(lines.slice(0, 3)).toEqual(["## Sheet 1: Sales", "Columns: | A | B | C |", "Row 1: | Region | Amount | Notes |"]);
    expect(lines[7]).toMatch(/^Row 6 \(continued\): x+ end \|$/);
    expect(lines.some((line) => /^\d+\| /.test(line))).toBe(false);
  });

  it("is numbered, with its lines in its frame, with u2 off; other files are numbered with u2 on", async () => {
    const { files, workbook, log } = await library(100_000);
    const off = await files.prepare([workbook.id], { tokens: 0, bytes: 0 }, { numberInline: true, inlineTables: "tools", ...OFF } as PrepareOptions);
    const block = off.blocks.get(workbook.id)!;
    expect(block).toContain("(xlsx, 21 lines; document_id sales;");
    expect(block.split("\n")[1]).toBe("1| ## Sheet 1: Sales");
    const on = await files.prepare([log.id], { tokens: 0, bytes: 0 }, { numberInline: true });
    expect(on.blocks.get(log.id)!.split("\n")[1]).toBe("1| line 1");
  });
});

describe("a workbook's card", () => {
  it("counts its sheets, reads rows, and shows its first lines and outline without line numbers", async () => {
    const { files, workbook, log } = await library(10);
    const prepared = await files.prepare([workbook.id, log.id], { tokens: 0, bytes: 0 }, { numberInline: true });
    const card = prepared.blocks.get(workbook.id)!.split("\n");
    expect(card[2]).toMatch(/^xlsx · \d+ KB · 3 sheets · about \S+ tokens$/);
    expect(card[3]).toBe("This file is NOT in your context. Use the document tools to search it, read the rows of a sheet, or analyze all of it.");
    expect(card).toContain("  Sheet 1: Sales");
    expect(card).toContain("  ## Sheet 1: Sales");
    expect(card.some((line) => /^ {2}\d+\| /.test(line) || /^ {2}L\d+ /.test(line))).toBe(false);
    expect(card.some((line) => /^ {2}Row 6 \(continued\): x+/.test(line))).toBe(true);
    // The log's card keeps its lines, and the guide's read line names rows: a workbook is searched.
    expect(prepared.blocks.get(log.id)).toContain("  1| line 1");
    expect(prepared.blocks.get(log.id)).toContain("read line ranges");
    expect(prepared.instruction).toContain("- read_document reads a line range, or the rows of a workbook's sheet (sheet, start_row). Read around search hits before you rely on them.");
  });

  it("is 0.99.15's with u2 off, and the read line is 0.99.15's when no workbook is searched", async () => {
    const { files, workbook, log } = await library(10);
    const off = await files.prepare([workbook.id], { tokens: 0, bytes: 0 }, { numberInline: true, ...OFF } as PrepareOptions);
    const card = off.blocks.get(workbook.id)!.split("\n");
    expect(card[2]).toMatch(/^xlsx · \d+ KB · 21 lines · 3 pages · about/);
    expect(card[3]).toBe("This file is NOT in your context. Use the document tools to search it, read line ranges, or analyze all of it.");
    expect(card).toContain("  L1 Sheet 1: Sales");
    expect(card).toContain("  1| ## Sheet 1: Sales");
    expect(off.instruction).toContain("- read_document reads a line range. Read around search hits before you rely on them.");
    const logOnly = await files.prepare([log.id], { tokens: 0, bytes: 0 }, { numberInline: true });
    expect(logOnly.instruction).toContain("- read_document reads a line range. Read around search hits before you rely on them.");
  });
});

describe("a workbook's passages and overview", () => {
  it("shows passages without \"N|\"", async () => {
    const { files, workbook } = await library(10);
    const result = await files.tools([workbook]).execute("search_document", { document_id: workbook.id, query: "two three", mode: "keywords" });
    const passages = result.passages as Array<{ lines: string; text: string }>;
    expect(passages.length).toBeGreaterThan(0);
    for (const passage of passages) {
      const [from, to] = passage.lines.split("-").map(Number);
      expect(passage.text.split("\n")).toHaveLength(to! - from! + 1);
      expect(passage.text).not.toMatch(/^\d+\| /m);
    }
    expect(passages.map((passage) => passage.text).join("\n")).toContain("Row 3: | three | 33 |");
    const off = await files.tools([workbook], OFF as ToolOptions).execute("search_document", { document_id: workbook.id, query: "two three", mode: "keywords" });
    expect((off.passages as Array<{ text: string }>)[0]!.text).toMatch(/^\d+\| /);
  });

  it("gives an overview with sheets, its lines without \"N|\" and its outline without line numbers", async () => {
    const { files, workbook } = await library(10);
    const result = await files.tools([workbook]).execute("get_document_overview", { document_id: workbook.id });
    expect(result).toMatchObject({ format: "xlsx", lines: 21, sheets: 3, outline: ["Sheet 1: Sales", "Sheet 2: East", "Sheet 3: 2"] });
    expect(result).not.toHaveProperty("pages");
    expect(String(result.first_lines).split("\n")).toHaveLength(21);
    expect(String(result.first_lines)).not.toMatch(/^\d+\| /m);
    expect(String(result.first_lines).split("\n")[7]).toMatch(/^Row 6 \(continued\): /);
    const off = await files.tools([workbook], OFF as ToolOptions).execute("get_document_overview", { document_id: workbook.id });
    expect(off).toMatchObject({ pages: 3, outline: ["L1 Sheet 1: Sales", "L12 Sheet 2: East", "L17 Sheet 3: 2"] });
    expect(String(off.first_lines).split("\n")[0]).toBe("1| ## Sheet 1: Sales");
  });
});

describe("the stand-in of a workbook's read", () => {
  it("says rows with u2 on, lines with u2 off and for other files", () => {
    const call = { name: "read_document", args: { document_id: "sales", start_line: 4, end_line: 5 } };
    const shown = { document: "sales.xlsx", lines: "4-5", total_lines: 21, text: "Row 2: | East | 1200 |\nRow 3: | West | 900 |" };
    // u3 keeps the rows it showed.
    expect(stubResultFor(call, shown, true, ALL_UNITS_ON)).toEqual({ document: "sales.xlsx", dropped: true, lines: "4-5", rows: "2-3", total_lines: 21, note: "These rows were shown to you earlier and were dropped from the conversation to make room. Read them again with read_document if you need them." });
    expect(stubResultFor(call, shown, true, ALL_UNITS_OFF)!.note).toMatch(/^These lines were shown/);
    expect(stubResultFor(call, { ...shown, text: "4| Row 2: | East | 1200 |\n5| Row 3: | West | 900 |" }, true, ALL_UNITS_ON)!.note).toMatch(/^These lines were shown/);
  });
});
