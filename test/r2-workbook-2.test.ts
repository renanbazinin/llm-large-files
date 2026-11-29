// Review R2-workbook-2 of 0.99.16: an exact search whose hit is cut at its start ("…") on a row's
// first line must not leave the next pieces of that row without their mark.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { book } from "./workbook-fixtures.js";

type Match = { line: number; text: string; before?: string[]; after?: string[] };

async function search(rows: Array<[number, Array<string | number>]>, query = "NEEDLE", context = 1) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const doc = await files.ingest({ id: "s", name: "s.xlsx", bytes: await book([{ name: "S", rows }]) });
  const tools = files.tools([doc]);
  const result = await tools.execute("search_document", { document_id: doc.id, query, mode: "exact", context_lines: context });
  return (result.matches as Match[])[0]!;
}

const ROWS: Array<[number, Array<string | number>]> = [[1, ["head"]], [2, [`${"x".repeat(300)} NEEDLE ${"a".repeat(2_500)}`]]];

describe("R2-workbook-2", () => {
  it("the piece after a clipped hit is marked", async () => {
    const match = await search(ROWS);
    expect(match.text.startsWith("…")).toBe(true);
    expect(match.after![0]).toMatch(/^Row 2 \(continued\): a/);
  });
  it("a clipped hit in a piece of a row marks the next piece with that row", async () => {
    const rows: Array<[number, Array<string | number>]> = [[1, ["head"]], [2, [`${"a".repeat(2_300)} NEEDLE ${"b".repeat(2_500)}`]]];
    const match = await search(rows);
    expect(match.text.startsWith("…")).toBe(true);
    expect(match.before![0]).toMatch(/^Row 2: \|/);
    expect(match.after![0]).toMatch(/^Row 2 \(continued\): b/);
  });
  it("a clipped hit on a row whose next line is a new row leaves that row as it is", async () => {
    const rows: Array<[number, Array<string | number>]> = [[1, ["head"]], [2, [`${"x".repeat(300)} NEEDLE ${"y".repeat(400)}`]], [3, ["next"]]];
    const match = await search(rows);
    expect(match.text.startsWith("…")).toBe(true);
    expect(match.after![0]).toBe("Row 3: | next |");
  });
});
