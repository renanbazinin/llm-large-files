// The lines a search shows around its matches (`before`, `after`) are recorded by the source tracker
// as the stored lines (review F15 of 0.99.16): without their "N| " (units off) or a piece's
// "Row R (continued): " mark (u2), so that a later read of the same rows, or the citation of one of
// them, gets its quote.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ModelRequest } from "llm-large-files";
import { ALL_UNITS_OFF, UNITS } from "../src/units.js";
import { calls, fakeModel, says } from "./fake-model.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";

async function run(search: boolean, options: Partial<AskOptions> = {}, answer = "East sold 1200 (sales.xlsx Row 2).\n", read = true) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const workbook = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book(SALES_BOOK) });
  const model = fakeModel([
    ...(search ? [calls([{ id: "s1", name: "search_document", args: { document_id: workbook.id, query: "North", mode: "exact", context_lines: 2 } }])] : []),
    ...(read ? [calls([{ id: "r1", name: "read_document", args: { document_id: workbook.id, start_line: 3, end_line: 6 } }])] : []),
    says(answer),
  ]);
  const result = await askWithFiles({ files, model, documentIds: [workbook.id], messages: [{ role: "user", text: "East?" }], showCitations: false, ...options } as AskOptions);
  return { result, requests: model.requests as ModelRequest[] };
}
const quotes = (sources: Array<{ quote?: string }> | undefined) => (sources ?? []).map((s) => s.quote);
const OFF = { [UNITS]: ALL_UNITS_OFF } as Partial<AskOptions>;

describe("context lines of a search, then a read of the same rows", () => {
  it("control: the read alone quotes Row 2 (units on and off)", async () => {
    expect(quotes((await run(false)).result.sources)).toEqual(["| East | 1200 |"]);
    expect(quotes((await run(false, OFF)).result.sources)).toEqual(["| East | 1200 |"]);
  });

  it("every unit on: the search's context lines do not take Row 2's quote away", async () => {
    const { result } = await run(true);
    expect(quotes(result.sources)).toEqual(["| East | 1200 |"]);
  });

  it("every unit off: the search's context lines do not take Row 2's quote away", async () => {
    const { result } = await run(true, OFF);
    expect(quotes(result.sources)).toEqual(["| East | 1200 |"]);
  });

  it("every unit off, cited by line: the quote has no '4| ' in it", async () => {
    const { result } = await run(true, OFF, "East sold 1200 (sales.xlsx L4).\n");
    // quoteOf takes the library's "Row R: " off the first line, as for a read.
    expect(quotes(result.sources)).toEqual(["| East | 1200 |"]);
  });

  it("every unit on, the search alone: a row shown only around a match is quoted", async () => {
    const { result } = await run(true, {}, "East sold 1200 (sales.xlsx Row 2).\n", false);
    expect(quotes(result.sources)).toEqual(["| East | 1200 |"]);
  });

  it("every unit on, the search alone: a piece shown around a match is quoted without its mark", async () => {
    const { result } = await run(true, {}, "South has a long note (sales.xlsx L8).\n", false);
    for (const quote of quotes(result.sources)) expect(quote ?? "").not.toMatch(/\(continued\)|^\d+\| /);
  });
});
