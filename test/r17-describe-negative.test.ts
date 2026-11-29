// 0.99.17 review G13/G14: the step of a read counted from the end says what the read reads.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { book, SALES_BOOK } from "./workbook-fixtures.js";
import { serviceLog, utf8 } from "./fake-model.js";

describe("describe() of a negative start_row/end_row (G13)", () => {
  it("does not say 'rows 1' for a read of the sheet's last rows", { timeout: 60_000 }, async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const workbook = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book(SALES_BOOK) });
    const tools = files.tools([workbook]);
    const read = await tools.execute("read_document", { document_id: workbook.id, sheet: "Sales", start_row: -3 });
    const text = String((read as { text?: string }).text);
    expect(text).toMatch(/^Row 6:/);
    const label = (args: Record<string, unknown>) => tools.describe("read_document", { document_id: workbook.id, sheet: "Sales", ...args });
    const said = [label({ start_row: -3 }), label({ start_row: -3, end_row: -1 }), label({ start_row: 1, end_row: -2 }), label({ end_row: -2 }), label({ start_row: -3, end_row: -2 })];
    for (const line of said) expect(line).not.toMatch(/rows (up to )?1(?!\d)/);
    expect(said[0]).toBe("Read sales.xlsx, the last 3 rows");
    expect(said[1]).toBe("Read sales.xlsx, the last 3 rows");
    expect(label({ start_row: -1 })).toBe("Read sales.xlsx, the last row");
    for (const line of said.slice(2)) expect(line).toMatch(/counted from the end/);
    // Positive rows read as before.
    expect(label({ start_row: 2, end_row: 4 })).toBe("Read sales.xlsx rows 2-4");
    expect(label({ end_row: 4 })).toBe("Read sales.xlsx rows up to 4");
  });
});

describe("the step for a negative start with end_line 0 or a positive end (G14)", () => {
  it("says what the read reads", { timeout: 60_000 }, async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000, toolResultCharacters: 100_000 } });
    const meta = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(1_000)) });
    const tools = files.tools([meta]);
    for (const end_line of [0, 10]) {
      const args = { document_id: meta.id, start_line: -50, end_line };
      const label = tools.describe("read_document", args);
      const result = await tools.execute("read_document", args);
      expect(result.lines).toBe("951-951");
      expect(label).not.toMatch(/the last 50 lines|lines -50 to 10/);
    }
    expect(tools.describe("read_document", { document_id: meta.id, start_line: -50, end_line: 0 })).toBe("Read app.log line -50, counted from the end");
    expect(tools.describe("read_document", { document_id: meta.id, start_line: -50, end_line: 990 })).toBe("Read app.log from line -50, counted from the end, to line 990");
    expect((await tools.execute("read_document", { document_id: meta.id, start_line: -50, end_line: 990 })).lines).toBe("951-990");
    // The labels that were right stay.
    expect(tools.describe("read_document", { document_id: meta.id, start_line: -50 })).toBe("Read app.log, the last 50 lines");
    expect(tools.describe("read_document", { document_id: meta.id, start_line: -50, end_line: -1 })).toBe("Read app.log, the last 50 lines");
    expect(tools.describe("read_document", { document_id: meta.id, start_line: -50, end_line: -10 })).toBe("Read app.log lines -50 to -10, counted from the end");
  });
});
