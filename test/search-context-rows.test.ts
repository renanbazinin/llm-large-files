// The lines an exact or regex search shows around a match of a workbook (`context_lines`), with u2 on
// (review F11 of 0.99.16): as the reads show them, without "N|", a piece of a split row marked
// "Row R (continued): ". A stored round of such a search is sent again as it was, not as a stand-in;
// one stored by 0.99.15, with numbered lines around its matches, is sent as a stand-in.
import { describe, expect, it } from "vitest";
import { askWithFiles, compactToolTurns, createLargeFiles, MemoryDocumentStore, type ChatMessage } from "llm-large-files";
import { laterResult } from "../src/model.js";
import { needsStandIn } from "../src/workbook-view.js";
import { calls, fakeModel, says } from "./fake-model.js";
import { book, SALES_BOOK, STORED_0_99_15 } from "./workbook-fixtures.js";
import { mixed, workbookForms } from "./workbook-scan.js";

type Match = { line: number; text: string; before?: string[]; after?: string[] };

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const workbook = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book(SALES_BOOK) });
  const tools = files.tools([workbook]);
  return { files, workbook, tools };
}

const aroundOf = (match: Match) => [...(match.before ?? []), ...(match.after ?? [])];

describe("search context lines of a workbook", () => {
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

  it("laterResult keeps a 0.99.16 exact search with context (not dropped, unchanged)", async () => {
    const { workbook, tools } = await library();
    const result = await tools.execute("search_document", { document_id: workbook.id, query: "North", mode: "exact", context_lines: 2 });
    const later = laterResult(result, { name: "search_document", args: {} });
    expect((later as { dropped?: boolean }).dropped).not.toBe(true);
    expect(later).toEqual(result);
  });

  it("a stored 0.99.15 exact search with numbered context becomes the stand-in, in laterResult and in compactToolTurns", () => {
    const stored = STORED_0_99_15["search-context"].result!;
    expect((stored.matches as Match[])[0]!.before).toEqual(["4| Row 2: | East | 1200 |", "5| Row 3: | West | 900 |"]);
    const call = { name: "search_document", args: { document_id: "sales", query: "North", mode: "exact", context_lines: 2 } };
    expect(needsStandIn(stored, call)).toBe(true);
    expect(laterResult(stored, call)).toEqual({ document: "sales.xlsx", dropped: true, note: "This result was shown to you in an earlier question, in a form that is no longer sent. Call the tool again if you need it." });
    const [compact] = compactToolTurns(STORED_0_99_15["search-context"].toolTurns);
    // The stand-in of a search dropped to make room: its query, its count, and where its hit was.
    expect(compact!.calls[0]!.result).toMatchObject({ document: "sales.xlsx", dropped: true, mode: "exact", query: "North", total_matching_lines: 1, lines_shown: ["4-8"] });
    expect(workbookForms(compact).numbered).toBe(0);
  });

  it("a stored search whose numbered context does not run on by one becomes the stand-in too", () => {
    const stored = { document: "sales.xlsx", mode: "exact", total_matching_lines: 1, matches: [{ line: 6, text: "Row 5: | North | 300 |", before: ["2| Row 2: | East | 1200 |", "5| Row 3: | West | 900 |"], after: [] }] };
    expect(needsStandIn(stored, { name: "search_document" })).toBe(true);
  });

  it("a stored exact search with no line around its matches is left as it is: a match's text never had \"N|\"", () => {
    const stored = { document: "sales.xlsx", mode: "exact", total_matching_lines: 1, table_headers: [{ line: 3, text: "Row 1: | Region | Amount | Notes |" }], matches: [{ line: 6, section: "Sheet 1: Sales", text: "Row 5: | North | 300 |" }] };
    expect(needsStandIn(stored, { name: "search_document" })).toBe(false);
    expect(laterResult(stored, { name: "search_document", args: {} })).toBe(stored);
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

  it("a search with context stored on 0.99.15, asked again: it is sent as a stand-in, and no request is mixed", async () => {
    const { files, workbook } = await library();
    const ids = [workbook.id];
    const first = STORED_0_99_15["search-context"];
    const messages: ChatMessage[] = [{ role: "user", text: "North?" }, ...first.toolTurns, { role: "assistant", text: first.modelText }, { role: "user", text: "And West?" }];
    const m2 = fakeModel([calls([{ id: "d1", name: "read_document", args: { document_id: workbook.id, sheet: "Sales", start_row: 2, end_row: 3 } }]), says("West is 900.")]);
    await askWithFiles({ files, model: m2, documentIds: ids, messages });
    const sent = JSON.stringify(m2.requests[0]!.messages);
    expect(sent).toContain("in a form that is no longer sent");
    expect(sent).not.toContain("4| Row 2: | East | 1200 |");
    for (const request of m2.requests) expect(mixed(request)).toBe(false);
  });
});
