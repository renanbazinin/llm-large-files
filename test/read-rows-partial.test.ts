// Reads by sheet and rows (u2) on a workbook read in part (TXT-6; review F14 of 0.99.16): the rows
// asked for were not read, which the error says; never that the sheet has no such rows.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type AskOptions } from "llm-large-files";
import { ALL_UNITS_OFF, UNITS } from "../src/units.js";
import { book } from "./workbook-fixtures.js";

async function partialBook(options: Partial<AskOptions> = {}) {
  const store = new MemoryDocumentStore();
  const files = createLargeFiles({ requireOwner: false, store, budget: { inlineTokens: 10 }, maxTextBytes: 20_000 });
  const rows: Array<[number, Array<string | number>]> = [[1, ["name", "amount"]], ...Array.from({ length: 2_000 }, (_, i) => [i + 2, [`Customer ${i + 1}`, i + 1]] as [number, Array<string | number>])];
  const meta = await files.ingest({ name: "big.xlsx", bytes: await book([{ name: "Big", rows }, { name: "Summary", rows: [[1, ["city", "total"]], [2, ["Haifa", 1]], [3, ["Eilat", 2]]] }]) });
  const text = (await store.get(meta.id))!.text;
  const tools = files.tools([meta], options as never);
  return { meta, text, run: async (args: Record<string, unknown>) => {
    try {
      return await tools.execute("read_document", { document_id: meta.id, ...args });
    } catch (error) {
      return { error: (error as Error).message };
    }
  } };
}

describe("rows past the cut of a workbook read in part", () => {
  it("is a partial workbook with a cut in Big and Summary not read", async () => {
    const { meta, text } = await partialBook();
    expect(meta.partial?.sheets.length).toBe(2);
    expect(text).toContain("## Sheet 2: Summary\n[Not read: this sheet's 3 rows with values");
  });

  it("a start_row past the rows kept says they were not read", async () => {
    const { run } = await partialBook();
    const result = await run({ sheet: "Big", start_row: 1500 });
    expect(String(result.error)).toMatch(/start_row 1500 is past the last row read of sheet "Big", whose rows read are 1–\d+/);
    expect(String(result.error)).toMatch(/not read/i);
  });

  it("a start_row on a sheet not read says it was not read, not that it has no rows", async () => {
    const { run } = await partialBook();
    const result = await run({ sheet: "Summary", start_row: 2 });
    expect(String(result.error)).not.toMatch(/has no rows/);
    expect(String(result.error)).toMatch(/not read/i);
  });

  it("a start_line past the end words rows and says they were not all read", async () => {
    const { meta, run } = await partialBook();
    const result = await run({ start_line: (meta.lines ?? 0) + 900 });
    expect(String(result.error)).toMatch(/No sheet read has a Row \d+/);
    expect(String(result.error)).toMatch(/not read/i);
  });

  it("u2 off: the error of a start_line past the end is 0.99.15's", async () => {
    const { meta, run } = await partialBook({ [UNITS]: ALL_UNITS_OFF } as Partial<AskOptions>);
    const result = await run({ start_line: (meta.lines ?? 0) + 900 });
    expect(String(result.error)).toMatch(/A line of a workbook is not its row: no sheet has a Row \d+\./);
    expect(String(result.error)).not.toMatch(/not read/i);
  });
});
