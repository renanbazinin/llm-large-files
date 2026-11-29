// The text of an earlier answer as it goes back to the model (0.99.17): `assistantTurnOf` withholds
// an answer that used a removed file under "forget" (E9, E10), and otherwise makes the minimal edit
// of HISTORY-CITES (E13, unit u12): a citation every number of which a stored source on a file still
// there resolves stays as written; a workbook row is written in the current form "(file, Sheet, Row
// R)" while u1 is on; the rest is deleted with its separator, or put in the words the user saw when
// the answer needed the place. A record with no stored sources goes as stored, but citations of
// removed files whose name is known are deleted (E14). Names come from the sources and a names map (E15).
import { describe, expect, it } from "vitest";
import { askWithFiles, assistantTurnOf, createLargeFiles, hideCitations, MemoryDocumentStore, type AskOptions, type AssistantTurnOptions, type CitationAnchor, type CitedSource } from "llm-large-files";
import { fakeModel, says } from "llm-large-files/testing";
import { ALL_UNITS_OFF, ALL_UNITS_ON, UNITS, type Units } from "../src/units.js";
import { book } from "./workbook-fixtures.js";

const withUnits = (units: Units) => ({ [UNITS]: units }) as AssistantTurnOptions;

/** A stored source, resolved unless it says otherwise. */
const source = (documentId: string, name: string, from: number, to: number, more: Partial<CitedSource> = {}): CitedSource => ({
  key: `${documentId}:${from}-${to}`, documentId, name, from, to, form: "line", locators: [{ kind: "line", line: from }], basis: "text", shown: true, seen: "shown", ...more,
});
const anchor = (keys: string[], status: CitationAnchor["status"] = "resolved", at = 0): CitationAnchor => ({ at, requestId: "req_1", sources: keys, status, label: 1, kind: "removed" });

describe("forget: an answer that used a removed file is not sent (E9, E10)", () => {
  const record = {
    modelText: "Dana earns 31,000 (salary.txt L1).",
    text: "Dana earns 31,000.",
    usedDocumentIds: ["salary-1"],
    sources: [source("salary-1", "salary.txt", 1, 1)],
    anchors: [anchor(["salary-1:1-1"], "resolved", 17)],
  };

  it("sends a fixed stand-in with the file's name JSON-quoted, and roles keep alternating", () => {
    const turn = assistantTurnOf(record, new Set(["memo-1"]));
    expect(turn).toEqual({ role: "assistant", text: '[This answer is not shown: it used a file that was removed ("salary.txt").]' });
    expect(JSON.stringify(turn)).not.toContain("31,000");
  });

  it("takes the name from the names map when no source has it, and says \"a file that was removed\" with none", () => {
    const bare = { modelText: record.modelText, usedDocumentIds: ["salary-1"] };
    expect(assistantTurnOf(bare, [], "forget", { names: { "salary-1": "salary\".txt" } })!.text).toBe('[This answer is not shown: it used a file that was removed ("salary\\".txt").]');
    expect(assistantTurnOf(bare, [])!.text).toBe("[This answer is not shown: it used a file that was removed.]");
    expect(assistantTurnOf({ ...bare, usedDocumentIds: ["salary-1", "contract-1"] }, [], "forget", { names: new Map([["salary-1", "salary.txt"]]) })!.text).toBe('[This answer is not shown: it used files that were removed ("salary.txt").]');
  });

  it("keeps an answer whose files are all still there, and sets usedDocumentIds so askWithFiles can withhold it later", () => {
    const turn = assistantTurnOf(record, ["salary-1"]);
    expect(turn).toEqual({ role: "assistant", text: record.modelText, usedDocumentIds: ["salary-1"] });
  });

  it("\"keep\" sends the answer, with the removed file's citation deleted, and no usedDocumentIds", () => {
    const turn = assistantTurnOf(record, [], "keep");
    expect(turn).toEqual({ role: "assistant", text: "Dana earns 31,000." });
  });

  it("gives nothing for a record without an answer, and the shown text for one stored before modelText", () => {
    expect(assistantTurnOf({ usedDocumentIds: [] }, [])).toBeUndefined();
    expect(assistantTurnOf({ text: "At 9 (memo.txt L1).", usedDocumentIds: ["memo-1"] }, ["memo-1"])).toEqual({ role: "assistant", text: "At 9 (memo.txt L1).", usedDocumentIds: ["memo-1"] });
  });

  it("refuses a mode that is not one", () => {
    expect(() => assistantTurnOf(record, [], "drop" as "keep")).toThrow(TypeError);
  });
});

