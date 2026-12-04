// A chat stored on 0.99.15 (STORED_0_99_15 of test/workbook-fixtures.ts) with a workbook read, a
// keyword search, a read under 700 characters, an aggregate with an "(file L7)" cite and an
// overview, asked on this version: each of those results is sent as a short stand-in, through
// toMessages and the three exporters and after compactToolTurns, so that no request holds a workbook
// line both with and without "N|". What this version writes itself, and a numbered read of a file
// that is no workbook, are sent as they were stored.
import { describe, expect, it } from "vitest";
import { askWithFiles, compactToolTurns, createLargeFiles, MemoryDocumentStore, type ChatMessage, type ToolResult, type ToolTurn } from "llm-large-files";
import { anthropicToolTurns } from "llm-large-files/anthropic";
import { geminiToolTurns } from "llm-large-files/gemini";
import { openAiToolTurns } from "llm-large-files/openai";
import { laterResult } from "../src/model.js";
import { needsStandIn } from "../src/workbook-view.js";
import { calls, fakeModel, says } from "./fake-model.js";
import { book, SALES_BOOK, STORED_0_99_15 } from "./workbook-fixtures.js";
import { mixed, workbookForms } from "./workbook-scan.js";

/** What the stand-in of a later question says. */
const LATER_NOTE = "This result was shown to you in an earlier question, in a form that is no longer sent. Call the tool again if you need it.";

/** A workbook too large to send whole, and a small one sent whole whose aggregate says how to cite its lines. */
async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 400 } });
  const large = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book([{ name: "Sales", rows: Array.from({ length: 120 }, (_, i): [number, Array<string | number>] => [i + 1, i === 0 ? ["Region", "Amount", "Notes"] : [`Region ${i}`, i * 10, i === 40 ? `long ${"x".repeat(2_500)} end` : "note"]]) }, SALES_BOOK[1]!]) });
  const small = await files.ingest({ id: "budget", name: "budget.xlsx", bytes: await book([SALES_BOOK[1]!]) });
  return { files, large, small };
}

/**
 * What 0.99.15 stored of a first question over the two workbooks ("Region 40, and the total?"): a
 * read of lines 1-60, a keyword search, a read of lines 44-45, an aggregate of the small workbook
 * and an overview, in one round, and the answer "Region 40 is 400 (sales.xlsx L43); the total is 3
 * (budget.xlsx L3, L4).".
 */
async function storedOn0_99_15() {
  const { files, large, small } = await library();
  return { files, ids: [large.id, small.id], large, small, first: STORED_0_99_15["old-rounds"] };
}

const results = (turns: ToolTurn[]) => turns.flatMap((turn) => turn.calls.map((call) => call.result));

/** A round of one call, as a chat stores it. */
const roundOf = (name: string, result: ToolResult): ToolTurn => ({ role: "tools", version: 1, calls: [{ id: "x1", name, args: { document_id: "d" }, result }] });

