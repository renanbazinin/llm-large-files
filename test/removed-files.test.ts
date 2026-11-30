// Removed files in a stored history (0.99.17, E11 and E12): the "removed" stand-in of a stored call
// on a file that is not part of the conversation any more, `pruneToolTurns` and `pruneSources` (keep
// the shape, drop the content), and the guards that keep the stand-in as it is: never pointed to,
// never evidence, never shortened again, never replaced by the stand-in of a stored workbook result,
// the same through the three exporters.
import { describe, expect, it } from "vitest";
import { compactToolTurns, evidenceOf, pruneSources, pruneToolTurns, stubResult, type CitedSource, type ToolTurn } from "llm-large-files";
import { anthropicToolTurns } from "llm-large-files/anthropic";
import { geminiToolTurns } from "llm-large-files/gemini";
import { openAiToolTurns } from "llm-large-files/openai";
import { laterResult } from "../src/model.js";
import { alreadyShown } from "../src/tools.js";
import { isRemovedStandIn, REMOVED_NOTE, removedStandIn, unpointed } from "../src/history.js";
import { needsStandIn } from "../src/workbook-view.js";

const salaryRead = { id: "c1", name: "read_document", args: { document_id: "salary-1", start_line: 1 }, result: { document: "salary.txt", lines: "1-1", total_lines: 1, text: "1| Dana: 31,000 ILS a month." } };
const memoRead = { id: "c2", name: "read_document", args: { document_id: "memo-1", start_line: 1 }, result: { document: "memo.txt", lines: "1-1", total_lines: 1, text: "1| The office opens at 9." } };
const wrongId = { id: "c3", name: "read_document", args: { document_id: "salary-9", start_line: 1 }, result: { error: "Unknown document_id \"salary-9\"." } };
const turns: ToolTurn[] = [{ role: "tools", version: 1, calls: [salaryRead, memoRead, wrongId] }];

describe("the removed stand-in (E11)", () => {
  it("names the file, says removed, and holds nothing of what the call showed", () => {
    const standIn = removedStandIn(salaryRead.result);
    expect(standIn).toEqual({ document: "salary.txt", removed: true, note: REMOVED_NOTE });
    // The brief's measure: 195 characters as JSON.
    expect(JSON.stringify(standIn).length).toBe(195);
    expect(JSON.stringify(standIn)).not.toContain("31,000");
    expect(isRemovedStandIn(standIn)).toBe(true);
    expect(isRemovedStandIn(salaryRead.result)).toBe(false);
    expect(isRemovedStandIn(null)).toBe(false);
    // A result that named no document gets a stand-in that names none.
    expect(removedStandIn({ lines: "1-2" })).toEqual({ removed: true, note: REMOVED_NOTE });
  });
});

describe("pruneToolTurns (E12)", () => {
  it("puts the stand-in in place of each call on a file not in liveIds, keeps the call, and leaves errors as they are", () => {
    const pruned = pruneToolTurns(turns, new Set(["memo-1"]));
    const [salary, memo, wrong] = pruned[0]!.calls;
    expect(salary).toEqual({ id: "c1", name: "read_document", args: { document_id: "salary-1", start_line: 1 }, result: { document: "salary.txt", removed: true, note: REMOVED_NOTE } });
    expect(memo).toEqual(memoRead);
    // A call that once named a wrong ID is not "a file that is not part of the conversation any more".
    expect(wrong).toEqual(wrongId);
    expect(pruned[0]!.version).toBe(1);
  });

  it("is pure: copies, the turns given unchanged; an array of IDs works too; a second pass changes nothing", () => {
    const before = JSON.stringify(turns);
    const pruned = pruneToolTurns(turns, ["memo-1"]);
    expect(JSON.stringify(turns)).toBe(before);
    expect(pruned).not.toBe(turns);
    expect(pruned[0]).not.toBe(turns[0]);
    expect(pruneToolTurns(pruned, [])).toEqual(pruneToolTurns(pruned, ["memo-1"]).map((turn) => ({ ...turn, calls: turn.calls.map((call) => (call.args.document_id === "memo-1" ? { ...call, result: removedStandIn(call.result) } : call)) })));
  });

  it("refuses a round of a newer version, as every reader of stored rounds does", () => {
    expect(() => pruneToolTurns([{ role: "tools", version: 99, calls: [] }], [])).toThrow(TypeError);
  });
});