describe("HISTORY-CITES: the minimal edit (E13, u12)", () => {
  const budget = source("budget-1", "budget.xlsx", 34, 34, { locators: [{ kind: "row", sheetIndex: 1, sheet: "Budget", row: 32 }], reason: "row_prefix" });
  const range = source("budget-1", "budget.xlsx", 40, 42, { locators: [{ kind: "row", sheetIndex: 1, sheet: "Budget", row: 38, toRow: 40 }] });
  const policy = source("policy-1", "policy.docx", 17, 17, { locators: [{ kind: "section", numbering: "4.2" }] });
  const live = ["budget-1", "policy-1", "log-1", "orders-1"];

  it("rewrites a resolved workbook L-citation to the current form, and keeps other resolved forms as written", () => {
    const record = {
      modelText: "Marketing spent 412,000 (budget.xlsx L34); rows L40-L42 hold the rest (budget.xlsx L40-L42). Leave is 12 days (policy-1 L17).",
      text: "Marketing spent 412,000; rows L40-L42 hold the rest. Leave is 12 days.",
      sources: [budget, range, policy],
      anchors: [anchor(["budget-1:34-34"]), anchor(["budget-1:40-42"]), anchor(["policy-1:17-17"])],
    };
    expect(assistantTurnOf(record, live, "keep")!.text).toBe("Marketing spent 412,000 (budget.xlsx, Budget, Row 32); rows L40-L42 hold the rest (budget.xlsx, Budget, Rows 38-40). Leave is 12 days (policy-1 L17).");
  });

  it("keeps workbook rows as written while u1 is off, and the whole text as stored with u12 off", () => {
    const record = { modelText: "Marketing spent 412,000 (budget.xlsx L34). Unknown (L999).", text: "Marketing spent 412,000. Unknown.", sources: [budget], anchors: [anchor(["budget-1:34-34"])] };
    expect(assistantTurnOf(record, live, "keep", withUnits({ ...ALL_UNITS_ON, u1: false, u2: false }))!.text).toBe("Marketing spent 412,000 (budget.xlsx L34). Unknown.");
    expect(assistantTurnOf(record, live, "keep", withUnits({ ...ALL_UNITS_ON, u12: false }))!.text).toBe(record.modelText);
    expect(assistantTurnOf(record, live, "keep", withUnits(ALL_UNITS_OFF))!.text).toBe(record.modelText);
  });

  it("deletes, with its separator, a citation of no file in a chat of two (the recorded chat-log-orders case), an ambiguous one and one past the end", () => {
    const record = {
      modelText: "There are 51 errors (e.g., L17280, L25680). The total is 9 (budget.xlsx L7). Late ones (budget.xlsx L900).",
      text: "There are 51 errors. The total is 9. Late ones.",
      sources: [source("?", "", 17280, 17280, { key: "?:17280-17280", documentId: undefined, name: undefined }), source("budget-1", "budget.xlsx", 7, 7, { locators: [{ kind: "sheet", sheetIndex: 1, sheet: "Budget" }], candidates: [{ documentId: "budget-1", locator: { kind: "row", sheetIndex: 1, row: 5 } }] }), source("budget-1", "budget.xlsx", 900, 900, { locators: [{ kind: "document" }], seen: "past_end", shown: false })],
      anchors: [anchor(["?:17280-17280", "?:25680-25680"], "unresolved"), anchor(["budget-1:7-7"], "ambiguous"), anchor(["budget-1:900-900"], "unresolved")],
    };
    expect(assistantTurnOf(record, live, "keep")!.text).toBe("There are 51 errors. The total is 9. Late ones.");
  });

  it("keeps a citation that named no file when its stored sources tied it to one file (0.99.16's recording of chat-log-orders)", () => {
    const log = (line: number) => source("log-1", "payments-service.log", line, line, { reason: "no_name_content_one+line_and_time" });
    const record = {
      modelText: "There are 37 errors (e.g., L17280, L25680).",
      text: "There are 37 errors.",
      sources: [log(17280), log(25680)],
      anchors: [anchor(["log-1:17280-17280", "log-1:25680-25680"])],
    };
    expect(assistantTurnOf(record, live, "keep", { names: { "log-1": "payments-service.log", "orders-1": "orders.csv" } })!.text).toBe(record.modelText);
    // Not once the file is gone.
    expect(assistantTurnOf(record, ["orders-1"], "keep", { names: { "log-1": "payments-service.log", "orders-1": "orders.csv" } })!.text).toBe("There are 37 errors.");
  });

  it("puts a needed place it cannot keep into words, never a form with no number", () => {
    const removed = { modelText: "ראו (salary.txt L1) לפרטים.", text: "ראו שורה 1 לפרטים.", sources: [source("salary-1", "salary.txt", 1, 1)], anchors: [{ ...anchor(["salary-1:1-1"]), kind: "converted" as const }] };
    expect(assistantTurnOf(removed, live, "keep")!.text).toBe("ראו שורה 1 לפרטים.");
    const ambiguous = {
      modelText: "The amount is in (budget.xlsx L7).",
      text: "The amount is in line 7.",
      sources: [source("budget-1", "budget.xlsx", 7, 7, { locators: [{ kind: "sheet", sheetIndex: 1, sheet: "Budget" }] })],
      anchors: [{ ...anchor(["budget-1:7-7"], "ambiguous"), kind: "converted" as const }],
    };
    const text = assistantTurnOf(ambiguous, live, "keep")!.text;
    expect(text).toBe("The amount is in line 7.");
    expect(text).not.toMatch(/\(budget\.xlsx(, Budget)?\)/);
  });

  it("leaves a form the user saw as it was written (a word of the file, kept by the hider then)", () => {
    const record = { modelText: "The scan shows a disc at (L4-L5).", text: "The scan shows a disc at (L4-L5).", sources: [], anchors: [] };
    expect(assistantTurnOf(record, live, "keep")!.text).toBe(record.modelText);
  });

  it("is pure: the record is not changed", () => {
    const record = { modelText: "Spent 412,000 (budget.xlsx L34).", text: "Spent 412,000.", sources: [budget], anchors: [anchor(["budget-1:34-34"])] };
    const before = JSON.stringify(record);
    assistantTurnOf(record, live, "keep");
    expect(JSON.stringify(record)).toBe(before);
  });
});