describe("a chat stored on 0.99.15, asked on this version", () => {
  it("stored the shapes the gate needs, with \"N|\"", async () => {
    const { first } = await storedOn0_99_15();
    const [read, search, small, aggregate, overview] = results(first.toolTurns);
    expect(String(read!.text)).toMatch(/^1\| ## Sheet 1: Sales/);
    expect(JSON.stringify(search)).toMatch(/\d+\| Row \d+: /);
    expect(JSON.stringify(small).length).toBeLessThan(700);
    expect(String(aggregate!.cite)).toMatch(/\(budget\.xlsx L\d+/);
    expect(aggregate).not.toHaveProperty("sheet");
    expect(overview!.outline).toEqual(["L1 Sheet 1: Sales", "L125 Sheet 2: East"]);
  });

  it("sends no request with a workbook both with and without \"N|\"", async () => {
    const { files, ids, large, first } = await storedOn0_99_15();
    const messages: ChatMessage[] = [{ role: "user", text: "Region 40, and the total?" }, ...first.toolTurns, { role: "assistant", text: first.modelText }, { role: "user", text: "And the row after it?" }];
    const model = fakeModel([calls([{ id: "d1", name: "read_document", args: { document_id: large.id, sheet: "Sales", start_row: 41, end_row: 42 } }]), says("Region 41 [[sales.xlsx:Sales:Row 42]].")]);
    await askWithFiles({ files, model, documentIds: ids, messages });
    expect(model.requests.length).toBe(2);
    for (const request of model.requests) {
      expect(mixed(request), JSON.stringify(workbookForms(request))).toBe(false);
      expect(workbookForms(request).numbered).toBe(0);
    }
    // The five stored results are sent as stand-ins: nothing of the old aggregate, its cite least of all.
    const sent = JSON.stringify(model.requests[0]!.messages);
    expect(sent.split(LATER_NOTE).length - 1).toBe(5);
    expect(sent).not.toContain("Cite the lines listed in your answer");
    expect(sent).not.toContain('"rows_matched"');
    // The model reads again what it needs, and is shown rows.
    expect(JSON.stringify(model.requests[1]!.messages)).toContain("Row 42: | Region 41 | 410 | note |");
  });

  it("sends each stored workbook result as its stand-in: the document, the lines it showed, and a note", async () => {
    const { first } = await storedOn0_99_15();
    const [read, search, small, aggregate, overview] = first.toolTurns.flatMap((turn) => turn.calls).map(({ result, ...rest }) => laterResult(result, rest));
    expect(read).toEqual({ document: "sales.xlsx", dropped: true, lines: "1-60", total_lines: 128, note: LATER_NOTE });
    expect(search).toEqual({ document: "sales.xlsx", dropped: true, note: LATER_NOTE });
    expect(small).toEqual({ document: "sales.xlsx", dropped: true, lines: "44-45", total_lines: 128, note: LATER_NOTE });
    expect(aggregate).toEqual({ document: "budget.xlsx", dropped: true, note: LATER_NOTE });
    expect(overview).toEqual({ document: "sales.xlsx", dropped: true, note: LATER_NOTE });
  });

  it("knows each shape by itself: an overview by its outline alone, an aggregate by its cite, a search by the lines around a match", async () => {
    const { first } = await storedOn0_99_15();
    const [, , , aggregate, overview] = results(first.toolTurns);
    const { first_lines: _first, last_lines: _last, ...outlineOnly } = overview!;
    expect(needsStandIn(outlineOnly, { name: "get_document_overview" })).toBe(true);
    expect(needsStandIn({ ...outlineOnly, outline: ["Sheet 1: Sales", "Sheet 2: East"] }, { name: "get_document_overview" })).toBe(false);
    expect(needsStandIn(aggregate!, { name: "aggregate_table" })).toBe(true);
    const { cite: _cite, ...noCite } = aggregate!;
    expect(needsStandIn(noCite, { name: "aggregate_table" })).toBe(false);
    const context = STORED_0_99_15["search-context"].toolTurns[0]!.calls[0]!;
    expect(needsStandIn(context.result, context)).toBe(true);
  });

  it("asks nothing of the file's name: a workbook named \"sales\", \"Budget Q3\" or \"export.txt\" gets its stand-in too", async () => {
    // Such a name is a workbook's: with no extension that names a format (".txt" names none), the MIME type says so.
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    for (const name of ["sales", "Budget Q3", "export.txt"]) {
      const stored = await files.ingest({ name, mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes: await book([SALES_BOOK[1]!]) });
      expect(stored.format, name).toBe("xlsx");
    }
    for (const name of ["sales.xlsx", "sales", "Budget Q3", "export.txt"] as const) {
      const { result, ...call } = STORED_0_99_15[`read-1-20/${name}`].toolTurns[0]!.calls[0]!;
      expect(String(result.text)).toMatch(/^1\| ## Sheet 1: Sales/);
      expect(laterResult(result, call)).toEqual({ document: name, dropped: true, lines: "1-20", total_lines: 122, note: LATER_NOTE });
    }
  });

  it("shows no workbook line through geminiToolTurns, openAiToolTurns and anthropicToolTurns, nor after compactToolTurns", async () => {
    const { first } = await storedOn0_99_15();
    for (const exported of [geminiToolTurns(first.toolTurns), openAiToolTurns(first.toolTurns), anthropicToolTurns(first.toolTurns)]) {
      expect(workbookForms(exported), JSON.stringify(workbookForms(exported))).toEqual({ numbered: 0, plain: 0 });
      expect(JSON.stringify(exported).split("in a form that is no longer sent").length - 1).toBe(5);
    }
    const compact = compactToolTurns(first.toolTurns);
    // Every result is a stand-in, the read under 700 characters too, and the aggregate keeps its groups without its cite.
    for (const result of results(compact)) expect(result.dropped).toBe(true);
    expect(results(compact)[2]).toEqual({ document: "sales.xlsx", dropped: true, lines: "44-45", rows: "42", total_lines: 128, note: "These lines were shown to you earlier and were dropped from the conversation to make room. Read them again with read_document if you need them." });
    expect(results(compact)[3]).toMatchObject({ document: "budget.xlsx", table: "Sheet 1: East", rows_matched: 2, groups: [{ "sum:B": 3, rows: 2, lines: [3, 4] }] });
    expect(results(compact)[3]).not.toHaveProperty("cite");
    expect(workbookForms(compact).numbered).toBe(0);
    // A stand-in is left as it is by a later question, and by a second pass.
    for (const call of compact[0]!.calls) expect(laterResult(call.result, call)).toBe(call.result);
    expect(compactToolTurns(compact)).toEqual(compact);
  });

  it("replaces a stored result that holds numbered workbook lines in a field of its own by its stand-in, also in compactToolTurns", async () => {
    const odd: ToolTurn = { role: "tools", version: 1, calls: [{ id: "x1", name: "read_document", args: { document_id: "sales", start_line: 3, end_line: 4 }, result: { document: "sales.xlsx", lines: "3-4", total_lines: 9, rows: "3| Row 1: | a |\n4| Row 2: | b |" } }] };
    const [stored] = compactToolTurns([odd]);
    expect(stored!.calls[0]!.result).toEqual({ document: "sales.xlsx", dropped: true, lines: "3-4", total_lines: 9, note: "These lines were shown to you earlier and were dropped from the conversation to make room. Read them again with read_document if you need them." });
    const { result, ...call } = odd.calls[0]!;
    expect(laterResult(result, call)).toEqual({ document: "sales.xlsx", dropped: true, lines: "3-4", total_lines: 9, note: LATER_NOTE });
  });
});

describe("what is sent again as it was stored", () => {
  it("every workbook result this version writes: rows without \"N|\", an outline without lines, an aggregate with its sheet", async () => {
    const { files, large, small } = await library();
    const tools = files.tools([large, small]);
    const written: Array<[string, Record<string, unknown>]> = [
      ["read_document", { document_id: large.id, sheet: "Sales", start_row: 40, end_row: 43 }],
      ["read_document", { document_id: large.id, start_line: 1, end_line: 60 }],
      ["search_document", { document_id: large.id, query: "Region 40 long", mode: "keywords", max_results: 2 }],
      ["search_document", { document_id: large.id, query: "Region 40", mode: "exact", context_lines: 2 }],
      ["get_document_overview", { document_id: large.id }],
      ["aggregate_table", { document_id: small.id, metrics: ["sum:B"], header_rows: 0 }],
      ["aggregate_table", { document_id: large.id, metrics: ["sum:Amount"], group_by: ["Notes"] }],
    ];
    for (const [name, args] of written) {
      const result = await tools.execute(name, args);
      expect(result.error, name).toBeUndefined();
      expect(workbookForms(result).numbered, name).toBe(0);
      expect(needsStandIn(result, { name }), name).toBe(false);
      expect(laterResult(result, { name, args }), name).toBe(result);
    }
    // The aggregate of the workbook sent whole says how to cite its rows, and names its sheet.
    const aggregate = await tools.execute("aggregate_table", { document_id: small.id, metrics: ["sum:B"], header_rows: 0 });
    expect(aggregate).toMatchObject({ table: "Sheet 1: East", sheet: "East", cite: "Cite the rows in your answer by sheet and Row number, like [[budget.xlsx:East:Row 1, Row 2]]." });
    // With a cite that names lines, its `sheet` still says this version wrote it.
    expect(needsStandIn({ ...aggregate, cite: "Cite the lines listed in your answer, like [[budget.xlsx:L3, L4]]." }, { name: "aggregate_table" })).toBe(false);
    // A small one is kept by compactToolTurns as it is.
    const round = roundOf("aggregate_table", aggregate);
    expect(compactToolTurns([round])).toEqual([round]);
  });

  it("a log's and a CSV's numbered read, and a CSV's aggregate with its cite of lines", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const csv = await files.ingest({ id: "data", name: "data.csv", bytes: new TextEncoder().encode("region,amount\nEast,5\nWest,7\n") });
    const log = await files.ingest({ id: "app", name: "app.log", bytes: new TextEncoder().encode("2026-01-01 10:00:00 INFO start\n2026-01-01 10:00:01 ERROR Row 7: failed\n") });
    const tools = files.tools([csv, log]);
    const read = await tools.execute("read_document", { document_id: csv.id, start_line: 1 });
    expect(read.text).toBe("1| region,amount\n2| East,5\n3| West,7");
    const lines = await tools.execute("read_document", { document_id: log.id, start_line: 1 });
    expect(String(lines.text)).toMatch(/^1\| 2026-01-01 10:00:00 INFO start\n2\| /);
    const aggregate = await tools.execute("aggregate_table", { document_id: csv.id, metrics: ["sum:amount"] });
    expect(aggregate).toMatchObject({ table: "the CSV file", cite: "Cite the lines listed in your answer, like [[data.csv:L2, L3]]." });
    for (const [name, result] of [["read_document", read], ["read_document", lines], ["aggregate_table", aggregate]] as const) {
      expect(needsStandIn(result, { name })).toBe(false);
      expect(laterResult(result, { name, args: {} })).toBe(result);
      expect(compactToolTurns([roundOf(name, result)])).toEqual([roundOf(name, result)]);
    }
  });

  it("an error, a stand-in, a whole-file read and a page view, whatever they hold", () => {
    const numbered = "1| ## Sheet 1: Sales\n2| Row 1: | Region | Amount |";
    const error = { error: `No row 400 in this sheet.\n${numbered}` };
    const dropped = { document: "sales.xlsx", dropped: true, lines: "1-2", text: numbered, note: "These lines were shown to you earlier." };
    const removed = { document: "sales.xlsx", removed: true, text: numbered };
    const whole = { document: "sales.xlsx", answer: `The sheet starts:\n${numbered}` };
    for (const [name, result] of [["read_document", error], ["read_document", dropped], ["read_document", removed], ["analyze_whole_document", whole], ["view_pages", { document: "sales.xlsx", text: numbered }]] as const) {
      expect(needsStandIn(result, { name }), JSON.stringify(result)).toBe(false);
      expect(laterResult(result, { name, args: {} })).toBe(result);
      expect(compactToolTurns([roundOf(name, result)])).toEqual([roundOf(name, result)]);
    }
  });
});
