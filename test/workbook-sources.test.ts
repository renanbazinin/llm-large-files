// Quotes of a workbook shown without "N|" (u2, decision 57; specs/03-privacy-sse G9): the source
// tracker knows each shown line by its place in the result, only when the result shows exactly the
// lines its `lines` say. A hook that drops a line leaves no quote from that result (fail closed).
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type AskResult, type ModelRequest, type ToolResultContext, type ToolResultVerdict } from "llm-large-files";
import { calls, fakeModel, says } from "./fake-model.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";

async function library(inlineTokens: number) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens } });
  const workbook = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book(SALES_BOOK) });
  return { files, workbook };
}

/** Text as the coverage check compares it (test/sources-replay-lib.ts), the mark of a piece taken off too. */
const normalized = (text: string) => text.replace(/^\s*\d{1,9}\| ?/gmu, "").replace(/^\s*Row \d+ \(continued\): /gmu, "").replace(/\s+/gu, " ").trim();
const sentStrings = (requests: ModelRequest[]) => {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") out.push(normalized(value));
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(requests);
  return out;
};
/** G9: each quote is a piece of what the model was sent. */
const uncovered = (result: AskResult, requests: ModelRequest[]) => {
  const sent = sentStrings(requests);
  return (result.sources ?? []).filter((source) => typeof source.quote === "string" && !sent.some((one) => one.includes(normalized(source.quote!)))).map((source) => source.key);
};
const quotes = (result: AskResult) => (result.sources ?? []).flatMap((source) => (typeof source.quote === "string" ? [source.quote] : []));

async function ask(inlineTokens: number, read: Record<string, unknown> | undefined, answer: string, options: Partial<AskOptions> = {}) {
  const { files, workbook } = await library(inlineTokens);
  const model = fakeModel([...(read ? [calls([{ id: "c1", name: "read_document", args: { document_id: workbook.id, ...read } }])] : []), says(answer)]);
  const result = await askWithFiles({ files, model, documentIds: [workbook.id], messages: [{ role: "user", text: "Which rows?" }], showCitations: false, ...options } as AskOptions);
  return { result, requests: model.requests as ModelRequest[] };
}