describe("a record with no stored sources (E14) and the names of removed files (E15)", () => {
  it("goes as stored, but a citation of a removed file whose name is known is deleted", () => {
    const record = { modelText: "The penalty is 10,000 (contract.txt L1); Dana earns 31,000 (salary.txt L1). See (L4-L5).", usedDocumentIds: ["contract-1", "salary-1"] };
    const names = { "contract-1": "contract.txt", "salary-1": "salary.txt" };
    expect(assistantTurnOf(record, ["contract-1"], "keep", { names })!.text).toBe("The penalty is 10,000 (contract.txt L1); Dana earns 31,000. See (L4-L5).");
    // Without the name it cannot be read as a citation of that file, and stays (E15's reason).
    expect(assistantTurnOf(record, ["contract-1"], "keep")!.text).toBe(record.modelText);
  });
});

/** A small budget workbook: a title row and a header row, so Excel row R is text line R + 2 (sheet heading, columns). */
async function budgetLibrary() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const rows: Array<[number, Array<string | number>]> = [[1, ["Budget 2026 (thousands)"]], [2, ["Dept", "Q1", "Q2"]], ...Array.from({ length: 10 }, (_, i): [number, Array<string | number>] => [i + 3, [`Dept ${i + 1}`, 100 + i, 200 + i]])];
  const meta = await files.ingest({ id: "budget-1", name: "budget.xlsx", bytes: await book([{ name: "Budget", rows }, { name: "Notes", rows: [[1, ["n"]], [2, ["x"]]] }]) });
  return { files, meta };
}

