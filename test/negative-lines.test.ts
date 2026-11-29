// OQ-2 (decision 12; E26-E28, 0.99.17): a negative line counts from the end. Line -k is line
// total - k + 1, for start_line and end_line; with a negative start, end_line defaults to the last
// line (at most 600 lines); the call key, the same-turn twin check and the pointer read negatives
// against the total. A workbook's start_row and end_row do the same per sheet, in Excel row
// numbers, in decision 60's result shape. Not switched (a decided fix). The declaration does not
// change; the refusal of a start past the end tells it, under u8 (E27).
//
// On 0.99.15 (probes/load/negative-start.mjs): start_line -50 read lines 1-200; -50, -1 read line 1;
// and in one turn with a read of 1-200, the -50 call was not run ("the same call").
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type ToolOptions } from "llm-large-files";
import { alreadyShown, toolCallKey } from "../src/tools.js";
import { requestedLines } from "../src/read-tool.js";
import { ALL_UNITS_ON, UNITS, UNITS_0_99_16 } from "../src/units.js";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";

async function thousand() {
  // Room for 600 lines in one result.
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000, toolResultCharacters: 100_000 } });
  const meta = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(1_000)) });
  return { files, meta, tools: files.tools([meta]) };
}

const span = (result: Record<string, unknown>) => `${String(result.lines)} of ${String(result.total_lines)}`;

describe("a negative start_line", () => {
  it("reads lines 951-1000 of 1,000 for -50, and the same for -50, -1", async () => {
    const { meta, tools } = await thousand();
    const last = await tools.execute("read_document", { document_id: meta.id, start_line: -50 });
    expect(span(last)).toBe("951-1000 of 1000");
    expect(last.note).toBe("End of file.");
    expect(String(last.text).split("\n")[0]).toMatch(/^951\| /);
    expect(span(await tools.execute("read_document", { document_id: meta.id, start_line: -50, end_line: -1 }))).toBe("951-1000 of 1000");
    // As text too, as the tool reads a number sent as text.
    expect(span(await tools.execute("read_document", { document_id: meta.id, start_line: "-50" }))).toBe("951-1000 of 1000");
  });

  it("clamps to line 1, reads at most 600 lines, and leaves 0 and positive lines as they were", async () => {
    const { meta, tools } = await thousand();
    expect(span(await tools.execute("read_document", { document_id: meta.id, start_line: -5_000 }))).toBe("1-600 of 1000");
    const far = await tools.execute("read_document", { document_id: meta.id, start_line: -700 });
    expect(span(far)).toBe("301-900 of 1000");
    expect(far.next_start_line).toBe(901);
    expect(span(await tools.execute("read_document", { document_id: meta.id, start_line: 0 }))).toBe("1-200 of 1000");
    expect(span(await tools.execute("read_document", { document_id: meta.id, start_line: 10, end_line: 20 }))).toBe("10-20 of 1000");
    // A negative end with a positive start: from the end too.
    expect(span(await tools.execute("read_document", { document_id: meta.id, start_line: 900, end_line: -1 }))).toBe("900-1000 of 1000");
    expect(span(await tools.execute("read_document", { document_id: meta.id, start_line: 900, end_line: -51 }))).toBe("900-950 of 1000");
    // An end before the start reads the start alone, as a positive one does.
    expect(span(await tools.execute("read_document", { document_id: meta.id, start_line: -10, end_line: -500 }))).toBe("991-991 of 1000");
  });

  it("resolves against the total in the call key, the twin check and the pointer", async () => {
    expect(requestedLines({ start_line: -50 }, 1_000)).toEqual([951, 1_000]);
    expect(requestedLines({ start_line: -50, end_line: -1 }, 1_000)).toEqual([951, 1_000]);
    // Without the total a negative start is not folded into line 1.
    expect(toolCallKey("read_document", { document_id: "d", start_line: -50 })).not.toBe(toolCallKey("read_document", { document_id: "d", start_line: 1 }));
    expect(toolCallKey("read_document", { document_id: "d", start_line: -50 }, undefined, 1_000)).toBe(toolCallKey("read_document", { document_id: "d", start_line: 951, end_line: 1_000 }, undefined, 1_000));
    // A read of 951-1000 shown in full: "the last 50" points to it; "the last 60" does not.
    const earlier = { call: { name: "read_document", args: { document_id: "d", start_line: 951, end_line: 1_000 } }, result: { document: "app.log", lines: "951-1000", total_lines: 1_000, text: "…", note: "End of file." } };
    expect(alreadyShown({ name: "read_document", args: { document_id: "d", start_line: -50 } }, earlier)).toMatchObject({ already_shown: true, lines: "951-1000" });
    expect(alreadyShown({ name: "read_document", args: { document_id: "d", start_line: -60 } }, earlier)).toBeUndefined();
    // A read of 1-200 is not "the last 50".
    const first = { call: { name: "read_document", args: { document_id: "d", start_line: 1 } }, result: { document: "app.log", lines: "1-200", total_lines: 1_000, text: "…", next_start_line: 201 } };
    expect(alreadyShown({ name: "read_document", args: { document_id: "d", start_line: -50 } }, first)).toBeUndefined();
  });

  it("is run in a turn next to a read of 1-200, not taken for the same call", async () => {
    const { files, meta } = await thousand();
    const model = fakeModel([calls([
      { id: "a", name: "read_document", args: { document_id: meta.id, start_line: 1, end_line: 200 } },
      { id: "b", name: "read_document", args: { document_id: meta.id, start_line: -50 } },
      { id: "c", name: "read_document", args: { document_id: meta.id, start_line: 951, end_line: 1_000 } },
    ]), says("Done.")]);
    const result = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "What is at the end of the log?" }] });
    const [a, b, c] = result.toolTurns[0]!.calls!;
    expect(a!.result.lines).toBe("1-200");
    expect(b!.result.lines).toBe("951-1000");
    // The same lines asked the other way are the same call.
    expect(c!.result).toMatchObject({ already_shown: true });
    expect(String(c!.result.note)).toContain("call 2 of this turn is the same call");
    // The step says the lines read.
    expect(result.steps.some((line) => line.startsWith("Read app.log, the last 50 lines"))).toBe(true);
  });
});

