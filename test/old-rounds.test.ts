// OLD-ROUNDS (decision 62), the offline gate of CIT-11: a chat stored on 0.99.15 (every unit off)
// with a workbook read, a keyword search, a read under 700 characters and an aggregate with an
// "(file L7)" cite, asked on 0.99.16: no request holds a workbook line both with and without "N|",
// through toMessages and the three exporters, and what was shown again is what was stored without
// its numbers.
import { describe, expect, it } from "vitest";
import { askWithFiles, compactToolTurns, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage, type ToolTurn } from "llm-large-files";
import { anthropicToolTurns } from "llm-large-files/anthropic";
import { geminiToolTurns } from "llm-large-files/gemini";
import { openAiToolTurns } from "llm-large-files/openai";
import { laterResult } from "../src/model.js";
import { ALL_UNITS_OFF, UNITS } from "../src/units.js";
import { calls, fakeModel, says } from "./fake-model.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";
import { mixed, workbookForms } from "./workbook-scan.js";

/** A workbook too large to send whole, and a small one sent whole whose aggregate says how to cite its lines. */
async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 400 } });
  const large = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book([{ name: "Sales", rows: Array.from({ length: 120 }, (_, i): [number, Array<string | number>] => [i + 1, i === 0 ? ["Region", "Amount", "Notes"] : [`Region ${i}`, i * 10, i === 40 ? `long ${"x".repeat(2_500)} end` : "note"]]) }, SALES_BOOK[1]!]) });
  const small = await files.ingest({ id: "budget", name: "budget.xlsx", bytes: await book([SALES_BOOK[1]!]) });
  return { files, large, small };
}

/** The stored rounds of a first question asked with every unit off: what 0.99.15 stored. */
async function storedOn0_99_15() {
  const { files, large, small } = await library();
  const ids = [large.id, small.id];
  const model = fakeModel([
    calls([
      { id: "c1", name: "read_document", args: { document_id: large.id, start_line: 1, end_line: 60 } },
      { id: "c2", name: "search_document", args: { document_id: large.id, query: "Region 40 long", mode: "keywords", max_results: 2 } },
      { id: "c3", name: "read_document", args: { document_id: large.id, start_line: 44, end_line: 45 } },
      { id: "c4", name: "aggregate_table", args: { document_id: small.id, metrics: ["sum:B"] } },
      { id: "c5", name: "get_document_overview", args: { document_id: large.id } },
    ]),
    says("Region 40 is 400 (sales.xlsx L43); the total is 3 (budget.xlsx L3, L4)."),
  ]);
  const first = await askWithFiles({ files, model, documentIds: ids, messages: [{ role: "user", text: "Region 40, and the total?" }], [UNITS]: ALL_UNITS_OFF } as AskOptions);
  return { files, ids, large, small, first, firstRequests: model.requests };
}

const results = (turns: ToolTurn[]) => turns.flatMap((turn) => turn.calls.map((call) => call.result));

