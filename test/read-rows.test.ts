// read_document on a workbook with u2 on (CIT-11, decision 60): rows shown without "N|", a sheet
// and rows to read by, which win over start_line and end_line, errors in rows, and the arguments
// declared only when a workbook is in the question (decision 59). Sheet names are text of the
// document: an error that lists them gives events only a count (principle 9).
import { describe, expect, it } from "vitest";
import { askStream, createLargeFiles, MemoryDocumentStore, type AskEvent, type ToolOptions } from "llm-large-files";
import { writeSseEvents } from "llm-large-files/node";
import { toolResultSummary } from "../src/tools.js";
import { ALL_UNITS_OFF, UNITS } from "../src/units.js";
import { calls, fakeModel, says, utf8 } from "./fake-model.js";
import { fakeResponse } from "./privacy-fixtures.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const workbook = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book(SALES_BOOK) });
  const log = await files.ingest({ id: "log-1", name: "app.log", bytes: utf8(Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n")) });
  return { files, workbook, log, tools: files.tools([workbook, log]) };
}

const piece = (text: unknown) => String(text).split("\n");

describe("read_document on a workbook, rows shown as stored", () => {
  it("shows the lines of a line range without \"N|\", and the piece of a split row with its row", async () => {
    const { workbook, tools } = await library();
    const result = await tools.execute("read_document", { document_id: workbook.id, start_line: 6, end_line: 9 });
    expect(result).toMatchObject({ document: "sales.xlsx", lines: "6-9", total_lines: 21, next_start_line: 10 });
    const lines = piece(result.text);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("Row 5: | North | 300 |");
    expect(lines[1]).toMatch(/^Row 6: \| South \| 50 \| long x+$/);
    expect(lines[2]).toMatch(/^Row 6 \(continued\): x+ end \|$/);
    expect(lines[3]).toBe("Row 7 (hidden): | Hidden | 7 |");
    expect(result).not.toHaveProperty("next_start_row");
  });

  it("marks a piece at the start of the range with the row of the line above it", async () => {
    const { workbook, tools } = await library();
    const result = await tools.execute("read_document", { document_id: workbook.id, start_line: 8, end_line: 8 });
    expect(piece(result.text)[0]).toMatch(/^Row 6 \(continued\): x+ end \|$/);
  });

  it("keeps \"N|\" with u2 off, and for every other file", async () => {
    const { files, workbook, log, tools } = await library();
    const off = files.tools([workbook], { [UNITS]: { ...ALL_UNITS_OFF } } as ToolOptions);
    expect(await off.execute("read_document", { document_id: workbook.id, start_line: 5, end_line: 6 })).toMatchObject({ text: "5| Row 3: | West | 900 |\n6| Row 5: | North | 300 |" });
    expect(await tools.execute("read_document", { document_id: log.id, start_line: 1, end_line: 2 })).toMatchObject({ text: "1| line 1\n2| line 2" });
  });
});

describe("read_document with sheet, start_row and end_row", () => {
  it("reads a sheet's rows; start_line and end_line sent too are not used, and the result says so", async () => {
    const { workbook, tools } = await library();
    const result = await tools.execute("read_document", { document_id: workbook.id, sheet: "Sales", start_row: 2, end_row: 3, start_line: 1, end_line: 20 });
    expect(result).toEqual({
      document: "sales.xlsx",
      lines: "4-5",
      // u3: the sheet the read starts in, and the header row above it.
      section: "Sheet 1: Sales",
      total_lines: 21,
      table_headers: [{ line: 3, text: "Row 1: | Region | Amount | Notes |" }],
      text: "Row 2: | East | 1200 |\nRow 3: | West | 900 |",
      next_start_line: 6,
      next_start_row: 5,
      arguments_note: "start_line and end_line were not used: sheet, start_row and end_row say what is read.",
    });
  });

  it("reads a sheet from its heading when only the sheet is given, up to the end of the sheet", async () => {
    const { workbook, tools } = await library();
    const result = await tools.execute("read_document", { document_id: workbook.id, sheet: "East" });
    expect(result).toEqual({ document: "sales.xlsx", lines: "12-15", section: "Sheet 2: East", total_lines: 21, text: "## Sheet 2: East\nColumns: | A | B |\nRow 1: | a | 1 |\nRow 2: | b | 2 |", next_start_line: 16, note: "End of the sheet." });
  });

  it("starts a missing row at the next row there is", async () => {
    const { workbook, tools } = await library();
    const result = await tools.execute("read_document", { document_id: workbook.id, sheet: 1, start_row: 4, end_row: 5 });
    expect(result).toMatchObject({ lines: "6-6", text: "Row 5: | North | 300 |", next_start_row: 6 });
  });

  it("reads a hidden row, and a split row with its piece", async () => {
    const { workbook, tools } = await library();
    expect(await tools.execute("read_document", { document_id: workbook.id, sheet: "Sales", start_row: 7, end_row: 7 })).toMatchObject({ lines: "9-9", text: "Row 7 (hidden): | Hidden | 7 |", next_start_row: 8 });
    const split = await tools.execute("read_document", { document_id: workbook.id, sheet: "Sales", start_row: 6, end_row: 6 });
    expect(split).toMatchObject({ lines: "7-8", next_start_row: 7 });
    expect(piece(split.text)[1]).toMatch(/^Row 6 \(continued\): x+ end \|$/);
  });

  it("reads the sheet named \"2\" for sheet \"2\", not the second sheet", async () => {
    const { workbook, tools } = await library();
    expect(await tools.execute("read_document", { document_id: workbook.id, sheet: "2", start_row: 2 })).toMatchObject({ lines: "20-21", text: "Row 2: | two | 22 |\nRow 3: | three | 33 |", note: "End of file." });
  });

  it("refuses a start_row past the last row of the sheet, in rows", async () => {
    const { workbook, tools } = await library();
    expect(await tools.execute("read_document", { document_id: workbook.id, sheet: "East", start_row: 9 })).toEqual({ error: 'start_row 9 is past the last row of sheet "East", whose rows are 1–2.' });
    expect(await tools.execute("read_document", { document_id: workbook.id, sheet: "East", start_row: 2, end_row: 1 })).toEqual({ error: "end_row 1 is before start_row 2." });
  });

  it("refuses start_row without sheet on a workbook of several sheets, listing them to the model only", async () => {
    const { workbook, tools } = await library();
    expect(await tools.execute("read_document", { document_id: workbook.id, start_row: 2 })).toEqual({ error: "start_row needs sheet: this workbook has 3 sheets: 1: Sales, 2: East, 3: 2. Give sheet, by its name or number." });
    // One sheet: it is read.
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const one = await files.ingest({ name: "one.xlsx", bytes: await book([SALES_BOOK[1]!]) });
    expect(await files.tools([one]).execute("read_document", { document_id: one.id, start_row: 2 })).toMatchObject({ lines: "4-4", text: "Row 2: | b | 2 |" });
  });

  it("refuses sheet and rows on a file that is not a workbook", async () => {
    const { log, tools } = await library();
    expect(await tools.execute("read_document", { document_id: log.id, sheet: "Sales", start_row: 2 })).toEqual({ error: "sheet, start_row and end_row read a workbook's rows, and this file is not a workbook. Read it with start_line and end_line." });
  });

  it("reads the line range with u2 off, as 0.99.15 did", async () => {
    const { files, workbook } = await library();
    const off = files.tools([workbook], { [UNITS]: { ...ALL_UNITS_OFF } } as ToolOptions);
    expect(await off.execute("read_document", { document_id: workbook.id, sheet: "East", start_row: 2, start_line: 3, end_line: 3 })).toEqual({ document: "sales.xlsx", lines: "3-3", total_lines: 21, text: "3| Row 1: | Region | Amount | Notes |", next_start_line: 4 });
  });

  it("words a start_line past the end of a workbook in rows", async () => {
    const { workbook, tools } = await library();
    expect(await tools.execute("read_document", { document_id: workbook.id, start_line: 30 })).toEqual({
      error: 'start_line 30 is past the end of the file, which has 21 lines. To read a workbook\'s rows, give sheet and start_row. No sheet has a Row 30. Its sheets: sheet "Sales", rows 1–8; sheet "East", rows 1–2; sheet "2", rows 1–3.',
    });
    expect(await tools.execute("read_document", { document_id: workbook.id, start_line: 22 })).toMatchObject({ error: expect.stringContaining("No sheet has a Row 22.") });
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const meta = await files.ingest({ name: "two.xlsx", bytes: await book([{ name: "East", rows: [[1, ["a"]], [30, ["b"]]] }, { name: "West", rows: [[30, ["c"]]] }]) });
    expect((await files.tools([meta]).execute("read_document", { document_id: meta.id, start_line: 30 })).error).toBe(`start_line 30 is past the end of the file, which has ${meta.lines} lines. To read a workbook's rows, give sheet and start_row. Row 30 is in sheet "East", and in sheet "West". Its sheets: sheet "East", rows 1–30; sheet "West", row 30.`);
  });

  it("is not pointed to an earlier read of other lines, and is pointed to the same rows read again", async () => {
    const { files, workbook } = await library();
    const read = (id: string, args: Record<string, unknown>) => ({ id, name: "read_document", args: { document_id: workbook.id, ...args } });
    const model = fakeModel([calls([read("c1", { start_line: 1, end_line: 21 })]), calls([read("c2", { sheet: "2", start_row: 2 }), read("c3", { start_line: 1, end_line: 3 })]), says("Done.")]);
    await askStream({ files, model, documentIds: [workbook.id], messages: [{ role: "user", text: "Rows?" }] }).result;
    const answers = model.requests.at(-1)!.messages.flatMap((message) => (message.role === "tools" ? message.answers.map((answer) => answer.result) : []));
    // The sheet "2" read runs: the earlier read of lines 1-21 is not taken as what it would return.
    expect(answers[1]).toMatchObject({ lines: "20-21", text: "Row 2: | two | 22 |\nRow 3: | three | 33 |" });
    expect(answers[2]).toMatchObject({ lines: "1-3", already_shown: true });
  });
});

describe("the declaration of read_document", () => {
  const properties = (tools: { declarations: Array<{ name: string; parameters: unknown }> }) => {
    const read = tools.declarations.find((declaration) => declaration.name === "read_document")!;
    return read.parameters as { properties: Record<string, unknown>; required: string[] };
  };

  it("has sheet, start_row and end_row, and no required start_line, only when a workbook is in the question", async () => {
    const { files, workbook, log, tools } = await library();
    expect(Object.keys(properties(tools).properties)).toEqual(["document_id", "start_line", "end_line", "sheet", "start_row", "end_row"]);
    expect(properties(tools).required).toEqual(["document_id"]);
    const plain = files.tools([log]);
    expect(Object.keys(properties(plain).properties)).toEqual(["document_id", "start_line", "end_line"]);
    expect(properties(plain).required).toEqual(["document_id", "start_line"]);
    const off = files.tools([workbook], { [UNITS]: { ...ALL_UNITS_OFF } } as ToolOptions);
    expect(properties(off)).toEqual(properties(plain));
    // Declared by name too (`declare`), as askWithFiles does.
    expect(Object.keys(properties(files.tools([workbook], { declare: ["search_document", "read_document"] })).properties)).toContain("start_row");
  });
});

describe("read_document's errors that name sheets, in events", () => {
  it("gives events, steps and SSE only a count of the sheets; the model gets their names", async () => {
    const SHEETS = ["QZSHEETA", "QZSHEETB"];
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ name: "book.xlsx", bytes: await book([{ name: SHEETS[0]!, rows: [[1, ["a", 1]], [2, ["b", 2]]] }, { name: SHEETS[1]!, rows: [[1, ["c", 3]]] }]) });
    const model = fakeModel([calls([
      { id: "c1", name: "read_document", args: { document_id: meta.id, start_row: 2 } },
      // By number: a name the model passes is its own argument, which tool.start shows as it shows a query.
      { id: "c2", name: "read_document", args: { document_id: meta.id, sheet: 1, start_row: 9 } },
      { id: "c3", name: "read_document", args: { document_id: meta.id, sheet: "nope", start_row: 1 } },
    ]), says("Row 2 is b.")]);
    const events: AskEvent[] = [];
    const stream = askStream({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Row 2?" }], onEvent: (event) => events.push(event) });
    const response = fakeResponse();
    await writeSseEvents(response, stream, { heartbeatMs: 0 });
    const result = await stream.result;
    const sent = JSON.stringify(model.requests.at(-1)!.messages.filter((message) => message.role === "tools"));
    expect(sent).toContain("1: QZSHEETA, 2: QZSHEETB");
    expect(sent).toContain('past the last row of sheet \\"QZSHEETA\\"');
    for (const name of SHEETS) {
      expect(JSON.stringify(events), name).not.toContain(name);
      expect(response.body(), name).not.toContain(name);
      expect(JSON.stringify(result.steps), name).not.toContain(name);
    }
    const ends = events.filter((event): event is Extract<AskEvent, { type: "tool.end" }> => event.type === "tool.end");
    expect(ends.map((end) => end.error)).toEqual([
      "start_row needs sheet: this workbook has 2 sheets.",
      "start_row 9 is past the last row of the sheet.",
      "No such sheet in this workbook, which has 2 sheets.",
    ]);
    expect(result.steps[0]).toBe("Read book.xlsx rows 2 — failed: start_row needs sheet: this workbook has 2 sheets.");
  });
});

describe("the step of a read by rows (review F50 of 0.99.16)", () => {
  const stepOf = async (args: Record<string, unknown>) => {
    const { workbook, tools } = await library();
    const call = { document_id: workbook.id, ...args };
    const result = await tools.execute("read_document", call);
    const label = tools.describe!("read_document", call);
    return { result, step: label + toolResultSummary(label, result) };
  };

  it("an uncut read with sheet, start_row and end_row says no stored lines", async () => {
    const { result, step } = await stepOf({ sheet: "Sales", start_row: 2, end_row: 3 });
    expect(result).toMatchObject({ lines: "4-5", text: "Row 2: | East | 1200 |\nRow 3: | West | 900 |" });
    expect(step).toBe("Read sales.xlsx rows 2-3");
  });

  it("a read of a sheet from its heading says no stored lines", async () => {
    const { step } = await stepOf({ sheet: "East" });
    expect(step).toBe("Read sales.xlsx a sheet");
  });

  it("a read by lines still says the lines it got when they are not those asked", async () => {
    const { step } = await stepOf({ start_line: 1, end_line: 900 });
    expect(step).toBe("Read sales.xlsx lines 1-600 — got 1-21");
  });
});
