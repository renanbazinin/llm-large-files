// The text of an earlier answer as it goes back to the model (0.99.17): `assistantTurnOf` withholds
// an answer that used a removed file under "forget" (E9, E10), and otherwise makes the edit of
// HISTORY-CITES (E13). Since 0.99.17 it reads the answer's citation marks alone: a mark of a file
// still there stays as the model wrote it; a mark of a removed file is taken out, with the spaces
// before it; a mark that names no file is of the file of the mark before it, or of the one document
// the answer used. An answer stored before 0.99.17 cites in brackets, "(salary.txt L1)": that is
// not read, and goes back as stored. Names come from the sources and a names map (E14, E15).
import { describe, expect, it } from "vitest";
import { askWithFiles, assistantTurnOf, createLargeFiles, MemoryDocumentStore, type CitationAnchor, type CitedSource } from "llm-large-files";
import { fakeModel, says } from "llm-large-files/testing";
import { book } from "./workbook-fixtures.js";


/** A stored source, resolved unless it says otherwise. */
const source = (documentId: string, name: string, from: number, to: number, more: Partial<CitedSource> = {}): CitedSource => ({
  key: `${documentId}:${from}-${to}`, documentId, name, from, to, form: "line", locators: [{ kind: "line", line: from }], basis: "text", shown: true, seen: "shown", ...more,
});
const anchor = (keys: string[], status: CitationAnchor["status"] = "resolved", at = 0): CitationAnchor => ({ at, requestId: "req_1", sources: keys, status, label: 1, kind: "removed" });

