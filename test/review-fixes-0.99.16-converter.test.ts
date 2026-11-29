// The fixes of 0.99.16's review, group "prompts-converter": the converter (the hider and the list
// reading of `attributedCitations`/`checkCitations`), the resolver's sheet rule and the source
// tracker's keys. Each finding reproduced (F1-F4, F8, F9, F69); the timing findings (F6, F43, F46)
// are in test/timing/converter-0.99.16.timing.test.ts.
import { describe, expect, it } from "vitest";
import { askWithFiles, attributedCitations, checkCitations, CitationHider, createLargeFiles, hideCitations, MemoryDocumentStore, type AskOptions, type Evidence, type HiderEntry } from "llm-large-files";
import { claimAround, deriveLocatorTables, KNOWN_TEXT_VERSIONS, resolveCitation } from "../src/locators.js";
import type { DocumentMeta } from "../src/types.js";
import { calls, fakeModel, says } from "./fake-model.js";
import { book, type Sheet } from "./workbook-fixtures.js";

const numbersOf = (entries: HiderEntry[]) => entries.filter((entry) => entry.kind !== "kept").flatMap((entry) => entry.numbers);

function hide(text: string, names: Record<string, string>, sheets: Record<string, string[]>, size = 0) {
  const hider = new CitationHider(names, [], { sheets });
  let shown = "";
  const pieces = size > 0 ? Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size)) : [text];
  for (const piece of pieces) shown += hider.push(piece);
  shown += hider.flush();
  return { shown, entries: hider.entries() };
}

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
    const { result } = await askOver(SALES_COSTS, "Sales East 1200 (book.xlsx, Sales, Row 2). Costs Rent 40 (book.xlsx, Costs, Row 2).\n");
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
    const { result } = await askOver(SALES_COSTS, "Rent 40 (book.xlsx L4). North 300 (book.xlsx, Sales, Row 4).\n");
    const anchors = result.anchors ?? [];
    expect(new Set(anchors.flatMap((anchor) => anchor.sources)).size).toBe(2);
    const second = result.sources!.find((source) => source.key === anchors[1]!.sources[0])!;
    expect(second.locators[0]).toMatchObject({ kind: "row", sheet: "Sales", row: 4 });
    expect(second.quote).toBe("| North | 300 |");
  });

  it("one citation with no sheet keeps the key of 0.99.15", async () => {
    const { result } = await askOver(SALES_COSTS, "Rent 40 (book.xlsx L4).\n");
    expect(result.sources!.map((source) => source.key)).toEqual(["bk:4-4"]);
  });
});

describe("F2: a citation with no sheet before it does not take the sheet of a later citation", () => {
  it("(book.xlsx L11, Sales Row 2): L11 has no sheet", () => {
    const { entries } = hide("Rent costs 40 (book.xlsx L11, Sales Row 2).", { b: "book.xlsx" }, { b: ["Sales", "Costs"] });
    const numbers = numbersOf(entries);
    expect(numbers[1]).toMatchObject({ from: 2, form: "row", sheet: "Sales" });
    expect(numbers[0]!.sheet).toBeUndefined();
  });

  it("(report.docx L4; book.xlsx, Sales, Row 2): the docx L4 has no sheet", () => {
    const { entries } = hide("Rent costs 40 (report.docx L4; book.xlsx, Sales, Row 2).", { r: "report.docx", b: "book.xlsx" }, { b: ["Sales", "Costs"] });
    const numbers = numbersOf(entries);
    expect(numbers[0]).toMatchObject({ from: 4, form: "line" });
    expect(numbers[0]!.sheet).toBeUndefined();
    expect(numbers[1]).toMatchObject({ from: 2, form: "row", sheet: "Sales" });
  });

  it("control: (book.xlsx Row 2, Sales) keeps the sheet written after it", () => {
    const { entries } = hide("Rent 40 (book.xlsx Row 2, Sales).", { b: "book.xlsx" }, { b: ["Sales", "Costs"] });
    expect(numbersOf(entries)).toEqual([{ from: 2, to: 2, form: "row", sheet: "Sales" }]);
  });

  it("end to end: the L-number of Costs row 2 keeps its source when a Sales row follows in the same brackets", async () => {
    const sheets: Sheet[] = [
      { name: "Sales", rows: [[1, ["Item", "Amount"]], [2, ["Apples", 10]]] },
      { name: "Costs", rows: [[1, ["Item", "Amount"]], [2, ["Rent", 40]]] },
    ];
    const line = 9; // "Row 2: | Rent | 40 |" of Costs is line 9 of the text sent whole
    const alone = await askOver(sheets, `Rent costs 40 (book.xlsx L${line}).\n`, { id: "b" });
    const paired = await askOver(sheets, `Rent costs 40 (book.xlsx L${line}, Sales Row 2).\n`, { id: "b" });
    expect(alone.result.sources![0]).toMatchObject({ quote: "| Rent | 40 |", locators: [{ kind: "row", sheet: "Costs", row: 2 }] });
    expect(paired.result.sources![0]!.locators).toEqual(alone.result.sources![0]!.locators);
  });
});

