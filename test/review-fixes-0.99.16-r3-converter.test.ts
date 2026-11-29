// Round 3 of 0.99.16's review, group "prompts-converter": what the round-2 fixes R2-prompts-converter-1
// (the sheet written after its citation) and R2-prompts-converter-2 (list endings) left or broke.
import { describe, expect, it } from "vitest";
import { askWithFiles, attributedCitations, checkCitations, CitationHider, createLargeFiles, MemoryDocumentStore, type AskOptions, type Evidence, type HiderEntry } from "llm-large-files";
import { fakeModel, says } from "./fake-model.js";
import { book, type Sheet } from "./workbook-fixtures.js";

const numbersOf = (entries: HiderEntry[]) => entries.filter((entry) => entry.kind !== "kept").flatMap((entry) => entry.numbers);

describe("R3-prompts-converter-1: a sheet joined to its citation by 'in'/'of'/'בגיליון' stays with it when more citations follow", () => {
  function hide(text: string) {
    const hider = new CitationHider({ b: "book.xlsx" }, [], { sheets: { b: ["Sales", "Costs"] } });
    hider.push(text);
    hider.flush();
    return numbersOf(hider.entries());
  }
  const SHEETS: Sheet[] = [
    { name: "Sales", rows: [[1, ["Region", "Amount"]], [2, ["East", 1200]], [3, ["West", 900]], [4, ["North", 5]]] },
    { name: "Costs", rows: [[1, ["Item", "Cost"]], [2, ["Rent", 40]], [3, ["Power", 9]], [4, ["Tax", 3]]] },
  ];
  for (const text of [
    "(book.xlsx Row 2 in Costs and Row 3 in Sales, Row 4)",
    "(book.xlsx Row 2 of Costs and Row 3 of Sales and Row 4)",
    "(book.xlsx Row 2 of Costs, Row 3 of Sales and Row 4)",
    "(book.xlsx, שורה 2 בגיליון Costs ושורה 3 בגיליון Sales, שורה 4)",
  ]) {
    it(`sheet after each citation, then one more: ${text}`, () => {
      const numbers = hide(`The cost ${text}.`);
      expect(numbers[0]).toMatchObject({ from: 2, sheet: "Costs" });
      expect(numbers[1]).toMatchObject({ from: 3, sheet: "Sales" });
      expect(numbers[2]!.sheet).toBeUndefined();
    });
  }
  it("a line citation after it: (book.xlsx Row 2 in Costs and Row 3 in Sales; L9)", () => {
    const numbers = hide("The cost (book.xlsx Row 2 in Costs and Row 3 in Sales; L9).");
    expect(numbers[0]).toMatchObject({ from: 2, sheet: "Costs" });
    expect(numbers[1]).toMatchObject({ from: 3, sheet: "Sales" });
  });
  it("control: same shape without the trailing citation", () => {
    const numbers = hide("The cost (book.xlsx Row 2 in Costs and Row 3 in Sales).");
    expect(numbers[0]).toMatchObject({ from: 2, sheet: "Costs" });
    expect(numbers[1]).toMatchObject({ from: 3, sheet: "Sales" });
  });
  it("controls of round 2 still hold", () => {
    expect(hide("The cost (book.xlsx Row 2, Costs; Row 3, Sales).").map((n) => n.sheet)).toEqual(["Costs", "Sales"]);
    expect(hide("The cost (book.xlsx, Costs, Row 2, Row 3).").map((n) => n.sheet)).toEqual(["Costs", "Costs"]);
    expect(hide("The cost (book.xlsx L11, Sales Row 2).").map((n) => n.sheet)).toEqual([undefined, "Sales"]);
  });
  it("end to end: the chip of Row 3 quotes Sales", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 100_000 } });
    const workbook = await files.ingest({ id: "bk", name: "book.xlsx", bytes: await book(SHEETS) });
    const model = fakeModel([says("Compare (book.xlsx Row 2 in Costs and Row 3 in Sales, Row 4).\n")]);
    const result = await askWithFiles({ files, model, documentIds: [workbook.id], messages: [{ role: "user", text: "Compare" }], showCitations: false } as AskOptions);
    const row3 = result.sources!.find((s) => s.key.startsWith("bk:3-3"))!;
    expect(row3.locators[0]).toMatchObject({ kind: "row", sheet: "Sales", row: 3 });
    expect(row3.quote).toBe("| West | 900 |");
    const row2 = result.sources!.find((s) => s.key.startsWith("bk:2-2"))!;
    expect(row2.locators[0]).toMatchObject({ kind: "row", sheet: "Costs", row: 2 });
  });
});

describe("R3-prompts-converter-2 and -3: list endings, as the hider reads them", () => {
  const names = { l: "app.log" };
  const evidence: Evidence[] = [{ tool: "read_document", documentId: "l", document: "app.log", lines: [[1200, 1205]] }];
  const read = (text: string) => attributedCitations(text, names).map((one) => [one.from, one.to]);
  function hider(text: string) {
    const h = new CitationHider(names, []);
    const shown = h.push(text) + h.flush();
    return { shown, numbers: numbersOf(h.entries()).map((n) => [n.from, n.to]) };
  }
  for (const text of ["Failed (app.log שורה 1203, 1209 וכולל שגיאות).", "Failed (app.log שורה 1203, 1209 וכולם נכשלו)."]) {
    it(`a word starting with וכו is no etc.: ${text}`, () => {
      const h = hider(text);
      expect(h.numbers).toEqual([[1203, 1203]]);
      expect(h.shown).toContain("1209");
      expect(read(text)).toEqual(h.numbers);
      expect(checkCitations(text, evidence, names).unsupported).toEqual([]);
    });
  }
  for (const text of ["Failed (app.log שורה 1203, 1209 וכו׳).", "Failed (app.log שורה 1203, 1209 וכו')."]) {
    it(`control, a real etc.: ${text}`, () => {
      expect(read(text)).toEqual(hider(text).numbers);
    });
  }
  for (const text of ["Done (app.log L1203, 1209.)", "Failed. (See app.log L1203, 1209.)"]) {
    it(`a list closed by '.' before the bracket keeps its last entry: ${text}`, () => {
      const h = hider(text);
      expect(h.numbers).toEqual([[1203, 1203], [1209, 1209]]);
      expect(h.shown).not.toContain("1209");
      expect(read(text)).toEqual(h.numbers);
      expect(checkCitations(text, evidence, names).unsupported.map((u) => u.line)).toEqual([1209]);
    });
  }
  it("controls: a sentence period with no bracket after it does not end a list", () => {
    // "(x L1203, 3 times)" holds no list; "(x L1203, 3. Then)" is no closing either.
    expect(read("Failed (app.log L1203, 3 times).")).toEqual([[1203, 1203]]);
  });
});