describe("forget: an answer that used a removed file is not sent (E9, E10)", () => {
  const record = {
    modelText: "Dana earns 31,000 [[salary.txt:L1]].",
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

  it("\"keep\" sends the answer, with the removed file's mark taken out, and no usedDocumentIds", () => {
    const turn = assistantTurnOf(record, [], "keep");
    expect(turn).toEqual({ role: "assistant", text: "Dana earns 31,000." });
  });

  it("\"keep\" takes out a removed file's mark written with one bracket on each side too (0.99.19), and leaves one of a file still there as written", () => {
    const both = {
      modelText: "Dana earns 31,000 [salary.txt:L1], as the memo says [memo.txt:L2].",
      usedDocumentIds: ["salary-1", "memo-1"],
      sources: [source("salary-1", "salary.txt", 1, 1), source("memo-1", "memo.txt", 2, 2)],
    };
    expect(assistantTurnOf(both, ["memo-1"], "keep")).toMatchObject({ role: "assistant", text: "Dana earns 31,000, as the memo says [memo.txt:L2]." });
  });

  it("gives nothing for a record without an answer, and the shown text for one stored before modelText", () => {
    expect(assistantTurnOf({ usedDocumentIds: [] }, [])).toBeUndefined();
    expect(assistantTurnOf({ text: "At 9 (memo.txt L1).", usedDocumentIds: ["memo-1"] }, ["memo-1"])).toEqual({ role: "assistant", text: "At 9 (memo.txt L1).", usedDocumentIds: ["memo-1"] });
  });

  it("refuses a mode that is not one", () => {
    expect(() => assistantTurnOf(record, [], "drop" as "keep")).toThrow(TypeError);
  });
});

describe("HISTORY-CITES: the marks of an earlier answer (E13)", () => {
  const budget = source("budget-1", "budget.xlsx", 34, 34, { locators: [{ kind: "row", sheetIndex: 1, sheet: "Budget", row: 32 }], reason: "row_prefix" });
  const range = source("budget-1", "budget.xlsx", 40, 42, { locators: [{ kind: "row", sheetIndex: 1, sheet: "Budget", row: 38, toRow: 40 }] });
  const policy = source("policy-1", "policy.docx", 17, 17, { locators: [{ kind: "section", numbering: "4.2" }] });
  const live = ["budget-1", "policy-1", "log-1", "orders-1"];

  it("leaves a mark of a file still there as the model wrote it: rows of a sheet, and lines of a file named by its ID", () => {
    const record = {
      modelText: "Marketing spent 412,000 [[budget.xlsx:Budget:Row 32]]; the rest is below [[budget.xlsx:Budget:Row 38-40]]. Leave is 12 days [[policy-1:L17]].",
      text: "Marketing spent 412,000; the rest is below. Leave is 12 days.",
      sources: [budget, range, policy],
      anchors: [anchor(["budget-1:34-34"]), anchor(["budget-1:40-42"]), anchor(["policy-1:17-17"])],
    };
    expect(assistantTurnOf(record, live, "keep")!.text).toBe(record.modelText);
  });

  it("a mark that names no file is of the file of the mark before it", () => {
    const record = { modelText: "Dana earns 31,000 [[salary.txt:L1]], with a bonus [[L4]]. Leave is 12 days [[memo.txt:L3]], and more in May [[L5]]." };
    const names = { "s-1": "salary.txt", "m-1": "memo.txt" };
    expect(assistantTurnOf(record, ["m-1"], "keep", { names })!.text).toBe("Dana earns 31,000, with a bonus. Leave is 12 days [[memo.txt:L3]], and more in May [[L5]].");
    expect(assistantTurnOf(record, ["s-1", "m-1"], "keep", { names })!.text).toBe(record.modelText);
  });

  it("a mark that names no file, with none before it, is of the one document the answer used", () => {
    const record = { modelText: "There are 37 errors [[L17280, L25680]].", text: "There are 37 errors.", usedDocumentIds: ["log-1"] };
    const names = { "log-1": "payments-service.log", "orders-1": "orders.csv" };
    expect(assistantTurnOf(record, live, "keep", { names })!.text).toBe(record.modelText);
    // Not once the file is gone.
    expect(assistantTurnOf(record, ["orders-1"], "keep", { names })!.text).toBe("There are 37 errors.");
  });

  it("a mark that names no file stays when nothing says whose it is", () => {
    const names = { "log-1": "payments-service.log", "orders-1": "orders.csv" };
    const two = { modelText: "There are 37 errors [[L17280, L25680]].", usedDocumentIds: ["log-1", "orders-1"] };
    expect(assistantTurnOf(two, ["orders-1"], "keep", { names })!.text).toBe(two.modelText);
    expect(assistantTurnOf({ modelText: two.modelText }, ["orders-1"], "keep", { names })!.text).toBe(two.modelText);
  });

  it("sends an old citation in brackets back as stored, also one of a removed file", () => {
    const record = {
      modelText: "Dana earns 31,000 (salary.txt L1). The scan shows a disc at (L4-L5).",
      text: "Dana earns 31,000. The scan shows a disc at (L4-L5).",
      usedDocumentIds: ["salary-1"],
      sources: [source("salary-1", "salary.txt", 1, 1)],
      anchors: [anchor(["salary-1:1-1"], "resolved", 17)],
    };
    expect(assistantTurnOf(record, [], "keep")!.text).toBe(record.modelText);
    expect(assistantTurnOf(record, ["salary-1"], "keep")!.text).toBe(record.modelText);
  });

  it("is pure: the record is not changed", () => {
    const record = { modelText: "Spent 412,000 [[budget.xlsx:Budget:Row 32]].", text: "Spent 412,000.", sources: [budget], anchors: [anchor(["budget-1:34-34"])] };
    const before = JSON.stringify(record);
    assistantTurnOf(record, live, "keep");
    assistantTurnOf(record, [], "keep");
    expect(JSON.stringify(record)).toBe(before);
  });
});

describe("a record with no stored sources (E14) and the names of removed files (E15)", () => {
  it("goes as stored, but a mark of a removed file whose name is known is taken out", () => {
    const record = { modelText: "The penalty is 10,000 [[contract.txt:L1]]; Dana earns 31,000 [[salary.txt:L1]]. See (L4-L5).", usedDocumentIds: ["contract-1", "salary-1"] };
    const names = { "contract-1": "contract.txt", "salary-1": "salary.txt" };
    expect(assistantTurnOf(record, ["contract-1"], "keep", { names })!.text).toBe("The penalty is 10,000 [[contract.txt:L1]]; Dana earns 31,000. See (L4-L5).");
    // Without the name it cannot be read as a mark of that file, and stays (E15's reason).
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
  it("a mark of a row of a file still there goes back as the model wrote it", async () => {
    const { files, meta } = await budgetLibrary();
    const model = fakeModel([says("Dept 4 spent 103 [[budget.xlsx:Budget:Row 6]].")]);
    const result = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Dept 4 Q1?" }], citationMarkers: "remove" });
    expect(result.sources?.map((one) => one.key)).toEqual(["budget-1:6-6@Budget"]);
    expect(result.usedDocumentIds).toEqual(["budget-1"]);
    const turn = assistantTurnOf(result, [meta.id]);
    expect(turn).toEqual({ role: "assistant", text: result.modelText, usedDocumentIds: ["budget-1"] });
    expect(turn!.text).toBe("Dept 4 spent 103 [[budget.xlsx:Budget:Row 6]].");
  });

  it("a 2-question workbook chat: the mark goes back as written, and the mark of the next answer is read", async () => {
    const { files, meta } = await budgetLibrary();
    const first = await askWithFiles({ files, model: fakeModel([says("Dept 4 spent 103 [[budget.xlsx:L8]].")]), documentIds: [meta.id], messages: [{ role: "user", text: "Dept 4 Q1?" }], citationMarkers: "remove" });
    expect(first.sources?.[0]?.locators).toEqual([{ kind: "row", sheetIndex: 1, sheet: "Budget", row: 6 }]);
    const turn = assistantTurnOf(first, [meta.id])!;
    expect(turn.text).toBe("Dept 4 spent 103 [[budget.xlsx:L8]].");
    // The second question, as a model that copies the form of its history would answer it.
    const model = fakeModel([says("And Dept 5 spent 104 [[budget.xlsx:L9]].")]);
    const second = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Dept 4 Q1?" }, ...first.toolTurns, turn, { role: "user", text: "And Dept 5?" }], citationMarkers: "remove" });
    expect(JSON.stringify(model.requests[0]!.messages)).toContain("[[budget.xlsx:L8]]");
    expect(second.text).toBe("And Dept 5 spent 104.");
    expect(second.sources?.[0]).toMatchObject({ key: "budget-1:9-9", form: "line", locators: [{ kind: "row", sheet: "Budget", row: 7 }] });
  });
});

describe("the file of a mark is not guessed (G21)", () => {
  it("a name that a live file shares: the mark stays, whatever the order of the names", () => {
    const record = { modelText: "Old salary 31,000 [[salary.txt:L1]]." };
    const a = assistantTurnOf(record, ["s-2"], "keep", { names: { "s-1": "salary.txt", "s-2": "salary.txt" } })!.text;
    const b = assistantTurnOf(record, ["s-2"], "keep", { names: { "s-2": "salary.txt", "s-1": "salary.txt" } })!.text;
    expect(a).toBe(record.modelText);
    expect(b).toBe(record.modelText);
  });
  it("a mark by the removed file's ID still goes", () => {
    const text = assistantTurnOf({ modelText: "Old salary 31,000 [[salary-1:L1]]." }, ["salary-2"], "keep", { names: { "salary-1": "salary.txt", "salary-2": "salary.txt" } })!.text;
    expect(text).toBe("Old salary 31,000.");
  });
  it("a mark with no file is not pinned to the one removed name", () => {
    expect(assistantTurnOf({ modelText: "Leave is 12 days [[L3]]." }, ["m-1"], "keep", { names: { "s-1": "salary.txt" } })!.text).toBe("Leave is 12 days [[L3]].");
  });
  it("a mark that names the one removed file still goes", () => {
    expect(assistantTurnOf({ modelText: "Old salary 31,000 [[salary.txt:L1]]." }, ["m-1"], "keep", { names: { "s-1": "salary.txt" } })!.text).toBe("Old salary 31,000.");
  });
});