describe("the refusal of a start past the end (E27, u8)", () => {
  it("tells of negative lines with u8, and not with u8 off", async () => {
    const { files, meta } = await thousand();
    const on = files.tools([meta], { [UNITS]: ALL_UNITS_ON } as ToolOptions);
    expect((await on.execute("read_document", { document_id: meta.id, start_line: 1_200 })).error).toBe("start_line 1200 is past the end of the file, which has 1000 lines. A negative start_line counts from the end: -50 reads the last 50 lines.");
    const off = files.tools([meta], { [UNITS]: UNITS_0_99_16 } as ToolOptions);
    expect((await off.execute("read_document", { document_id: meta.id, start_line: 1_200 })).error).toBe("start_line 1200 is past the end of the file, which has 1000 lines.");
  });
});

describe("a negative start_row (E28)", () => {
  async function sales() {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const workbook = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book(SALES_BOOK) });
    return { workbook, tools: files.tools([workbook]) };
  }

  it("reads a sheet's last rows by Excel row number, in decision 60's shape", async () => {
    const { workbook, tools } = await sales();
    // Sales has rows 1, 2, 3, 5, 6, 7 (hidden) and 8 (the total).
    const total = await tools.execute("read_document", { document_id: workbook.id, sheet: "Sales", start_row: -1 });
    expect(total).toMatchObject({ document: "sales.xlsx", text: "Row 8: | Total | 2457 |", note: "End of the sheet." });
    expect(total).not.toHaveProperty("next_start_row");
    const three = await tools.execute("read_document", { document_id: workbook.id, sheet: "Sales", start_row: -3, end_row: -1 });
    expect(String(three.text).split("\n")[0]).toMatch(/^Row 6: \| South/);
    expect(String(three.text).split("\n").at(-1)).toBe("Row 8: | Total | 2457 |");
    // Row 4 is missing: the read starts at row 5, so it gives 4 rows, not 5.
    const five = await tools.execute("read_document", { document_id: workbook.id, sheet: "Sales", start_row: -5 });
    expect(String(five.text).split("\n")[0]).toBe("Row 5: | North | 300 |");
    // Past the first row: from the first row.
    const all = await tools.execute("read_document", { document_id: workbook.id, sheet: "East", start_row: -100 });
    expect(all).toMatchObject({ text: "Row 1: | a | 1 |\nRow 2: | b | 2 |" });
    // A negative end_row with a positive start_row.
    expect(await tools.execute("read_document", { document_id: workbook.id, sheet: "Sales", start_row: 2, end_row: -6 })).toMatchObject({ text: "Row 2: | East | 1200 |\nRow 3: | West | 900 |", next_start_row: 5 });
  });

  it("still needs a sheet in a workbook of several", async () => {
    const { workbook, tools } = await sales();
    expect((await tools.execute("read_document", { document_id: workbook.id, start_row: -2 })).error).toMatch(/^start_row needs sheet: this workbook has 3 sheets/);
  });
});

describe("the twin pointer of a negative read pair, at the next question (G12)", () => {
  // The twin check keys a read by the lines it reads; the pointer rule at the next question
  // (`unpointed`) must too, or it finds no twin for a pointer whose first call was cut by the size
  // cap, and tells the model a result was "dropped to make room" when nothing was.
  const answerOf = (request: { messages: readonly unknown[] }, id: string) => {
    for (const message of request.messages as Array<{ role: string; answers?: Array<{ call: { id: string }; result: Record<string, unknown> }> }>) {
      if (message.role === "tools") for (const answer of message.answers ?? []) if (answer.call.id === id) return answer.result;
    }
    return undefined;
  };
  for (const [label, pair] of [
    ["-50 and -50, -1", [{ start_line: -50 }, { start_line: -50, end_line: -1 }]],
    ["-50 and 951-1000", [{ start_line: -50 }, { start_line: 951, end_line: 1_000 }]],
    ["951-1000 twice (control)", [{ start_line: 951, end_line: 1_000 }, { start_line: 951, end_line: 1_000 }]],
  ] as const) {
    it(`keeps the pointer of ${label} when the first call was cut`, async () => {
      const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000, toolResultCharacters: 2_000 } });
      const meta = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(1_000)) });
      const model = fakeModel([calls([
        { id: "a", name: "read_document", args: { document_id: meta.id, ...pair[0] } },
        { id: "b", name: "read_document", args: { document_id: meta.id, ...pair[1] } },
      ]), says("Done."), says("Again.")]);
      const first = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "What is at the end of the log?" }] });
      const [a, b] = first.toolTurns[0]!.calls;
      expect(a!.result.lines).toBe("951-965"); // cut by the size cap
      expect(b!.result).toMatchObject({ already_shown: true });
      expect(answerOf(model.requests[1]!, "b")).toMatchObject({ already_shown: true });
      await askWithFiles({ files, model, documentIds: [meta.id], messages: [
        { role: "user", text: "What is at the end of the log?" },
        ...first.toolTurns,
        { role: "assistant", text: first.text },
        { role: "user", text: "And again?" },
      ] });
      expect(answerOf(model.requests[2]!, "b")).toMatchObject({ already_shown: true });
    });
  }
});
