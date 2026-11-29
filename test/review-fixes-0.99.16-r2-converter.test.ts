// Round 2 of 0.99.16's review, group "prompts-converter": regressions and gaps of the round-1 fixes
// F2 (the sheet written after a citation), F4 (a list that does not end well) and F9 (dates).
import { describe, expect, it } from "vitest";
import { askWithFiles, attributedCitations, checkCitations, CitationHider, createLargeFiles, hideCitations, MemoryDocumentStore, type AskOptions, type Evidence, type HiderEntry } from "llm-large-files";
import { fakeModel, says } from "./fake-model.js";
import { book, type Sheet } from "./workbook-fixtures.js";

const numbersOf = (entries: HiderEntry[]) => entries.filter((entry) => entry.kind !== "kept").flatMap((entry) => entry.numbers);

describe("R2-prompts-converter-1: each citation keeps the sheet written after it", () => {
  function hide(text: string) {
    const hider = new CitationHider({ b: "book.xlsx" }, [], { sheets: { b: ["Sales", "Costs"] } });
    hider.push(text);
    hider.flush();
    return numbersOf(hider.entries());
  }
  const SHEETS: Sheet[] = [
    { name: "Sales", rows: [[1, ["Region", "Amount"]], [2, ["East", 1200]], [3, ["West", 900]]] },
    { name: "Costs", rows: [[1, ["Item", "Cost"]], [2, ["Rent", 40]], [3, ["Power", 9]]] },
  ];
  async function askOver(answer: string) {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 100_000 } });
    const workbook = await files.ingest({ id: "bk", name: "book.xlsx", bytes: await book(SHEETS) });
    const model = fakeModel([says(answer)]);
    return askWithFiles({ files, model, documentIds: [workbook.id], messages: [{ role: "user", text: "Compare" }], showCitations: false } as AskOptions);
  }

  for (const text of [
    "(book.xlsx Row 2, Costs; Row 3, Sales)",
    "(book.xlsx, שורה 2 בגיליון Costs, שורה 3 בגיליון Sales)",
    "(book.xlsx Row 2 of Costs, Row 3 of Sales)",
    "(book.xlsx Row 2 in Costs and Row 3 in Sales)",
  ]) {
    it(`each citation takes its own sheet: ${text}`, () => {
      const numbers = hide(`The cost ${text}.`);
      expect(numbers[0]).toMatchObject({ from: 2, sheet: "Costs" });
      expect(numbers[1]).toMatchObject({ from: 3, sheet: "Sales" });
    });
  }

  it("(book.xlsx Row 2, Costs; L9): Row 2 keeps Costs", () => {
    const numbers = hide("The cost (book.xlsx Row 2, Costs; L9).");
    expect(numbers[0]).toMatchObject({ from: 2, sheet: "Costs" });
  });

  it("end to end (book.xlsx Row 2, Costs; L9)", async () => {
    const result = await askOver("The cost (book.xlsx Row 2, Costs; L9).\n");
    const row2 = result.sources!.find((source) => source.key.startsWith("bk:2-2"))!;
    expect(row2.locators[0]).toMatchObject({ kind: "row", sheet: "Costs", row: 2 });
    expect(row2.quote).toBe("| Rent | 40 |");
  });

  it("controls of F2 hold: (book.xlsx L11, Sales Row 2) and a list after a sheet", () => {
    const first = hide("Rent (book.xlsx L11, Sales Row 2).");
    expect(first[0]!.sheet).toBeUndefined();
    expect(first[1]).toMatchObject({ from: 2, sheet: "Sales" });
    const list = hide("Rent (book.xlsx, Costs, Row 2, Row 3).");
    expect(list).toMatchObject([{ from: 2, sheet: "Costs" }, { from: 3, sheet: "Costs" }]);
    const before = hide("Rent (book.xlsx, Costs, Row 2; Sales, Row 3).");
    expect(before).toMatchObject([{ from: 2, sheet: "Costs" }, { from: 3, sheet: "Sales" }]);
  });
});

describe("R2-prompts-converter-2: a list that ends in other words keeps its entries, as the hider does", () => {
  const names = { l: "app.log" };
  const evidence: Evidence[] = [{ tool: "read_document", documentId: "l", document: "app.log", lines: [[1200, 1205]] }];
  const read = (text: string) => attributedCitations(text, names).map((one) => [one.from, one.to]);
  function hiderNumbers(text: string) {
    const hider = new CitationHider(names, []);
    let shown = hider.push(text);
    shown += hider.flush();
    return { shown, numbers: numbersOf(hider.entries()).map((n) => [n.from, n.to]) };
  }

  for (const text of ["Done (app.log L1203, 1209, וכו׳).", "Done (app.log L1203, 1209, etc.).", "Done (app.log L1203, 1209…).", "Failed twice (app.log L1203, 1209, 2 times)."]) {
    it(text, () => {
      const h = hiderNumbers(text);
      const check = checkCitations(text, evidence, names);
      expect(read(text)).toEqual(h.numbers);
      expect(read(text)).toEqual([[1203, 1203], [1209, 1209]]);
      expect(check.unsupported.map((u: any) => u.line ?? u.from)).toEqual([1209]);
    });
  }

  it("F4 still holds: (app.log L1203, 3 times) has no list", () => {
    const text = "Failed (app.log L1203, 3 times).";
    expect(read(text)).toEqual([[1203, 1203]]);
    expect(checkCitations(text, evidence, names).unsupported).toEqual([]);
  });
});

describe("R2-prompts-converter-3: a date or a year-month after a list is the answer's words", () => {
  const names = { doc_log: "app.log" };
  const evidence: Evidence[] = [{ tool: "read_document", documentId: "doc_log", document: "app.log", lines: [[1200, 1205]] }];

  for (const head of ["lines", "שורות"]) {
    it(`after plural head '${head}', a full date is not lines 3-2024`, () => {
      const text = `Disk filled up (app.log ${head} 1203-1204, 2024-03-01).`;
      const check = checkCitations(text, evidence, names);
      expect(hideCitations(text, names)).toBe("Disk filled up (2024-03-01).");
      expect(attributedCitations(text, names).map((o) => [o.from, o.to])).toEqual([[1203, 1204]]);
      expect(check.cited!.map((o) => [o.from, o.to])).toEqual([[1203, 1204]]);
      expect(check.unsupported).toEqual([]);
    });
  }

  it("a year-month after L1203 is kept and no range", () => {
    const text = "Disk filled up (app.log L1203, 2024-03).";
    const hider = new CitationHider(names, [], {});
    const shown = hider.push(text) + hider.flush();
    expect(shown).toBe("Disk filled up (2024-03).");
    expect(numbersOf(hider.entries()).map((n) => [n.from, n.to])).toEqual([[1203, 1203]]);
    const check = checkCitations(text, evidence, names);
    expect(check.cited!.map((o) => [o.from, o.to])).toEqual([[1203, 1203]]);
    expect(check.unsupported).toEqual([]);
  });

  it("a range of lines in a list stays a range", () => {
    const text = "Disk filled up (app.log L1203, 1204-1205).";
    expect(attributedCitations(text, names).map((o) => [o.from, o.to])).toEqual([[1203, 1203], [1204, 1205]]);
    expect(hideCitations(text, names)).toBe("Disk filled up.");
  });
});
