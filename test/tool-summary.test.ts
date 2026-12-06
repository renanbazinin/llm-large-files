// What a tool call found, as data (0.99.18): `toolSummaryOf`, `tool.end`'s `summary`,
// `ToolOutput.structured` and `outputSchemaFor`. The summary holds numbers and flags and no text of
// a document, and a step is written from it, so the two cannot say different things. The schema of
// a tool's summary is never part of the declaration a model is sent.
import { describe, expect, it } from "vitest";
import { askStream, createLargeFiles, declarationsFor, MemoryDocumentStore, outputSchemaFor, TOOL_NAMES, toolResultSummary, toolSummaryOf, type AskEvent, type AskOptions, type ToolSummary } from "llm-large-files";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

/** A result, the label of its call, the summary it gives and the suffix of its step. */
const CASES: Array<{ what: string; label: string; result: Record<string, unknown>; summary: ToolSummary; step: string }> = [
  { what: "an exact search", label: "Search app.log (exact) for “timeout”", result: { mode: "exact", total_matching_lines: 1203, matches: [] }, summary: { matchingLines: 1203 }, step: " — 1,203 matching lines" },
  { what: "a search counted by group", label: "Search app.log (regex) for “E\\d+”, counted by capture", result: { total_matching_lines: 214, total_groups: 1 }, summary: { matchingLines: 214, groups: 1 }, step: " — 214 matching lines in 1 group" },
  { what: "a search of a file stored in part", label: "Search book.xlsx (exact) for “x”", result: { total_matching_lines: 1, partial_note: "The first 20,000 rows of the sheet are stored." }, summary: { matchingLines: 1, coverage: "partial" }, step: " — 1 matching line, partial" },
  { what: "a keyword search", label: "Search app.log (keywords) for “why”", result: { passages: [{}, {}, {}] }, summary: { passages: 3 }, step: " — 3 passages" },
  { what: "an aggregate", label: "Aggregate sales.csv: count", result: { rows_matched: 1250, total_groups: 5, coverage: { complete: true } }, summary: { rows: 1250, groups: 5 }, step: " — 1,250 rows, 5 groups" },
  { what: "an aggregate over a table read in part", label: "Aggregate sales.xlsx: count", result: { rows_matched: 1, coverage: { complete: false } }, summary: { rows: 1, coverage: "partial" }, step: " — 1 row, partial" },
  { what: "a whole-file read that lists items", label: "Read all of lease.txt for “fines”, as a list of items", result: { total_items: 37, parts_read: 5, unverified_items: 2, parts_failed: 1 }, summary: { items: 37, parts: 5, itemsNotCounted: 2, coverage: "incomplete" }, step: " — 37 items in 5 parts, 2 not counted, incomplete" },
  { what: "a whole-file read that answers", label: "Read all of lease.txt for “a summary”", result: { parts_read: 9, parts_with_relevant_content: 3 }, summary: { parts: 9, relevantParts: 3 }, step: " — 9 parts, 3 relevant" },
  { what: "a whole-file read that returned its notes", label: "Read all of lease.txt for “a summary”", result: { parts_read: 1, parts_with_relevant_content: 1, notes_only: true, parts_that_failed: 2 }, summary: { parts: 1, relevantParts: 1, coverage: "notes_only" }, step: " — 1 part, 1 relevant, notes only" },
  { what: "a whole-file read of a file stored in part", label: "Read all of book.xlsx for “totals”", result: { parts_read: 2, parts_with_relevant_content: 0, file_read_in_part: true }, summary: { parts: 2, relevantParts: 0, coverage: "partial" }, step: " — 2 parts, 0 relevant, partial" },
  { what: "a read that got the lines it named", label: "Read app.log lines 10-50", result: { lines: "10-50", total_lines: 900 }, summary: { lines: [10, 50], totalLines: 900 }, step: "" },
  { what: "a read that named no end", label: "Read app.log lines 1200", result: { lines: "1200-1342", total_lines: 1342 }, summary: { lines: [1200, 1342], totalLines: 1342, rangeDiffers: true }, step: " — got 1200-1342" },
  { what: "a read from the end", label: "Read app.log, the last 50 lines", result: { lines: "851-900", total_lines: 900 }, summary: { lines: [851, 900], totalLines: 900, rangeDiffers: true }, step: " — got 851-900" },
  { what: "a read by rows", label: "Read sales.xlsx rows 2-5", result: { lines: "4-7", total_lines: 40, next_start_row: 6 }, summary: { lines: [4, 7], totalLines: 40 }, step: "" },
  { what: "a read by rows cut short", label: "Read sales.xlsx rows 2-500", result: { lines: "4-300", total_lines: 900, next_start_row: 299 }, summary: { lines: [4, 300], totalLines: 900, coverage: "cut" }, step: " — cut short" },
  { what: "a look at the pages it named", label: "Look at report.pdf pages 2-3", result: { pages: "2-3", total_pages: 9 }, summary: { pages: [2, 3], totalPages: 9 }, step: "" },
  { what: "a look that got fewer pages", label: "Look at report.pdf pages 2-6", result: { pages: "2", total_pages: 9 }, summary: { pages: [2, 2], totalPages: 9, rangeDiffers: true }, step: " — got page 2" },
  { what: "an overview", label: "Overview of app.log", result: { document: "app.log", lines: 900, outline: [] }, summary: {}, step: "" },
  { what: "an error", label: "Read app.log lines 5000", result: { error: "start_line 5000 is past the end of the file, which has 900 lines." }, summary: { failed: true }, step: " — failed: start_line 5000 is past the end of the file, which has 900 lines." },
];

