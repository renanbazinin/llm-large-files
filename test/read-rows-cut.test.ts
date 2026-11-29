// A read by rows (u2) cut to the size limit inside a row split at 2,000 characters (review F13 of
// 0.99.16): the cut backs off to the start of that row, so next_start_row shows the whole row; when
// the row starts the read and does not fit alone, the result says the row goes on and where.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { book, type Sheet } from "./workbook-fixtures.js";

const WIDE: Sheet[] = [{ name: "Wide", rows: Array.from({ length: 30 }, (_, i) => [i + 1, [`r${i + 1} ${"w".repeat(5_000)}`]] as [number, string[]]) }];
const S: Sheet[] = [{ name: "S", rows: [[1, ["head"]], [2, Array.from({ length: 6 }, () => "a".repeat(4_000))], [3, Array.from({ length: 6 }, () => "b".repeat(4_000))]] }];

async function setup(sheets: Sheet[]) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const doc = await files.ingest({ id: "w", name: "w.xlsx", bytes: await book(sheets) });
  return { doc, tools: files.tools([doc]) };
}

const rowOf = (text: string) => /^Row (\d+)/.exec(text)?.[1];
const firstLine = (lines: unknown) => Number(String(lines).split("-")[0]);
const lastLine = (lines: unknown) => Number(String(lines).split("-")[1]);

describe("next_start_row after a size cut inside a split row", () => {
  it("Wide: the cut backs off to the row's start, and next_start_row starts at next_start_line", async () => {
    const { doc, tools } = await setup(WIDE);
    const first = await tools.execute("read_document", { document_id: doc.id, sheet: "Wide", start_row: 1 });
    // The last line shown is the last piece of its row: the row after starts at next_start_line.
    const after = await tools.execute("read_document", { document_id: doc.id, start_line: first.next_start_line, end_line: first.next_start_line });
    expect(String(after.text)).toMatch(/^Row \d+: /);
    expect(rowOf(String(after.text))).toBe(String(first.next_start_row));
    const next = await tools.execute("read_document", { document_id: doc.id, sheet: "Wide", start_row: first.next_start_row });
    expect(firstLine(next.lines)).toBe(first.next_start_line);
  });

  it("Wide: following next_start_row from row 1 shows every line of the sheet once", async () => {
    const { doc, tools } = await setup(WIDE);
    let row: unknown = 1;
    let expected = 3;
    for (let reads = 0; row !== undefined && reads < 40; reads++) {
      const result = await tools.execute("read_document", { document_id: doc.id, sheet: "Wide", start_row: row });
      expect(firstLine(result.lines)).toBe(expected);
      expected = lastLine(result.lines) + 1;
      row = result.next_start_row;
    }
    expect(expected).toBe(doc.lines! + 1);
  });

  it("S: a row that starts the read and does not fit alone says it goes on, and where", async () => {
    const { doc, tools } = await setup(S);
    const r = await tools.execute("read_document", { document_id: doc.id, sheet: "S", start_row: 2, end_row: 2 });
    const after = await tools.execute("read_document", { document_id: doc.id, start_line: r.next_start_line, end_line: r.next_start_line });
    // Line next_start_line is a piece of Row 2: the result says Row 2 goes on from there.
    expect(String(after.text)).toMatch(/^Row 2 \(continued\): a/);
    expect(String(r.row_note)).toContain("Row 2 goes on");
    expect(String(r.row_note)).toContain(`start_line ${String(r.next_start_line)}`);
  });

  it("an uncut read by rows has no row_note", async () => {
    const { doc, tools } = await setup(S);
    const r = await tools.execute("read_document", { document_id: doc.id, sheet: "S", start_row: 1, end_row: 1 });
    expect(r.row_note).toBeUndefined();
    expect(r.next_start_row).toBe(2);
  });
});
