// The fixes of 0.99.16's review, group "prompts-converter", that are of the resolver's sheet rule
// and the source tracker's keys (F1, F2, F3, F8, F69), each end to end, the answer citing with
// marks (0.99.17). The findings about the reading of citations written in prose (F4, F9, and the
// hider's side of F2, F3 and F69) went with the hider.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions } from "llm-large-files";
import { calls, fakeModel, says } from "./fake-model.js";
import { book, type Sheet } from "./workbook-fixtures.js";

async function askOver(sheets: Sheet[], answer: string, options: { id?: string; inlineTokens?: number; first?: ReturnType<typeof calls> } = {}) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: options.inlineTokens ?? 100_000 } });
  const workbook = await files.ingest({ id: options.id ?? "bk", name: "book.xlsx", bytes: await book(sheets) });
  const model = fakeModel([...(options.first ? [options.first] : []), says(answer)]);
  const result = await askWithFiles({ files, model, documentIds: [workbook.id], messages: [{ role: "user", text: "Compare" }], showCitations: false } as AskOptions);
  return { result, requests: model.requests, id: workbook.id };
}

describe("F1: sources are keyed by the sheet written too", () => {
  const SALES_COSTS: Sheet[] = [
    { name: "Sales", rows: [[1, ["Region", "Amount"]], [2, ["East", 1200]], [3, ["West", 900]], [4, ["North", 300]]] },
    { name: "Costs", rows: [[1, ["Item", "Cost"]], [2, ["Rent", 40]], [3, ["Power", 9]]] },
  ];

  it("Row 2 of Sales and Row 2 of Costs are two sources, each with its own row and quote", async () => {
    const { result } = await askOver(SALES_COSTS, "Sales East 1200 [[book.xlsx:Sales:Row 2]]. Costs Rent 40 [[book.xlsx:Costs:Row 2]].\n");
    const anchors = result.anchors ?? [];
    expect(new Set(anchors.flatMap((anchor) => anchor.sources)).size).toBe(2);
    const costs = result.sources!.find((source) => source.quote === "| Rent | 40 |");
    expect(costs).toBeDefined();
    expect(costs!.locators[0]).toMatchObject({ kind: "row", sheet: "Costs", row: 2 });
    const sales = result.sources!.find((source) => source.quote === "| East | 1200 |");
    expect(sales!.locators[0]).toMatchObject({ kind: "row", sheet: "Sales", row: 2 });
    // The second anchor opens the Costs source.
    const second = result.sources!.find((source) => source.key === anchors[1]!.sources[0]);
    expect(second).toBe(costs);
  });

  it("an L-number beside a sheet-qualified row of the same number are two sources", async () => {
    const { result } = await askOver(SALES_COSTS, "Rent 40 [[book.xlsx:L4]]. North 300 [[book.xlsx:Sales:Row 4]].\n");
    const anchors = result.anchors ?? [];
    expect(new Set(anchors.flatMap((anchor) => anchor.sources)).size).toBe(2);
    const second = result.sources!.find((source) => source.key === anchors[1]!.sources[0])!;
    expect(second.locators[0]).toMatchObject({ kind: "row", sheet: "Sales", row: 4 });
    expect(second.quote).toBe("| North | 300 |");
  });

  it("one citation with no sheet keeps the key of 0.99.15", async () => {
    const { result } = await askOver(SALES_COSTS, "Rent 40 [[book.xlsx:L4]].\n");
    expect(result.sources!.map((source) => source.key)).toEqual(["bk:4-4"]);
  });
});

describe("F2: a citation with no sheet does not take the sheet of a later citation", () => {
  it("end to end: the L-number of Costs row 2 keeps its source when a mark of a Sales row follows it", async () => {
    const sheets: Sheet[] = [
      { name: "Sales", rows: [[1, ["Item", "Amount"]], [2, ["Apples", 10]]] },
      { name: "Costs", rows: [[1, ["Item", "Amount"]], [2, ["Rent", 40]]] },
    ];
    const line = 9; // "Row 2: | Rent | 40 |" of Costs is line 9 of the text sent whole
    const alone = await askOver(sheets, `Rent costs 40 [[book.xlsx:L${line}]].\n`, { id: "b" });
    const paired = await askOver(sheets, `Rent costs 40 [[book.xlsx:L${line}]] [[book.xlsx:Sales:Row 2]].\n`, { id: "b" });
    expect(alone.result.sources![0]).toMatchObject({ quote: "| Rent | 40 |", locators: [{ kind: "row", sheet: "Costs", row: 2 }] });
    expect(paired.result.sources![0]!.locators).toEqual(alone.result.sources![0]!.locators);
  });
});