describe("toolSummaryOf", () => {
  for (const { what, label, result, summary, step } of CASES) {
    it(`sums up ${what}, and its step is written from the summary`, () => {
      expect(toolSummaryOf(label, result)).toEqual(summary);
      expect(toolResultSummary(label, result)).toBe(step);
    });
  }

  it("carries no text, whatever the result holds", () => {
    // A result a hook wrote, with words where the tools put numbers.
    const odd = [
      toolSummaryOf("Read app.log lines 1", { lines: "the salary of Dana is 31,000", total_lines: 9 }),
      toolSummaryOf("Read all of a.txt for “x”", { parts_read: 2, parts_with_relevant_content: "Dana earns 31,000" }),
      toolSummaryOf("Look at a.pdf page 1", { pages: "the one with the signature", total_pages: 3 }),
      toolSummaryOf("Search a.txt (exact) for “x”", { total_matching_lines: 4, total_groups: "by salary" }),
    ];
    expect(odd).toEqual([{ totalLines: 9 }, { parts: 2, relevantParts: 0 }, { totalPages: 3 }, { matchingLines: 4 }]);
    const flat = (value: unknown): unknown[] => (Array.isArray(value) ? value.flatMap(flat) : [value]);
    for (const { label, result } of CASES) {
      for (const value of Object.values(toolSummaryOf(label, result)).flatMap(flat)) {
        expect(typeof value === "number" || value === true || ["partial", "incomplete", "notes_only", "cut"].includes(value as string)).toBe(true);
      }
    }
  });
});

describe("outputSchemaFor", () => {
  const KEYS: Array<keyof ToolSummary> = ["failed", "matchingLines", "groups", "passages", "rows", "items", "itemsNotCounted", "parts", "relevantParts", "lines", "totalLines", "pages", "totalPages", "rangeDiffers", "coverage"];

  it("gives each tool the fields of the summary its calls set, and nothing for another name", () => {
    for (const name of Object.values(TOOL_NAMES)) {
      const schema = outputSchemaFor(name)!;
      expect(schema.type).toBe("object");
      expect(Object.keys(schema.properties!)).toContain("failed");
      for (const key of Object.keys(schema.properties!)) expect(KEYS).toContain(key);
    }
    expect(Object.keys(outputSchemaFor("search_document")!.properties!).sort()).toEqual(["coverage", "failed", "groups", "matchingLines", "passages"]);
    expect(outputSchemaFor("view_pages")!.properties!.pages).toMatchObject({ type: "array", items: { type: "integer" } });
    expect(outputSchemaFor("do_magic")).toBeUndefined();
    expect(outputSchemaFor("constructor")).toBeUndefined();
    // A copy each time: changing one changes no other.
    outputSchemaFor("read_document")!.properties!.lines = { type: "string" };
    expect(outputSchemaFor("read_document")!.properties!.lines).toMatchObject({ type: "array" });
  });

  it("covers every summary the cases give for its tool", () => {
    const tools: Array<[RegExp, string]> = [[/^Search /, "search_document"], [/^Aggregate /, "aggregate_table"], [/^Read all of /, "analyze_whole_document"], [/^Read /, "read_document"], [/^Look at /, "view_pages"], [/^Overview /, "get_document_overview"]];
    for (const { label, result } of CASES) {
      const name = tools.find(([pattern]) => pattern.test(label))![1];
      const allowed = Object.keys(outputSchemaFor(name)!.properties!);
      for (const key of Object.keys(toolSummaryOf(label, result))) expect(allowed, `${name}: ${key}`).toContain(key);
    }
  });

  it("is no part of a declaration: what a model is sent names no output", () => {
    const sent = JSON.stringify(declarationsFor(Object.values(TOOL_NAMES), { workbooks: true }));
    for (const word of ["outputSchema", "structured", "matchingLines", "rangeDiffers"]) expect(sent).not.toContain(word);
  });
});

