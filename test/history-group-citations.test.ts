// A citation that names two files in an earlier answer (0.99.17 review r2, I2): HISTORY-CITES (E13,
// unit u12) ties each number of the group to the file written beside it. Another file's
// unresolved source of the same number does not take a resolved group out, and a workbook's line
// citation inside the group goes back in the current form "(file, Sheet, Row R)" while u1 is on
// (decision 102), as it does alone.
import { describe, expect, it } from "vitest";
import { askWithFiles, assistantTurnOf, createLargeFiles, MemoryDocumentStore, type AskOptions, type AssistantTurnOptions, type CitationAnchor, type CitedSource } from "llm-large-files";
import { fakeModel, says } from "llm-large-files/testing";
import { ALL_UNITS_ON, UNITS, type Units } from "../src/units.js";
import { book } from "./workbook-fixtures.js";

const source = (documentId: string, name: string, from: number, to: number, more: Partial<CitedSource> = {}): CitedSource => ({
  key: `${documentId}:${from}-${to}`, documentId, name, from, to, form: "line", locators: [{ kind: "line", line: from }], basis: "text", shown: true, seen: "shown", ...more,
});
const anchor = (keys: string[], status: CitationAnchor["status"] = "resolved", at = 0): CitationAnchor => ({ at, requestId: "req_1", sources: keys, status, label: 1, kind: "removed" });
const withUnits = (units: Units) => ({ [UNITS]: units }) as AssistantTurnOptions;

describe("I2-1: a two-file citation and another file's unresolved source of the same number", () => {
  const modelText = "Pay and leave are set (memo.txt L3; salary.txt L1). Bonus (salary.txt L3).";
  const record = {
    modelText, usedDocumentIds: ["m-1", "s-1"],
    sources: [source("m-1", "memo.txt", 3, 3), source("s-1", "salary.txt", 1, 1), source("s-1", "salary.txt", 3, 3, { locators: [{ kind: "document" }] } as Partial<CitedSource>)],
    anchors: [anchor(["m-1:3-3", "s-1:1-1"], "resolved", 22), anchor(["s-1:3-3"], "unresolved", 60)],
  };

  it("keeps the resolved group without the second citation (control)", () => {
    const control = { ...record, modelText: "Pay and leave are set (memo.txt L3; salary.txt L1).", sources: record.sources.slice(0, 2), anchors: record.anchors.slice(0, 1) };
    expect(assistantTurnOf(control, ["m-1", "s-1"], "keep")!.text).toBe(control.modelText);
  });

  it("keeps the resolved group; only the unresolved (salary.txt L3) goes", () => {
    expect(assistantTurnOf(record, ["m-1", "s-1"], "keep")!.text).toBe("Pay and leave are set (memo.txt L3; salary.txt L1). Bonus.");
  });

  it("still deletes the group when its own number is unresolved on the file written beside it", () => {
    const own = { ...record, modelText: "Pay and leave are set (memo.txt L3; salary.txt L1). Bonus (memo.txt L1).", sources: [...record.sources.slice(0, 2), source("m-1", "memo.txt", 1, 1)], anchors: [anchor(["m-1:3-3", "s-1:1-1"], "resolved", 22), anchor(["s-1:1-1", "m-1:1-1"], "unresolved", 60)] };
    expect(assistantTurnOf(own, ["m-1", "s-1"], "keep")!.text).toBe("Pay and leave are set. Bonus.");
  });

  it("looks a number written after both names up in both files", () => {
    const both = { ...record, modelText: "Pay and leave are set (memo.txt and salary.txt L3).", anchors: [anchor(["m-1:3-3", "s-1:3-3"], "resolved", 22), anchor(["s-1:3-3"], "unresolved", 60)] };
    expect(assistantTurnOf(both, ["m-1", "s-1"], "keep")!.text).toBe("Pay and leave are set.");
  });
});

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const rows: Array<[number, Array<string | number>]> = [[1, ["Budget 2026 (thousands)"]], [2, ["Dept", "Q1", "Q2"]], ...Array.from({ length: 10 }, (_, i): [number, Array<string | number>] => [i + 3, [`Dept ${i + 1}`, 100 + i, 200 + i]])];
  const budget = await files.ingest({ id: "budget-1", name: "budget.xlsx", bytes: await book([{ name: "Budget", rows }, { name: "Notes", rows: [[1, ["n"]], [2, ["x"]]] }]) });
  const memo = await files.ingest({ id: "memo-1", name: "memo.txt", bytes: new TextEncoder().encode("Memo\nTasks\nTask 3 is due day 12.\nTask 4 is due day 20.\n") });
  return { files, budget, memo };
}
const ask = async (answer: string) => {
  const { files, budget, memo } = await library();
  const result = await askWithFiles({ files, model: fakeModel([says(answer)]), documentIds: [budget.id, memo.id], messages: [{ role: "user", text: "Dept 4 Q1 and task 3?" }], citationMarkers: "remove", [UNITS]: ALL_UNITS_ON } as AskOptions);
  return { result, live: [budget.id, memo.id] };
};