describe("F3: an English row list after a sheet", () => {
  const TEXT = [
    "## Sheet 1: Summary", "Columns: | A | B |", "Row 1: | Item | Amount |", "Row 2: | Total | 170 |", "Row 3: | Other | 5 |", "",
    "## Sheet 2: Costs", "Columns: | A | B |", "Row 1: | Item | Amount |", "Row 2: | Rent | 100 |", "Row 3: | Power | 70 |",
  ].join("\n");
  const SHEETS = ["Summary", "Costs"];
  const meta = {
    id: "bk", name: "book.xlsx", format: "xlsx", bytes: TEXT.length, textBytes: TEXT.length, lines: TEXT.split("\n").length, pages: 2,
    outline: SHEETS.map((name, index) => ({ line: TEXT.split("\n").indexOf(`## Sheet ${index + 1}: ${name}`) + 1, level: 1, title: `Sheet ${index + 1}: ${name}` })),
    textVersion: KNOWN_TEXT_VERSIONS.xlsx, wrappedLines: 0, estimatedTokens: 100, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-02-01T00:00:00.000Z",
  } as unknown as DocumentMeta;
  const t = deriveLocatorTables({ meta, text: TEXT });

  /** As SourceTracker.resolve does it: the hider's entry, each number's `written` from attributedCitations. */
  function resolveAll(raw: string) {
    const names = { bk: "book.xlsx" };
    const hider = new CitationHider(names, [], { sheets: { bk: SHEETS } });
    hider.push(raw);
    hider.flush();
    const entry = hider.entries().find((one) => one.kind !== "kept")!;
    const inSpan = attributedCitations(raw, names).filter((one) => one.start >= entry.span[0] && one.end <= entry.span[1]);
    const claim = claimAround(raw, entry.span[0], entry.span[1], [{ rawStart: entry.span[0], rawEnd: entry.span[1] }]);
    const group = entry.numbers.map((number) => {
      const read = inSpan.find((one) => one.from === number.from && one.to === number.to);
      return { documentId: "bk", ids: ["bk"], ...number, ...(read ? { written: raw.slice(read.start, read.end) } : {}) };
    });
    return group.map((citation) => ({ citation, found: resolveCitation({ citation, claim, group, tablesOf: () => t, documents: ["bk"] }) }));
  }

  it("'(book.xlsx, Costs, Row 2, Row 3)' reads both as Costs rows (control)", () => {
    const out = resolveAll("Costs lines: Rent and Power (book.xlsx, Costs, Row 2, Row 3).\n");
    expect(out.map((one) => one.found)).toMatchObject([
      { status: "resolved", reason: "row_in_written_sheet", locators: [{ kind: "row", sheet: "Costs", row: 2 }] },
      { status: "resolved", reason: "row_in_written_sheet", locators: [{ kind: "row", sheet: "Costs", row: 3 }] },
    ]);
  });

  it("'(book.xlsx, Costs, Rows 2, 3)' reads the later number as Costs row 3 too", () => {
    const out = resolveAll("Costs lines: Rent and Power (book.xlsx, Costs, Rows 2, 3).\n");
    expect(out.map((one) => one.citation)).toMatchObject([{ from: 2, sheet: "Costs", written: "Rows 2" }, { from: 3, sheet: "Costs", written: "3" }]);
    expect(out.map((one) => one.found)).toMatchObject([
      { status: "resolved", reason: "row_in_written_sheet", locators: [{ kind: "row", sheet: "Costs", row: 2 }] },
      { status: "resolved", reason: "row_in_written_sheet", locators: [{ kind: "row", sheet: "Costs", row: 3 }] },
    ]);
  });

  it("a Hebrew row list after a sheet still reads its later number by the cells", () => {
    const out = resolveAll("עלויות: Rent ו-Power (book.xlsx, Costs, שורות 2, 3).\n");
    expect(out.map((one) => one.citation)).toMatchObject([{ from: 2, sheet: "Costs" }, { from: 3, sheet: "Costs", written: "3" }]);
    expect(out[1]!.found).not.toMatchObject({ reason: "row_in_written_sheet" });
  });
});