describe("a call's summary on tool.end and in ToolOutput.structured", () => {
  async function log() {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ id: "log-1", name: "prod.log", bytes: utf8(serviceLog(300)) });
    return { files, meta };
  }

  async function ends(toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>, options: Partial<AskOptions> = {}) {
    const { files, meta } = await log();
    const model = fakeModel([calls(toolCalls.map((call) => ({ ...call, args: { document_id: meta.id, ...call.args } }))), says("Done.")]);
    const events: AskEvent[] = [];
    const stream = askStream({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "How many errors?" }], ...options, onEvent: (event) => events.push(event) });
    for await (const _event of stream) void _event;
    const result = await stream.result;
    return { result, model, ends: events.filter((event): event is Extract<AskEvent, { type: "tool.end" }> => event.type === "tool.end") };
  }

  it("tool.end carries the numbers its step says, and no result", async () => {
    const run = await ends([
      { id: "c1", name: "search_document", args: { query: "ERROR", mode: "exact" } },
      { id: "c2", name: "read_document", args: { start_line: 1, end_line: 3 } },
      { id: "c3", name: "read_document", args: { start_line: 100_000 } },
    ]);
    const [search, read, past] = run.ends;
    expect(search!.summary).toEqual({ matchingLines: expect.any(Number) });
    expect(search!.step).toBe(`Search prod.log (exact) for “ERROR” — ${search!.summary!.matchingLines!.toLocaleString("en-US")} matching lines`);
    expect(read!.summary).toEqual({ lines: [1, 3], totalLines: 300 });
    expect(read!.step).toBe("Read prod.log lines 1-3");
    expect(past!.outcome).toBe("error");
    expect(past!.summary).toEqual({ failed: true });
    for (const end of run.ends) expect("result" in end).toBe(false);
    // The summary is the event's alone: the model is sent the result as before.
    expect(JSON.stringify(run.model.requests)).not.toContain("matchingLines");
    expect(JSON.stringify(run.result.toolTurns)).not.toContain("matchingLines");
  });

  it("has none for a call answered with a pointer, or not run", async () => {
    const same = { name: "search_document", args: { query: "ERROR", mode: "exact" } };
    const run = await ends([{ id: "c1", ...same }, { id: "c2", ...same }, { id: "c3", name: "read_document", args: { start_line: 1, end_line: 2 } }], { limits: { callsPerTurn: 2 } });
    expect(run.ends.map((end) => end.outcome)).toEqual(["ok", "already_shown", "not_run"]);
    expect(run.ends.map((end) => end.summary !== undefined)).toEqual([true, false, false]);
  });

  it("sums up what the model was sent when a hook replaced the result", async () => {
    const run = await ends([{ id: "c1", name: "search_document", args: { query: "ERROR", mode: "exact" } }], {
      onToolResult: () => ({ result: { document: "prod.log", total_matching_lines: 2, matches: [] } }),
    });
    expect(run.ends[0]).toMatchObject({ outcome: "redacted", summary: { matchingLines: 2 }, step: "Search prod.log (exact) for “ERROR” — 2 matching lines" });
  });

  it("executeWithFiles returns it as structured, for a loop of your own", async () => {
    const { files, meta } = await log();
    const tools = files.tools([meta]);
    const output = await tools.executeWithFiles("search_document", { document_id: meta.id, query: "ERROR", mode: "exact" });
    expect(output.structured).toEqual({ matchingLines: output.result.total_matching_lines });
    expect(output.structured).toEqual(toolSummaryOf(tools.describe("search_document", { document_id: meta.id, query: "ERROR", mode: "exact" }), output.result));
    expect((await tools.executeWithFiles("read_document", { document_id: meta.id, start_line: 5, end_line: 9 })).structured).toEqual({ lines: [5, 9], totalLines: 300 });
    expect((await tools.executeWithFiles("read_document", { document_id: "nope", start_line: 1 })).structured).toEqual({ failed: true });
    expect((await tools.executeWithFiles("do_magic", {})).structured).toEqual({ failed: true });
    expect((await tools.executeWithFiles("get_document_overview", { document_id: meta.id })).structured).toEqual({});
  });
});
