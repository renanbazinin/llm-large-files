// The lines an exact or regex search shows around a match of a workbook (`context_lines`), with u2 on
// (review F11 of 0.99.16): as the reads show them, without "N|", a piece of a split row marked
// "Row R (continued): ". A stored round of such a search is sent again as it was, not as a stand-in;
// one stored by 0.99.15, with numbered lines around its matches, is shown again without them.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage } from "llm-large-files";
import { laterResult } from "../src/model.js";
import { ALL_UNITS_OFF, UNITS } from "../src/units.js";
import { rePresentStoredResult } from "../src/workbook-view.js";
import { calls, fakeModel, says } from "./fake-model.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";
import { mixed, workbookForms } from "./workbook-scan.js";

type Match = { line: number; text: string; before?: string[]; after?: string[] };

async function library(units?: typeof ALL_UNITS_OFF) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const workbook = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book(SALES_BOOK) });
  const tools = units ? files.tools([workbook], { [UNITS]: units } as never) : files.tools([workbook]);
  return { files, workbook, tools };
}

const aroundOf = (match: Match) => [...(match.before ?? []), ...(match.after ?? [])];

describe("search context lines of a workbook with u2 on", () => {
  it("exact: the lines around a match are shown as rows, a piece of a split row with its mark", async () => {
    const { workbook, tools } = await library();
    const result = await tools.execute("search_document", { document_id: workbook.id, query: "North", mode: "exact", context_lines: 2 });
    const match = (result.matches as Match[])[0]!;
    expect(match.text).toMatch(/^Row 5: /);
    expect(match.before).toEqual(["Row 2: | East | 1200 |", "Row 3: | West | 900 |"]);
    expect(match.after![0]).toMatch(/^Row 6: \| South \| 50 \| long x/);
    expect(match.after![1]).toMatch(/^Row 6 \(continued\): x/);
    expect(aroundOf(match).filter((line) => /^\d+\| /.test(line))).toEqual([]);
    expect(workbookForms(result).numbered).toBe(0);
  });

  it("regex: no numbered line around a match", async () => {
    const { workbook, tools } = await library();
    const result = await tools.execute("search_document", { document_id: workbook.id, query: "Nor.h", mode: "regex", context_lines: 2 });
    const match = (result.matches as Match[])[0]!;
    expect(aroundOf(match).filter((line) => /^\d+\| /.test(line))).toEqual([]);
    expect(match.before).toEqual(["Row 2: | East | 1200 |", "Row 3: | West | 900 |"]);
  });

  it("a match on a piece: the lines after it that are pieces of the same row get its mark", async () => {
    const { workbook, tools } = await library();
    // Line 8 is the second piece of Row 6, whose text ends with " end" on its last piece.
    const result = await tools.execute("search_document", { document_id: workbook.id, query: "end", mode: "exact", context_lines: 1, whole_word: true });
    const match = (result.matches as Match[]).find((one) => one.before?.length)!;
    expect(match.before![0]).toMatch(/^Row 6(?: \(continued\))?: /);
    for (const line of match.after ?? []) expect(line).not.toMatch(/^\d+\| /);
  });

  it("u2 off: the lines around a match keep \"N|\", as 0.99.15 sent them", async () => {
    const { workbook, tools } = await library(ALL_UNITS_OFF);
    const result = await tools.execute("search_document", { document_id: workbook.id, query: "North", mode: "exact", context_lines: 2 });
    const match = (result.matches as Match[])[0]!;
    expect(match.before).toEqual(["4| Row 2: | East | 1200 |", "5| Row 3: | West | 900 |"]);
    expect(match.after![1]).toMatch(/^8\| x/);
  });

  it("laterResult keeps a 0.99.16 exact search with context (not dropped, unchanged)", async () => {
    const { workbook, tools } = await library();
    const result = await tools.execute("search_document", { document_id: workbook.id, query: "North", mode: "exact", context_lines: 2 });
    const later = laterResult(result, { name: "search_document", args: {} });
    expect((later as { dropped?: boolean }).dropped).not.toBe(true);
    expect(later).toEqual(result);
  });

  it("a stored 0.99.15 exact search with numbered context is shown again as rows", async () => {
    const { workbook, tools } = await library(ALL_UNITS_OFF);
    const stored = await tools.execute("search_document", { document_id: workbook.id, query: "North", mode: "exact", context_lines: 2 });
    const shown = rePresentStoredResult(stored, { name: "search_document" });
    expect(shown).not.toBe("unknown");
    const match = ((shown as Record<string, unknown>).matches as Match[])[0]!;
    expect(match.before).toEqual(["Row 2: | East | 1200 |", "Row 3: | West | 900 |"]);
    expect(match.after![1]).toMatch(/^Row 6 \(continued\): x/);
    expect(workbookForms(shown).numbered).toBe(0);
  });

  it("a stored search whose numbered context does not run on by one is unknown", () => {
    const stored = { document: "sales.xlsx", mode: "exact", total_matching_lines: 1, matches: [{ line: 6, text: "Row 5: | North | 300 |", before: ["2| Row 2: | East | 1200 |", "5| Row 3: | West | 900 |"], after: [] }] };
    expect(rePresentStoredResult(stored, { name: "search_document" })).toBe("unknown");
  });

  it("question 2 resends question 1's exact search with context, not a stand-in", async () => {
    const { files, workbook } = await library();
    const ids = [workbook.id];
    const m1 = fakeModel([calls([{ id: "c1", name: "search_document", args: { document_id: workbook.id, query: "North", mode: "exact", context_lines: 2 } }]), says("North is 300.")]);
    const first = await askWithFiles({ files, model: m1, documentIds: ids, messages: [{ role: "user", text: "North?" }] });
    const messages: ChatMessage[] = [{ role: "user", text: "North?" }, ...first.toolTurns, { role: "assistant", text: first.modelText }, { role: "user", text: "And West?" }];
    const m2 = fakeModel([says("West is 900.")]);
    await askWithFiles({ files, model: m2, documentIds: ids, messages });
    const sent = JSON.stringify(m2.requests[0]!.messages);
    expect(sent).not.toContain("in a form that is no longer sent");
    expect(sent).toContain("Row 3: | West | 900 |");
    for (const request of [...m1.requests, ...m2.requests]) expect(mixed(request)).toBe(false);
  });

  it("a search with context stored with every unit off, asked again with defaults: no request is mixed", async () => {
    const { files, workbook } = await library();
    const ids = [workbook.id];
    const m1 = fakeModel([calls([{ id: "c1", name: "search_document", args: { document_id: workbook.id, query: "North", mode: "exact", context_lines: 2 } }]), says("North is 300.")]);
    const first = await askWithFiles({ files, model: m1, documentIds: ids, messages: [{ role: "user", text: "North?" }], [UNITS]: ALL_UNITS_OFF } as AskOptions);
    const messages: ChatMessage[] = [{ role: "user", text: "North?" }, ...first.toolTurns, { role: "assistant", text: first.modelText }, { role: "user", text: "And West?" }];
    const m2 = fakeModel([calls([{ id: "d1", name: "read_document", args: { document_id: workbook.id, sheet: "Sales", start_row: 2, end_row: 3 } }]), says("West is 900.")]);
    await askWithFiles({ files, model: m2, documentIds: ids, messages });
    const sent = JSON.stringify(m2.requests[0]!.messages);
    expect(sent).not.toContain("in a form that is no longer sent");
    for (const request of m2.requests) expect(mixed(request)).toBe(false);
  });
});