describe("pruneSources (E12)", () => {
  const live: CitedSource = { key: "memo-1:1-1", documentId: "memo-1", name: "memo.txt", version: "v1", textVersion: 1, from: 1, to: 1, form: "line", locators: [{ kind: "line", line: 1 }], basis: "text", shown: true, seen: "shown", quote: "The office opens at 9." };
  const gone: CitedSource = { key: "budget-1:34-34", documentId: "budget-1", name: "budget.xlsx", version: "v2", textVersion: 1, from: 34, to: 34, form: "line", locators: [{ kind: "row", sheetIndex: 1, sheet: "Budget", row: 32 }], basis: "text", shown: true, seen: "shown", reason: "row_prefix", quote: "Marketing: 412,000" };
  const nowhere: CitedSource = { key: "?:12-12", from: 12, to: 12, form: "line", locators: [{ kind: "document" }], basis: "none", shown: false, seen: "not_shown", candidates: [{ documentId: "budget-1", locator: { kind: "sheet", sheetIndex: 1, sheet: "Budget" } }, { documentId: "memo-1", locator: { kind: "line", line: 12 } }] };

  it("keeps a removed file's source as its key, file and range, removed: true, and drops locators, quote and candidates", () => {
    const pruned = pruneSources([live, gone], new Set(["memo-1"]));
    expect(pruned[0]).toEqual(live);
    expect(pruned[1]).toEqual({ key: "budget-1:34-34", documentId: "budget-1", name: "budget.xlsx", from: 34, to: 34, form: "line", removed: true });
    // Stored anchors still find their key.
    expect(pruned.map((source) => source.key)).toEqual(["memo-1:1-1", "budget-1:34-34"]);
  });

  it("drops the candidates of a removed file from a source with no document", () => {
    const [pruned] = pruneSources([nowhere], ["memo-1"]);
    expect((pruned as CitedSource).candidates).toEqual([{ documentId: "memo-1", locator: { kind: "line", line: 12 } }]);
    const [none] = pruneSources([nowhere], []);
    expect(none).not.toHaveProperty("candidates");
  });

  it("is pure and takes the guide's sources without quotes", () => {
    const stored = [{ ...gone, quote: undefined }].map(({ quote: _quote, ...rest }) => rest);
    const before = JSON.stringify(stored);
    const pruned = pruneSources(stored, []);
    expect(JSON.stringify(stored)).toBe(before);
    expect(pruned[0]).toEqual({ key: "budget-1:34-34", documentId: "budget-1", name: "budget.xlsx", from: 34, to: 34, form: "line", removed: true });
    // Again: the same.
    expect(pruneSources(pruned, [])).toEqual(pruned);
  });
});

describe("the guards: a removed stand-in stays as it is (E11)", () => {
  const standIn = removedStandIn(salaryRead.result);

  it("is never pointed to", () => {
    expect(alreadyShown(salaryRead, { call: salaryRead, result: standIn }, true)).toBeUndefined();
    expect(alreadyShown(salaryRead, { call: salaryRead, result: salaryRead.result })).toBeDefined();
  });

  it("is not evidence and has no shorter stand-in", () => {
    expect(evidenceOf(salaryRead, standIn)).toBeUndefined();
    expect(stubResult(salaryRead, standIn, true)).toBeUndefined();
  });

  it("is left alone by the stand-in of a stored workbook result, by laterResult and by compactToolTurns", () => {
    const workbook = { ...salaryRead, args: { document_id: "budget-1", start_line: 1 }, result: { document: "budget.xlsx", lines: "1-2", total_lines: 9, text: "1| ## Sheet 1: Budget\n2| Row 1: | a | b |" } };
    // The read itself, as 0.99.15 stored it, would get that stand-in.
    expect(needsStandIn(workbook.result, workbook)).toBe(true);
    const removed = removedStandIn(workbook.result);
    expect(needsStandIn(removed, workbook)).toBe(false);
    // Whatever a removed stand-in held, it stays as it is.
    expect(needsStandIn({ ...removed, text: workbook.result.text }, workbook)).toBe(false);
    expect(laterResult(removed, workbook)).toBe(removed);
    const pruned = pruneToolTurns([{ role: "tools", version: 1, calls: [workbook, salaryRead] }], []);
    expect(compactToolTurns(pruned)).toEqual(pruned);
  });

  it("goes through the three exporters as it is, with no word of the file", () => {
    const pruned = pruneToolTurns(turns, ["memo-1"]);
    for (const exported of [geminiToolTurns(pruned), openAiToolTurns(pruned), anthropicToolTurns(pruned)]) {
      const sent = JSON.stringify(exported);
      expect(sent).not.toContain("31,000");
      expect(sent).toContain("removed");
      expect(sent).toContain("The office opens at 9.");
    }
  });

  it("makes a pointer to it a \"Not run then\" stand-in, and is never counted as a result in full", () => {
    // A stored pointer on a live file of the same call in a later question, whose target was
    // removed: impossible by file, so the stand-in only matters as "not a result in full".
    const pointer = { id: "c9", name: "read_document", args: { document_id: "salary-1", start_line: 1 }, result: { document: "salary.txt", already_shown: true, note: "shown above" } };
    const messages = unpointed([
      { role: "user", parts: [{ text: "q1" }] },
      { role: "tools", calls: [salaryRead], answers: [{ call: salaryRead, result: standIn }] },
      { role: "assistant", parts: [{ text: "a1" }] },
      { role: "user", parts: [{ text: "q2" }] },
      { role: "tools", calls: [pointer], answers: [{ call: pointer, result: pointer.result }] },
      { role: "user", parts: [{ text: "q3" }] },
    ], true, 6);
    const round = messages[4] as { answers: Array<{ result: Record<string, unknown> }> };
    expect(round.answers[0]!.result.dropped).toBe(true);
  });
});