describe("F4 and F9: a number after a citation in parentheses that is no list entry", () => {
  const names = { doc_log: "app.log" };
  const evidence: Evidence[] = [{ tool: "read_document", documentId: "doc_log", document: "app.log", lines: [[1200, 1210]] }];

  it("'3 times' is no line", () => {
    const check = checkCitations("The error repeated (app.log L1203, 3 times).", evidence, names);
    expect(check.unsupported).toEqual([]);
    expect(check.cited!.map((one) => [one.from, one.to])).toEqual([[1203, 1203]]);
  });

  it("'12 months' is no line", () => {
    const check = checkCitations("Fee is 5 (app.log L1203, 12 months).", evidence, names);
    expect(check.unsupported).toEqual([]);
  });

  it("a date is no range of lines", () => {
    const found = attributedCitations("It failed on (app.log L1203, 2024-03-01).", names);
    expect(found.map((one) => [one.from, one.to])).toEqual([[1203, 1203]]);
  });

  it("the hider keeps '3 times' as text", () => {
    expect(hideCitations("The error repeated (app.log L1203, 3 times).", names)).toContain("3 times");
  });

  it("F9: the hider keeps the date, and checkCitations cites only L1203", () => {
    const text = "Date (app.log L1203, 2024-03-01).";
    expect(hideCitations(text, names)).toBe("Date (2024-03-01).");
    expect(attributedCitations(text, names).map((one) => [one.from, one.to])).toEqual([[1203, 1203]]);
    const check = checkCitations(text, evidence, names);
    expect(check.cited!.map((one) => [one.from, one.to])).toEqual([[1203, 1203]]);
    expect(check.unsupported).toEqual([]);
  });

  it("real lists still read: in parentheses, after a plural word, and at the end", () => {
    const read = (text: string) => attributedCitations(text, names).map((one) => [one.from, one.to]);
    expect(read("Errors (app.log L96, 106).")).toEqual([[96, 96], [106, 106]]);
    expect(read("Errors (app.log L96, 106, 120-122).")).toEqual([[96, 96], [106, 106], [120, 122]]);
    expect(read("Errors (app.log L96, 106; L130).")).toEqual([[96, 96], [106, 106], [130, 130]]);
    expect(read("See app.log lines 96, 106 and 120-122 for it.")).toEqual([[96, 96], [106, 106], [120, 122]]);
    expect(read("Errors (app.log L96 and 106).")).toEqual([[96, 96], [106, 106]]);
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
    const { result, requests } = await askOver(BOOK, "Staff cost 9100 (book.xlsx, Costs, Row 5).\n", { id: "book", inlineTokens: 10, first });
    expect(JSON.stringify(requests)).not.toContain("| Staff |");
    const source = result.sources![0]!;
    expect(source.locators).toEqual([expect.objectContaining({ kind: "row", row: 5, sheetIndex: 2 })]);
    expect(source.quote).toBeUndefined();
    expect(source.seen).toBe("not_shown");
    expect(source.shown).toBe(false);
  });

  it("the Sales row that was read is shown", async () => {
    const first = calls([{ id: "c1", name: "read_document", args: { document_id: "book", sheet: "Sales", start_row: 2, end_row: 6 } }]);
    const { result } = await askOver(BOOK, "Region5 is 103 (book.xlsx, Sales, Row 5).\n", { id: "book", inlineTokens: 10, first });
    const source = result.sources![0]!;
    expect(source.locators).toEqual([expect.objectContaining({ kind: "row", row: 5, sheetIndex: 1 })]);
    expect(source.seen).toBe("shown");
  });
});

describe("F69: sheet names with parentheses, commas or a leading symbol", () => {
  const NAMES = { "book-1": "book.xlsx" };
  const SHEETS = ["Sales (2024)", "Q1 (draft)", "Sales, East", "€ costs", "💰 cash", "סיכום (סופי)", "Sales"];
  for (const sheet of SHEETS) {
    for (const size of [0, 1, 7]) {
      it(`${sheet} / push size ${size}`, () => {
        const { shown, entries } = hide(`Total is 5 (book.xlsx, ${sheet}, Row 8). Next.`, NAMES, { "book-1": SHEETS }, size);
        expect(shown).toBe("Total is 5. Next.");
        expect(numbersOf(entries)).toEqual([expect.objectContaining({ from: 8, to: 8, form: "row", sheet })]);
      });
    }
  }

  it("a parenthesis that only starts like a sheet name is shown as written", () => {
    for (const size of [0, 1, 7]) {
      const { shown } = hide("Total is 5 (book.xlsx, Sales (2023), Row 8). Next.", NAMES, { "book-1": SHEETS }, size);
      expect(shown).toContain("Sales (2023)");
    }
  });

  it("end to end: a symbol-leading sheet name goes with its citation", async () => {
    const { result } = await askOver([{ name: "💰 cash", rows: [[1, ["Item", "Value"]], [2, ["Coins", 52]]] }, { name: "Other", rows: [[1, ["A"]], [2, ["b"]]] }], "Value 52 (book.xlsx, 💰 cash, Row 2).\n");
    expect(result.text).toBe("Value 52.\n");
    expect(result.sources![0]!.locators[0]).toMatchObject({ kind: "row", sheet: "💰 cash", row: 2 });
  });
});
