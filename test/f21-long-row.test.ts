// F21: a workbook hit in a row longer than 400 characters (its shown text clipped) gets its `row`.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "../src/index.js";
import { book } from "./workbook-fixtures.js";

describe("F21", () => {
  it("gives a hit in a long row (> 400 chars, < 2,000) its row", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const bytes = await book([{ name: "Data", rows: [[1, ["Name", "Notes", "Tag"]], [5, ["long", "pad ".repeat(200), "target"]], [6, ["short", "x", "target"]]] }]);
    const doc = await files.ingest({ id: "wb", name: "wb.xlsx", bytes });
    const tools = files.tools([doc]);
    const result = (await tools.execute("search_document", { document_id: doc.id, query: "target", mode: "exact" })) as { matches: Array<{ line: number; row?: number; text: string }> };
    const long = result.matches.find((m) => !m.text.startsWith("Row 6"))!;
    const short = result.matches.find((m) => m.text.startsWith("Row 6"))!;
    expect(long.text.startsWith("…")).toBe(true);
    expect(short.row).toBe(6);
    expect(long.row).toBe(5);
  });
});
