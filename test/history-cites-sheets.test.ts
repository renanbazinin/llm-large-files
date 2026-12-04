import { describe, expect, it } from "vitest";
import { askWithFiles, assistantTurnOf, createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { fakeModel, says } from "llm-large-files/testing";
import { book } from "./workbook-fixtures.js";

async function twoSheets() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const rows = (title: string, word: string, base: number): Array<[number, Array<string | number>]> => [[1, [title]], [2, [word, "Q1", "Q2"]], ...Array.from({ length: 10 }, (_, i): [number, Array<string | number>] => [i + 3, [`${word} ${i + 1}`, base + i, base + 100 + i]])];
  const meta = await files.ingest({ id: "budget-1", name: "budget.xlsx", bytes: await book([{ name: "Budget", rows: rows("Budget 2026 (thousands)", "Dept", 100) }, { name: "Costs", rows: rows("Costs 2026 (thousands)", "Item", 500) }]) });
  return { files, meta };
}

describe("I2: HISTORY-CITES and '@<sheet>' keys", () => {
  it("(a) keeps a resolved mark of the second sheet", async () => {
    const { files, meta } = await twoSheets();
    const result = await askWithFiles({ files, model: fakeModel([says("Item 4 cost 503 [[budget.xlsx:Costs:Row 6]].")]), documentIds: [meta.id], messages: [{ role: "user", text: "Item 4?" }], citationMarkers: "remove" });
    expect(result.sources?.map((s) => s.key)).toEqual(["budget-1:6-6@Costs"]);
    expect(result.anchors?.every((a) => a.status === "resolved")).toBe(true);
    expect(assistantTurnOf(result, [meta.id], "keep")!.text).toBe("Item 4 cost 503 [[budget.xlsx:Costs:Row 6]].");
  });
  it("(b) keeps each sheet's own name when the same row is cited on both", async () => {
    const { files, meta } = await twoSheets();
    const answer = "Dept 4 spent 103 [[budget.xlsx:Budget:Row 6]] and item 4 cost 503 [[budget.xlsx:Costs:Row 6]].";
    const result = await askWithFiles({ files, model: fakeModel([says(answer)]), documentIds: [meta.id], messages: [{ role: "user", text: "Item 4?" }], citationMarkers: "remove" });
    expect(assistantTurnOf(result, [meta.id], "keep")!.text).toBe(answer);
  });
});

describe("a mark that names a sheet and no file", () => {
  const record = { modelText: "Item 4 cost 503 [[Costs:Row 6]].", usedDocumentIds: ["budget-1"] };
  const names = { "budget-1": "budget.xlsx", "memo-1": "memo.txt" };

  it("is of the workbook that has the sheet, by the sheet names given: it goes with the workbook", () => {
    const sheets = { "budget-1": ["Budget", "Costs"] };
    expect(assistantTurnOf(record, ["memo-1"], "keep", { names, sheets })!.text).toBe("Item 4 cost 503.");
    expect(assistantTurnOf(record, ["budget-1", "memo-1"], "keep", { names, sheets })!.text).toBe(record.modelText);
    // With no sheet names it is no mark, and stays as written.
    expect(assistantTurnOf(record, ["memo-1"], "keep", { names })!.text).toBe(record.modelText);
  });

  it("goes with its workbook when the answer used other files too, and so does the mark after it", () => {
    const two = { modelText: "Dept 4 spent 103 [[Budget:Row 6]]. Next [[Row 7]]. See [[memo.txt:L2]].", usedDocumentIds: ["budget-1", "memo-1"] };
    const sheets = { "budget-1": ["Budget", "Notes"] };
    expect(assistantTurnOf(two, ["memo-1"], "keep", { names, sheets })!.text).toBe("Dept 4 spent 103. Next. See [[memo.txt:L2]].");
    expect(assistantTurnOf(two, ["budget-1"], "keep", { names, sheets })!.text).toBe("Dept 4 spent 103 [[Budget:Row 6]]. Next [[Row 7]]. See.");
  });
});