describe("quotes of a workbook shown without \"N|\"", () => {
  it("are cut from a read by rows, and from a split row's piece with its row", async () => {
    const { result, requests } = await ask(10, { sheet: "Sales", start_row: 2, end_row: 6 }, "East sold 1200 [[sales.xlsx:Row 2]], South 50 [[sales.xlsx:Row 6]].\n");
    expect(quotes(result)).toEqual(["| East | 1200 |", expect.stringMatching(/^\| South \| 50 \| long x+$/)]);
    expect(uncovered(result, requests)).toEqual([]);
    expect(result.evidence.find((entry) => entry.tool === "read_document")).toMatchObject({ lines: [[4, 8]] });
  });

  it("are cut from a line read by its L-number, the piece without its mark", async () => {
    const { result, requests } = await ask(10, { start_line: 7, end_line: 9 }, "South's note goes on [[sales.xlsx:L8]].\n");
    // A quote is at most 300 characters.
    expect(quotes(result)).toEqual(["x".repeat(300)]);
    expect(uncovered(result, requests)).toEqual([]);
  });

  it("are cut from a workbook sent whole", async () => {
    const { result, requests } = await ask(100_000, undefined, "East sold 1200 [[sales.xlsx:Row 2]].\n");
    expect(quotes(result)).toEqual(["| East | 1200 |"]);
    expect(uncovered(result, requests)).toEqual([]);
    expect(result.evidence[0]).toMatchObject({ tool: "inline" });
  });

  it("an L-number no result gave is read by the cells, on a workbook sent whole and on one read by its rows (decision 61)", async () => {
    // Text line 6 is Row 5 (North, 300); Excel's row 6 is South, 50: the claim's cells say which.
    const answer = "South sold 50 [[sales.xlsx:L6]].\n";
    const whole = await ask(100_000, undefined, answer);
    expect(whole.result.sources?.map((source) => source.locators)).toEqual([[expect.objectContaining({ kind: "row", row: 6 })]]);
    const read = await ask(10, { sheet: "Sales", start_row: 2, end_row: 6 }, answer);
    expect(read.result.sources?.map((source) => source.locators)).toEqual([[expect.objectContaining({ kind: "row", row: 6 })]]);
    // The evidence says what was shown, not how: the fact is the question's own.
    for (const entry of [...whole.result.evidence, ...read.result.evidence]) expect(Object.keys(entry)).not.toContain("presentation");
  });

  it("are none from a result a hook dropped a line from; one that masks a cell keeps its place", async () => {
    const dropping = (context: ToolResultContext): ToolResultVerdict | undefined => {
      if (context.call.name !== "read_document") return undefined;
      return { result: { ...context.result, text: String(context.result.text).split("\n").filter((line) => !line.startsWith("Row 3:")).join("\n") } };
    };
    const dropped = await ask(10, { sheet: "Sales", start_row: 2, end_row: 5 }, "East sold 1200 [[sales.xlsx:Row 2]].\n", { onToolResult: dropping });
    expect(quotes(dropped.result)).toEqual([]);
    // The same answer, the same read, no hook: a quote.
    expect(quotes((await ask(10, { sheet: "Sales", start_row: 2, end_row: 5 }, "East sold 1200 [[sales.xlsx:Row 2]].\n")).result)).toEqual(["| East | 1200 |"]);
    const masking = (context: ToolResultContext): ToolResultVerdict | undefined => (context.call.name === "read_document" ? { result: { ...context.result, text: String(context.result.text).replace("1200", "****") } } : undefined);
    const masked = await ask(10, { sheet: "Sales", start_row: 2, end_row: 5 }, "East sold 1200 [[sales.xlsx:Row 2]].\n", { onToolResult: masking });
    expect(quotes(masked.result)).toEqual(["| East | **** |"]);
    expect(masked.result.sources?.[0]).toMatchObject({ redacted: true });
  });

  it("are none from a line a hook moved to another row's place", async () => {
    // Row 3's line put where Row 2's was, and Row 2's where Row 3's was: as many lines, in the wrong places.
    const swapping = (context: ToolResultContext): ToolResultVerdict | undefined => {
      if (context.call.name !== "read_document") return undefined;
      const [first, second, ...rest] = String(context.result.text).split("\n");
      return { result: { ...context.result, text: [second, first, ...rest].join("\n") } };
    };
    const { result } = await ask(10, { sheet: "Sales", start_row: 2, end_row: 5 }, "East sold 1200 [[sales.xlsx:L4]].\n", { onToolResult: swapping });
    expect(quotes(result)).toEqual([]);
    expect(quotes((await ask(10, { sheet: "Sales", start_row: 2, end_row: 5 }, "East sold 1200 [[sales.xlsx:L4]].\n")).result)).toEqual(["| East | 1200 |"]);
  });

  it("are cut from an overview's first lines and a keyword passage, by their places", async () => {
    const { files, workbook } = await library(10);
    const model = fakeModel([calls([{ id: "c1", name: "get_document_overview", args: { document_id: workbook.id } }]), says("East sold 1200 [[sales.xlsx:L4]].\n")]);
    const overview = await askWithFiles({ files, model, documentIds: [workbook.id], messages: [{ role: "user", text: "?" }], showCitations: false });
    expect(quotes(overview)).toEqual(["| East | 1200 |"]);
    expect(uncovered(overview, model.requests as ModelRequest[])).toEqual([]);
    const searched = fakeModel([calls([{ id: "c1", name: "search_document", args: { document_id: workbook.id, query: "two three", mode: "keywords" } }]), says("Three is 33 [[sales.xlsx:L21]].\n")]);
    const found = await askWithFiles({ files, model: searched, documentIds: [workbook.id], messages: [{ role: "user", text: "?" }], showCitations: false });
    expect(quotes(found)).toEqual(["| three | 33 |"]);
    expect(uncovered(found, searched.requests as ModelRequest[])).toEqual([]);
  });
});