describe("a chat stored on 0.99.15, asked on 0.99.16 (OLD-ROUNDS)", () => {
  it("stored the shapes the gate needs, with \"N|\"", async () => {
    const { first, firstRequests } = await storedOn0_99_15();
    const [read, search, small, aggregate] = results(first.toolTurns);
    expect(String(read!.text)).toMatch(/^1\| ## Sheet 1: Sales/);
    expect(JSON.stringify(search)).toMatch(/\d+\| Row \d+: /);
    expect(JSON.stringify(small).length).toBeLessThan(700);
    expect(String(aggregate!.cite)).toMatch(/\(budget\.xlsx L\d+/);
    // 0.99.15 itself mixed nothing.
    for (const request of firstRequests) expect(workbookForms(request).plain).toBe(0);
  });

  it("sends no request with a workbook both with and without \"N|\"", async () => {
    const { files, ids, large, first } = await storedOn0_99_15();
    const messages: ChatMessage[] = [{ role: "user", text: "Region 40, and the total?" }, ...first.toolTurns, { role: "assistant", text: first.modelText }, { role: "user", text: "And the row after it?" }];
    const model = fakeModel([calls([{ id: "d1", name: "read_document", args: { document_id: large.id, sheet: "Sales", start_row: 41, end_row: 42 } }]), says("Region 41 (sales.xlsx, Sales, Row 42).")]);
    await askWithFiles({ files, model, documentIds: ids, messages });
    expect(model.requests.length).toBe(2);
    for (const request of model.requests) {
      expect(mixed(request), JSON.stringify(workbookForms(request))).toBe(false);
      expect(workbookForms(request).plain).toBeGreaterThan(0);
    }
    // The old aggregate's L-form cite is not sent again; the rest of it is.
    const sent = JSON.stringify(model.requests[0]!.messages);
    expect(sent).not.toContain("Cite the lines listed in your answer");
    expect(sent).toContain('"rows_matched"');
  });

  it("is mixed with u2 off, as 0.99.15 is not: the stored round is sent as it was", async () => {
    const { files, ids, first } = await storedOn0_99_15();
    const messages: ChatMessage[] = [{ role: "user", text: "?" }, ...first.toolTurns, { role: "assistant", text: first.modelText }, { role: "user", text: "And then?" }];
    const model = fakeModel([says("Done.")]);
    await askWithFiles({ files, model, documentIds: ids, messages, [UNITS]: ALL_UNITS_OFF } as AskOptions);
    expect(JSON.stringify(model.requests[0]!.messages)).toContain("Cite the lines listed in your answer");
    expect(workbookForms(model.requests[0]).plain).toBe(0);
  });

  it("shows again what was stored, without its numbers", async () => {
    const { first } = await storedOn0_99_15();
    const strip = (text: unknown) => String(text).split("\n").map((line) => line.replace(/^\d+\| /, "").replace(/^Row \d+ \(continued\): /, "")).join("\n");
    for (const call of first.toolTurns.flatMap((turn) => turn.calls)) {
      const { result, ...rest } = call;
      const shown = laterResult(result, rest);
      if (call.name === "read_document") expect(strip(shown.text)).toBe(strip(result.text));
      if (call.name === "search_document") {
        const passages = (result.passages as Array<{ text: string }>).map((passage) => strip(passage.text));
        expect((shown.passages as Array<{ text: string }>).map((passage) => strip(passage.text))).toEqual(passages);
      }
      if (call.name === "get_document_overview") {
        expect(strip(shown.first_lines)).toBe(strip(result.first_lines));
        expect(strip(shown.last_lines)).toBe(strip(result.last_lines));
      }
      expect(workbookForms(shown).numbered).toBe(0);
    }
    // The piece of the long row is marked by its row (the read of lines 1-60, and the small read of 44-45, which starts at it: no row is known there).
    const [read, , small] = first.toolTurns.flatMap((turn) => turn.calls).map(({ result, ...rest }) => laterResult(result, rest));
    expect(String(read!.text)).toMatch(/\nRow 41 \(continued\): x+ end/);
    expect(String(small!.text)).toMatch(/^x+ end \|\nRow 42: /);
  });

  it("shows no \"N|\" through geminiToolTurns, openAiToolTurns and anthropicToolTurns, nor after compactToolTurns", async () => {
    const { first } = await storedOn0_99_15();
    for (const exported of [geminiToolTurns(first.toolTurns), openAiToolTurns(first.toolTurns), anthropicToolTurns(first.toolTurns)]) {
      const forms = workbookForms(exported);
      expect(forms.numbered, JSON.stringify(forms)).toBe(0);
      expect(forms.plain).toBeGreaterThan(0);
    }
    const compact = compactToolTurns(first.toolTurns);
    // The small read is kept as it was (a later question shows it without its numbers).
    expect(JSON.stringify(compact)).toContain('"lines":"44-45"');
    expect(workbookForms(geminiToolTurns(compact)).numbered).toBe(0);
  });

  it("replaces a stored workbook result whose numbered lines are in a shape it does not know by its stand-in, also in compactToolTurns", async () => {
    const odd: ToolTurn = { role: "tools", version: 1, calls: [{ id: "x1", name: "read_document", args: { document_id: "sales", start_line: 3, end_line: 4 }, result: { document: "sales.xlsx", lines: "3-4", total_lines: 9, rows: "3| Row 1: | a |\n4| Row 2: | b |" } }] };
    const [stored] = compactToolTurns([odd]);
    expect(stored!.calls[0]!.result).toEqual({ document: "sales.xlsx", dropped: true, lines: "3-4", total_lines: 9, note: "These lines were shown to you earlier and were dropped from the conversation to make room. Read them again with read_document if you need them." });
    const { result, ...call } = odd.calls[0]!;
    expect(laterResult(result, call)).toEqual({ document: "sales.xlsx", dropped: true, lines: "3-4", total_lines: 9, note: "This result was shown to you in an earlier question, in a form that is no longer sent. Call the tool again if you need it." });
    expect(laterResult(result, call, ALL_UNITS_OFF)).toBe(result);
  });
});