describe("F3: a list of rows after a sheet", () => {
  const SUMMARY_COSTS: Sheet[] = [
    { name: "Summary", rows: [[1, ["Item", "Amount"]], [2, ["Total", 170]], [3, ["Other", 5]]] },
    { name: "Costs", rows: [[1, ["Item", "Amount"]], [2, ["Rent", 100]], [3, ["Power", 70]]] },
  ];

  it("'[[book.xlsx:Costs:Row 2, Row 3]]' reads both as Costs rows", async () => {
    const { result } = await askOver(SUMMARY_COSTS, "Costs lines: Rent and Power [[book.xlsx:Costs:Row 2, Row 3]].\n");
    expect(result.anchors).toMatchObject([{ status: "resolved" }]);
    expect(result.sources).toMatchObject([
      { reason: "row_in_written_sheet", locators: [{ kind: "row", sheet: "Costs", row: 2 }] },
      { reason: "row_in_written_sheet", locators: [{ kind: "row", sheet: "Costs", row: 3 }] },
    ]);
  });
});

describe("F8: seen of a sheet-qualified workbook row", () => {
  const BOOK: Sheet[] = [
    // Sales long enough that the card's first lines end before Costs.
    { name: "Sales", rows: [[1, ["Region", "Amount"]], ...Array.from({ length: 80 }, (_, i): [number, Array<string | number>] => [i + 2, [`Region${i + 2}`, 100 + i]])] },
    { name: "Costs", rows: [[1, ["Item", "Cost"]], [2, ["Rent", 400]], [3, ["Power", 120]], [4, ["Water", 30]], [5, ["Staff", 9100]], [6, ["Misc", 15]], [7, ["Total", 9665]]] },
  ];

  it("a Costs row never read is not shown, though Sales row 5 was", async () => {
    const first = calls([{ id: "c1", name: "read_document", args: { document_id: "book", sheet: "Sales", start_row: 2, end_row: 6 } }]);
    const { result, requests } = await askOver(BOOK, "Staff cost 9100 [[book.xlsx:Costs:Row 5]].\n", { id: "book", inlineTokens: 10, first });
    expect(JSON.stringify(requests)).not.toContain("| Staff |");
    const source = result.sources![0]!;
    expect(source.locators).toEqual([expect.objectContaining({ kind: "row", row: 5, sheetIndex: 2 })]);
    expect(source.quote).toBeUndefined();
    expect(source.seen).toBe("not_shown");
    expect(source.shown).toBe(false);
  });

  it("the Sales row that was read is shown", async () => {
    const first = calls([{ id: "c1", name: "read_document", args: { document_id: "book", sheet: "Sales", start_row: 2, end_row: 6 } }]);
    const { result } = await askOver(BOOK, "Region5 is 103 [[book.xlsx:Sales:Row 5]].\n", { id: "book", inlineTokens: 10, first });
    const source = result.sources![0]!;
    expect(source.locators).toEqual([expect.objectContaining({ kind: "row", row: 5, sheetIndex: 1 })]);
    expect(source.seen).toBe("shown");
  });
});

describe("F69: sheet names with parentheses, commas or a leading symbol", () => {
  const SHEETS = ["Sales (2024)", "Q1 (draft)", "Sales, East", "€ costs", "💰 cash", "סיכום (סופי)", "Sales"];

  it("end to end: each goes with its mark, and its source names the sheet", async () => {
    const sheets: Sheet[] = SHEETS.map((name, index) => ({ name, rows: [[1, ["Item", "Value"]], [2, ["Coins", 50 + index]]] }));
    const answer = `${SHEETS.map((name, index) => `Value ${50 + index} [[book.xlsx:${name}:Row 2]].`).join(" ")}\n`;
    const { result } = await askOver(sheets, answer);
    expect(result.text).toBe(`${SHEETS.map((_, index) => `Value ${50 + index}.`).join(" ")}\n`);
    expect(result.sources!.map((source) => source.locators[0])).toMatchObject(SHEETS.map((sheet) => ({ kind: "row", sheet, row: 2 })));
  });
});