describe("on records askWithFiles stored", () => {
  it("re-reads a 0.99.16 Row citation to the key of its stored source, so it is kept as written", async () => {
    const { files, meta } = await budgetLibrary();
    const model = fakeModel([says("Dept 4 spent 103 (budget.xlsx, Budget, Row 6).")]);
    const result = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Dept 4 Q1?" }], citationMarkers: "remove" });
    expect(result.sources?.map((one) => one.key)).toEqual(["budget-1:6-6"]);
    expect(result.usedDocumentIds).toEqual(["budget-1"]);
    const turn = assistantTurnOf(result, [meta.id]);
    expect(turn).toEqual({ role: "assistant", text: result.modelText, usedDocumentIds: ["budget-1"] });
  });

  it("a 2-question workbook chat: the 0.99.15 L-citation goes back as a Row citation the converter reads, and nothing like \"(file, Sheet)\" reaches the text shown", async () => {
    const { files, meta } = await budgetLibrary();
    const first = await askWithFiles({ files, model: fakeModel([says("Dept 4 spent 103 (budget.xlsx L8).")]), documentIds: [meta.id], messages: [{ role: "user", text: "Dept 4 Q1?" }], citationMarkers: "remove", ...withUnits(ALL_UNITS_OFF) } as AskOptions);
    expect(first.sources?.[0]?.locators).toEqual([{ kind: "row", sheetIndex: 1, sheet: "Budget", row: 6 }]);
    const turn = assistantTurnOf(first, [meta.id])!;
    expect(turn.text).toBe("Dept 4 spent 103 (budget.xlsx, Budget, Row 6).");
    // The converter of 0.99.16 reads the form it was written in (D13), sheet and all.
    expect(hideCitations(turn.text, { [meta.id]: meta.name }, [], { sheets: { [meta.id]: ["Budget", "Notes"] } })).toBe("Dept 4 spent 103.");
    // The second question, as a model that copies the form of its history would answer it.
    const model = fakeModel([says("And Dept 5 spent 104 (budget.xlsx, Budget, Row 7).")]);
    const second = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Dept 4 Q1?" }, ...first.toolTurns, turn, { role: "user", text: "And Dept 5?" }], citationMarkers: "remove" });
    expect(JSON.stringify(model.requests[0]!.messages)).toContain("(budget.xlsx, Budget, Row 6)");
    expect(second.text).toBe("And Dept 5 spent 104.");
    expect(second.text).not.toMatch(/budget\.xlsx|Budget\)|Row \d/);
    expect(second.sources?.[0]).toMatchObject({ key: "budget-1:7-7", form: "row", locators: [{ kind: "row", sheet: "Budget", row: 7 }] });
  });
});

