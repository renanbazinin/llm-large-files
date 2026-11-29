// Review R2-workbook-3 of 0.99.16: a one-row read (start_row = end_row) that stops inside its split
// row (review F13) said nothing of it in its step: its row_note says the row goes on.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, toolResultSummary } from "llm-large-files";
import { book, type Sheet } from "./workbook-fixtures.js";

const S: Sheet[] = [{ name: "S", rows: [[1, ["head"]], [2, Array.from({ length: 6 }, () => "a".repeat(4_000))], [3, Array.from({ length: 6 }, () => "b".repeat(4_000))]] }];

describe("R2-workbook-3", () => {
  it("a one-row read cut inside its row says cut short in its step", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const doc = await files.ingest({ id: "w", name: "w.xlsx", bytes: await book(S) });
    const tools = files.tools([doc]);
    const args = { document_id: doc.id, sheet: "S", start_row: 2, end_row: 2 };
    const r = await tools.execute("read_document", args);
    const label = tools.describe("read_document", args);
    const args2 = { document_id: doc.id, sheet: "S", start_row: 2, end_row: 3 };
    const r2 = await tools.execute("read_document", args2);
    const label2 = tools.describe("read_document", args2);
    expect(label2 + toolResultSummary(label2, r2)).toBe("Read w.xlsx rows 2-3 — cut short");
    expect(String(r.row_note)).toContain("Row 2 goes on");
    expect(label + toolResultSummary(label, r)).toBe("Read w.xlsx rows 2 — cut short");
  });
  it("control: a one-row read that shows all of its row says nothing more", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const doc = await files.ingest({ id: "w", name: "w.xlsx", bytes: await book([{ name: "S", rows: [[1, ["head"]], [2, ["short"]], [3, ["more"]]] }]) });
    const tools = files.tools([doc]);
    const args = { document_id: doc.id, sheet: "S", start_row: 2, end_row: 2 };
    const r = await tools.execute("read_document", args);
    const label = tools.describe("read_document", args);
    expect(label + toolResultSummary(label, r)).toBe("Read w.xlsx rows 2");
  });
});
