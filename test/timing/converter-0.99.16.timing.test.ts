// The timing fixes of 0.99.16's review, group "prompts-converter": the hider's sheet names (F6),
// the list reading after a citation (F43) and the hider on a long blank run (F46). The other
// findings of the group are in test/review-fixes-0.99.16-converter.test.ts.
import { describe, expect, it } from "vitest";
import { attributedCitations, checkCitations, CitationHider, hideCitations } from "llm-large-files";

function time(fn: () => unknown): number {
  const began = performance.now();
  fn();
  return performance.now() - began;
}

describe("F6: the hider with many sheet names", () => {
  const names = { d1: "sales.xlsx" };
  const sheetList = (n: number) => Array.from({ length: n }, (_, i) => `Region ${i} Totals`);
  const para = Array.from({ length: 20 }, (_, i) => `Revenue in the north grew by ${i + 3} percent (sales.xlsx, Region ${i} Totals, Row ${i + 8}) and costs fell (sales.xlsx L${i + 40}). `).join("");

  function run(text: string, sheets?: Record<string, string[]>, piece = 4) {
    const began = performance.now();
    const hider = new CitationHider(names, [], { wholeAnswer: false, ...(sheets ? { sheets } : {}) });
    let out = "";
    for (let i = 0; i < text.length; i += piece) out += hider.push(text.slice(i, i + piece));
    out += hider.flush();
    return { ms: performance.now() - began, out };
  }

  it("streams an answer over a 400-sheet workbook within 2x of the same answer with no sheets", () => {
    const text = para.repeat(4);
    run(text);
    run(text, { d1: sheetList(400) }); // warm up
    const base = Math.min(run(text).ms, run(text).ms);
    const withSheets = run(text, { d1: sheetList(400) });
    const ms = Math.min(withSheets.ms, run(text, { d1: sheetList(400) }).ms);
    // The sheet names are hidden with their citations.
    expect(withSheets.out).not.toContain("Totals");
    expect(ms).toBeLessThan(base * 2);
  });

  it("streams 10 KB over five workbooks of 1,000 sheets each in under 3 s", () => {
    const many = { d1: "sales.xlsx", d2: "b.xlsx", d3: "c.xlsx", d4: "d.xlsx", d5: "e.xlsx" };
    const sheets = Object.fromEntries(Object.keys(many).map((id, w) => [id, Array.from({ length: 1_000 }, (_, i) => `Book${w} Sheet ${i}`)]));
    const text = para.repeat(5).slice(0, 10_000);
    const ms = time(() => {
      const hider = new CitationHider(many, [], { wholeAnswer: false, sheets });
      for (let i = 0; i < text.length; i += 4) hider.push(text.slice(i, i + 4));
      hider.flush();
    });
    expect(ms).toBeLessThan(3_000);
  });
});

describe("F43: list entries after a head stay linear on long blank runs", () => {
  for (const [label, blank] of [["spaces", " "], ["newlines", "\n"]] as const) {
    it(`checkCitations on 'lines 1,' + 40000 ${label} finishes under 200 ms`, () => {
      const text = "lines 1," + blank.repeat(40_000) + "x";
      checkCitations("lines 1, 2", [], { d1: "x.csv" }); // warm up
      expect(time(() => checkCitations(text, [], { d1: "x.csv" }))).toBeLessThan(200);
    });
    it(`attributedCitations on 'Rows 1,' + 40000 ${label} finishes under 200 ms`, () => {
      const text = "Rows 1," + blank.repeat(40_000) + "x";
      expect(time(() => attributedCitations(text, { d1: "x.csv" }))).toBeLessThan(200);
    });
    it(`attributedCitations on '(x.csv L1,' + 40000 ${label} finishes under 200 ms`, () => {
      const text = "(x.csv L1," + blank.repeat(40_000) + "x)";
      expect(time(() => attributedCitations(text, { d1: "x.csv" }))).toBeLessThan(200);
    });
  }
});

describe("F46: the hider on a long blank run after a citation head", () => {
  for (const [label, text, names] of [
    ["L1 + 50k spaces", "L1" + " ".repeat(50_000) + "x", { d1: "x.csv" }],
    ["(x.xlsx Sheet + 50k spaces", "(x.xlsx Sheet " + " ".repeat(50_000) + "1", { d1: "x.xlsx" }],
  ] as const) {
    it(`${label} finishes in under 300 ms`, () => {
      const ms = time(() => hideCitations(text, names as Record<string, string>));
      expect(ms).toBeLessThan(300);
    });
  }
});