describe("I2-2: a workbook L citation inside a two-file group (decision 102)", () => {
  it("alone: rewritten to the Row form (control)", async () => {
    const { result, live } = await ask("Dept 4 spent 103 (budget.xlsx L8). Task 3 is due day 12 (memo.txt L3).");
    expect(assistantTurnOf(result, live, "keep")!.text).toContain("(budget.xlsx, Budget, Row 6)");
  });

  it("in a group: the workbook part goes in the Row form, the text file's part as written", async () => {
    const { result, live } = await ask("Dept 4 spent 103 and task 3 is due day 12 (budget.xlsx L8; memo.txt L3).");
    expect(assistantTurnOf(result, live, "keep")!.text).toBe("Dept 4 spent 103 and task 3 is due day 12 (budget.xlsx, Budget, Row 6; memo.txt L3).");
  });

  it("in a group, second: the same", async () => {
    const { result, live } = await ask("Task 3 is due day 12 and dept 4 spent 103 (memo.txt L3; budget.xlsx L8).");
    expect(assistantTurnOf(result, live, "keep")!.text).toBe("Task 3 is due day 12 and dept 4 spent 103 (memo.txt L3; budget.xlsx, Budget, Row 6).");
  });

  it("with u1 off the group stays as written", async () => {
    const { result, live } = await ask("Dept 4 spent 103 and task 3 is due day 12 (budget.xlsx L8; memo.txt L3).");
    expect(assistantTurnOf(result, live, "keep", withUnits({ ...ALL_UNITS_ON, u1: false, u2: false }))!.text).toBe("Dept 4 spent 103 and task 3 is due day 12 (budget.xlsx L8; memo.txt L3).");
  });
});

// Round 3 (R3-1-1): a number whose file's name is written after it ("line 8 of budget.xlsx", "L8
// budget.xlsx", "שורה 8 בקובץ budget.xlsx") goes with that file, as the hider attributes it, not
// with the file of the number before it.
describe("R3-1-1: a two-file group whose name comes after the number", () => {
  for (const answer of [
    "Task 3 is due day 12 and dept 4 spent 103 (memo.txt L3; line 8 of budget.xlsx).",
    "Task 3 is due day 12 and dept 4 spent 103 (memo.txt L3; L8 budget.xlsx).",
    "Task 3 is due day 12 and dept 4 spent 103 (memo.txt L3; L8 in budget.xlsx).",
    "משימה 3 ביום 12, מחלקה 4 103 (memo.txt שורה 3; שורה 8 בקובץ budget.xlsx).",
  ]) it(`keeps the resolved group: ${answer}`, async () => {
    const { result, live } = await ask(answer);
    const text = assistantTurnOf(result, live, "keep")!.text;
    expect(text).toContain("memo.txt");
    expect(text).toContain("budget.xlsx");
    expect(text).not.toContain("Row 3");
  });
  for (const answer of [
    "Dept 1 spent 100 (budget.xlsx L3). Dept 4 spent 103 and task 3 is due day 12 (budget.xlsx L8; line 3 of memo.txt).",
    "Dept 1 spent 100 (budget.xlsx L3). Dept 4 spent 103 and task 3 is due day 12 (budget.xlsx L8; L3 memo.txt).",
  ]) it(`keeps memo.txt in the group: ${answer}`, async () => {
    const { result, live } = await ask(answer);
    const text = assistantTurnOf(result, live, "keep")!.text;
    expect(text).not.toContain("Row 6, Row 3");
    expect(text.split("task 3 is due day 12")[1]).toContain("memo.txt");
  });
  it("a number with its name after it, then one more of that file, goes in the Row form as one run", async () => {
    const { result, live } = await ask("Task 3 is due day 12 and depts 4 and 5 spent 103 and 104 (memo.txt L3; L8 budget.xlsx, L9).");
    const text = assistantTurnOf(result, live, "keep")!.text;
    expect(text).toContain("memo.txt");
    expect(text).toContain("budget.xlsx");
    expect(text).not.toMatch(/budget\.xlsx.*budget\.xlsx/);
  });
});

// Round 3 review: a name after a number counts as its own only when nothing parts them (no comma,
// semicolon or sentence end): in "(budget.xlsx L8, L9; memo.txt L3)" L9 is budget.xlsx's, as its
// stored source says, though the hider's nearer-name rule reads memo.txt for it.
describe("R3-review: a name after a separator is not the number's own", () => {
  for (const [answer, expected] of [
    ["Dept 4 and 5 spent 103 and 104, task 3 day 12 (budget.xlsx L8, L9; memo.txt L3).", "Dept 4 and 5 spent 103 and 104, task 3 day 12 (budget.xlsx, Budget, Row 6, Row 7; memo.txt L3)."],
    ["Dept 4 and 5 spent 103 and 104, task 3 day 12 (budget.xlsx L8 and L9; memo.txt L3).", "Dept 4 and 5 spent 103 and 104, task 3 day 12 (budget.xlsx, Budget, Row 6, Row 7; memo.txt L3)."],
    ["Dept 4 and 5 spent 103 and 104, task 3 day 12 (budget.xlsx L8, L9, memo.txt L3).", "Dept 4 and 5 spent 103 and 104, task 3 day 12 (budget.xlsx, Budget, Row 6, Row 7, memo.txt L3)."],
  ]) it(`keeps the group: ${answer}`, async () => {
    const { result, live } = await ask(answer!);
    expect(assistantTurnOf(result, live, "keep")!.text).toBe(expected);
  });
});