describe("a citation that names two files (G20)", () => {
  const modelText = "Pay and leave are set (memo.txt L3; salary.txt L1).";
  it("stays when both files are live and each number resolves on its own file (E13)", () => {
    const record = { modelText, usedDocumentIds: ["m-1", "s-1"], sources: [source("m-1", "memo.txt", 3, 3), source("s-1", "salary.txt", 1, 1)], anchors: [anchor(["m-1:3-3", "s-1:1-1"], "resolved", 22)] };
    expect(assistantTurnOf(record, ["m-1", "s-1"], "keep")!.text).toBe(modelText);
  });
  it("goes when the second file is removed, with sources (E13)", () => {
    const record = { modelText, usedDocumentIds: ["m-1", "s-1"], sources: [source("m-1", "memo.txt", 3, 3), source("m-1", "memo.txt", 1, 1), source("s-1", "salary.txt", 1, 1, { removed: true } as Partial<CitedSource>)], anchors: [anchor(["m-1:3-3", "s-1:1-1"], "resolved", 22)] };
    expect(assistantTurnOf(record, ["m-1"], "keep")!.text).toBe("Pay and leave are set.");
  });
  it("goes when the second file is removed and there are no sources (E14)", () => {
    const text = assistantTurnOf({ modelText, usedDocumentIds: ["m-1"] }, ["m-1"], "keep", { names: { "m-1": "memo.txt", "s-1": "salary.txt" } })!.text;
    expect(text).toBe("Pay and leave are set.");
  });
});

describe("E14 does not guess the file of a citation (G21)", () => {
  it("a name that a live file shares: the citation stays, whatever the order of the names", () => {
    const record = { modelText: "Old salary 31,000 (salary.txt L1)." };
    const a = assistantTurnOf(record, ["s-2"], "keep", { names: { "s-1": "salary.txt", "s-2": "salary.txt" } })!.text;
    const b = assistantTurnOf(record, ["s-2"], "keep", { names: { "s-2": "salary.txt", "s-1": "salary.txt" } })!.text;
    expect(a).toBe(record.modelText);
    expect(b).toBe(record.modelText);
  });
  it("a citation by the removed file's ID still goes", () => {
    const text = assistantTurnOf({ modelText: "Old salary 31,000 (salary-1 L1)." }, ["salary-2"], "keep", { names: { "salary-1": "salary.txt", "salary-2": "salary.txt" } })!.text;
    expect(text).toBe("Old salary 31,000.");
  });
  it("a bare (L3) is not pinned to the one removed name", () => {
    expect(assistantTurnOf({ modelText: "Leave is 12 days (L3)." }, ["m-1"], "keep", { names: { "s-1": "salary.txt" } })!.text).toBe("Leave is 12 days (L3).");
  });
  it("a citation that names the one removed file still goes", () => {
    expect(assistantTurnOf({ modelText: "Old salary 31,000 (salary.txt L1)." }, ["m-1"], "keep", { names: { "s-1": "salary.txt" } })!.text).toBe("Old salary 31,000.");
  });
});

describe("a resolved citation written in a second form (G25)", () => {
  const pay = source("pay-1", "משכורות.txt", 1, 1);
  it("keeps 'שורה 1' after 'L1' of the same line of a text file", () => {
    const modelText = "השכר 31,000 (משכורות.txt L1), וכך גם הבונוס (משכורות.txt שורה 1).";
    const record = { modelText, text: "השכר 31,000, וכך גם הבונוס.", usedDocumentIds: ["pay-1"], sources: [pay], anchors: [anchor(["pay-1:1-1"], "resolved", 10), anchor(["pay-1:1-1"], "resolved", 40)] };
    expect(assistantTurnOf(record, ["pay-1"], "keep")!.text).toBe(modelText);
  });
  it("keeps the same in L form both times (control)", () => {
    const modelText = "השכר 31,000 (משכורות.txt L1), וכך גם הבונוס (משכורות.txt L1).";
    const record = { modelText, text: "x", usedDocumentIds: ["pay-1"], sources: [pay], anchors: [anchor(["pay-1:1-1"], "resolved", 10), anchor(["pay-1:1-1"], "resolved", 40)] };
    expect(assistantTurnOf(record, ["pay-1"], "keep")!.text).toBe(modelText);
  });
});
