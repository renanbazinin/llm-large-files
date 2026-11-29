// Review fixes of 0.99.16, group "units".
// F39: with every unit off, a read_document call that carries sheet/start_row/end_row (arguments
// u2 adds, and that readDocument ignores with u2 off) must still get 0.99.15's already-shown
// pointer, and its twin in the same turn must be pointed to as in 0.99.15.
// F41: declarationsFor(names, { workbooks: true }) equals files.tools(…, { declare: names }) byte
// for byte over a workbook.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, declarationsFor, MemoryDocumentStore, type AskOptions, type ToolName } from "llm-large-files";
import { alreadyShown, toolCallKey } from "../src/tools.js";
import { ALL_UNITS_OFF, ALL_UNITS_ON } from "../src/units.js";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";

const UNITS = Symbol.for("llm-large-files.units");

describe("F39: with u2 off, a stray sheet or rows argument does not change the pointers", () => {
  it("every unit off: a read of lines inside an earlier read, with a stray sheet argument, is pointed to as in 0.99.15", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(200)) });
    const model = fakeModel([
      calls([{ id: "c1", name: "read_document", args: { document_id: meta.id, start_line: 1, end_line: 50 } }]),
      calls([{ id: "c2", name: "read_document", args: { document_id: meta.id, start_line: 10, end_line: 20, sheet: "Sales" } }]),
      says("done"),
    ]);
    const answer = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "What happened?" }], [UNITS]: { ...ALL_UNITS_OFF } } as AskOptions);
    const second = answer.toolTurns.flatMap((turn) => turn.calls)[1]!.result;
    expect(second.already_shown).toBe(true);
    expect(String(second.note)).toMatch(/^Not run: lines 10-20 are already shown above in full/);
  });

  it("every unit off: the same read twice in a turn, one with a stray start_row, is a twin as in 0.99.15", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(200)) });
    const model = fakeModel([
      calls([
        { id: "c1", name: "read_document", args: { document_id: meta.id, start_line: 1, end_line: 20 } },
        { id: "c2", name: "read_document", args: { document_id: meta.id, start_line: 1, end_line: 20, start_row: 4 } },
      ]),
      says("done"),
    ]);
    const answer = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "What happened?" }], [UNITS]: { ...ALL_UNITS_OFF } } as AskOptions);
    const second = answer.toolTurns.flatMap((turn) => turn.calls)[1]!.result;
    expect(second.already_shown).toBe(true);
    expect(String(second.note)).toMatch(/^Not run: call 1 of this turn is the same call/);
  });

  it("toolCallKey and alreadyShown read the sheet and rows only with u2 on", () => {
    const lines = { document_id: "d", start_line: 10, end_line: 20 };
    const stray = { ...lines, sheet: "Sales" };
    expect(toolCallKey("read_document", stray, ALL_UNITS_OFF)).toBe(toolCallKey("read_document", lines, ALL_UNITS_OFF));
    expect(toolCallKey("read_document", stray, ALL_UNITS_OFF)).toBe(JSON.stringify(["read_document", "d", 10, 20]));
    // With u2 on (the default), the rows are part of the key, as 0.99.16 built it.
    expect(toolCallKey("read_document", stray)).not.toBe(toolCallKey("read_document", lines));
    expect(toolCallKey("read_document", stray, ALL_UNITS_ON)).toBe(toolCallKey("read_document", stray));
    const earlier = { call: { name: "read_document", args: { document_id: "d", start_line: 1, end_line: 50 } }, result: { document: "app.log", lines: "1-50", total_lines: 200, text: "…" } };
    expect(alreadyShown({ name: "read_document", args: stray }, earlier, false, ALL_UNITS_OFF)).toMatchObject({ already_shown: true, lines: "10-20" });
    // With u2 on, a read by rows does not know its lines before it runs: not pointed to by lines.
    expect(alreadyShown({ name: "read_document", args: stray }, earlier)).toBeUndefined();
  });
});

describe("F41: declarationsFor(names, { workbooks }) equals files.tools(…, { declare: names }) byte for byte", () => {
  const declare: ToolName[] = ["search_document", "read_document", "get_document_overview", "aggregate_table"];

  it("over a workbook, with every unit on (the default)", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const wb = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book(SALES_BOOK) });
    const fromTools = JSON.stringify(files.tools([wb], { declare }).declarations);
    expect(JSON.stringify(declarationsFor(declare, { workbooks: true }))).toBe(fromTools);
    // Without a workbook among the documents, the plain declarations, as before.
    expect(JSON.stringify(declarationsFor(declare, { workbooks: false }))).toBe(JSON.stringify(declarationsFor(declare)));
    expect(JSON.stringify(declarationsFor(declare))).not.toBe(fromTools);
  });

  it("over a plain text file (control)", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const log = await files.ingest({ id: "log", name: "log.txt", bytes: new TextEncoder().encode("a\nb\n") });
    expect(JSON.stringify(declarationsFor(declare))).toBe(JSON.stringify(files.tools([log], { declare }).declarations));
  });
});
