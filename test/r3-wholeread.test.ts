// Review round 3 of 0.99.16. R3-wholeread-1: the group rewrite of R2-wholeread-1 kept only what the
// converter's own reader saw, and erased the citations the hider reads besides ("Row 5", a bare
// number after "and"). R3-wholeread-2: a bare number of another part after a list joiner
// ("(L120 and 250)", the converter's own "(lines 120 and 250)" → "(L120 and 250)") stayed a chip.
import { describe, expect, it } from "vitest";
import { convertNoteCitations, type NoteScope } from "../src/note-citations.js";
import { CitationHider } from "../src/citations.js";

const part = (from: number, to: number, sheetRows?: boolean): NoteScope => ({
  parts: [{ from, to }],
  failed: [],
  lineCount: 300,
  words: (a, b, language) => (language === "he" ? `<מקום ${a}-${b}>` : `<place ${a}-${b}>`),
  ...(sheetRows !== undefined ? { sheetRows } : {}),
});

const hiderOf = (text: string): Array<{ form: string; from: number; to: number }> => {
  const hider = new CitationHider({ "f-1": "f.txt" }, [], { wholeAnswer: false });
  hider.push(text);
  hider.flush();
  return hider.drainEntries().flatMap((entry: any) => (entry.numbers ?? []).map((n: any) => ({ form: n.form, from: n.from, to: n.to })));
};
/** The hider's line chips outside the part 100-200 (a row is no line of the file). */
const outside = (text: string) => hiderOf(text).filter(({ form, from, to }) => form === "line" && (from < 100 || to > 200)).map(({ from, to }) => [from, to]);

describe("R3-wholeread-1: the group rewrite keeps what the hider reads besides the converter's runs", () => {
  for (const sheetRows of [false, true]) {
    it(`keeps a Row chip (sheetRows ${sheetRows})`, async () => {
      const one = await convertNoteCitations("Fee (L250, Row 5).", part(100, 200, sheetRows));
      expect(one.text).toBe("Fee (Row 5).");
      expect(hiderOf(one.text)).toEqual([{ form: "row", from: 5, to: 5 }]);
      expect(one.checked).toMatchObject({ kept: 0, dropped: { otherPart: 1 } });
      const two = await convertNoteCitations("Fee (L120 and Row 5 and L250).", part(100, 200, sheetRows));
      expect(two.text).toBe("Fee (L120, Row 5).");
      expect(hiderOf(two.text)).toEqual([{ form: "line", from: 120, to: 120 }, { form: "row", from: 5, to: 5 }]);
      expect(outside(two.text)).toEqual([]);
      expect(two.checked).toMatchObject({ kept: 1, dropped: { otherPart: 1 } });
    });

    for (const text of ["Fee (L250 and 120).", "Fee (L250 ו-120).", "Fee (L250 or 120).", "Fee (L250 & 120)."]) {
      it(`keeps the part's bare number of the list: ${text} (sheetRows ${sheetRows})`, async () => {
        const result = await convertNoteCitations(text, part(100, 200, sheetRows));
        expect(result.text).toBe("Fee (L120).");
        expect(result.checked).toMatchObject({ kept: 1, dropped: { otherPart: 1 } });
      });
    }
  }
});

const CASES: Array<[string, number, string]> = [
  ["Fee (L120 and 250).", 1, "Fee (L120)."],
  ["Fee (L120 & 250).", 1, "Fee (L120)."],
  ["Fee (L120 ו-250).", 1, "Fee (L120)."],
  ["Fee (L120 או 250).", 1, "Fee (L120)."],
  ["Fee (L120, 250 and 260).", 2, "Fee (L120)."],
  ["Fee (lines 120 and 250).", 1, "Fee (L120)."],
  ["Fee (שורות 120 ו-250).", 1, "Fee (L120)."],
  ["Fee (L250 and 260).", 2, "Fee."],
];

describe("R3-wholeread-2: a bare number of another part after a list joiner is dropped and counted", () => {
  for (const [text, dropped, expected] of CASES) {
    it(text, async () => {
      const result = await convertNoteCitations(text, part(100, 200));
      expect(outside(result.text)).toEqual([]);
      expect(result.checked.dropped.otherPart).toBe(dropped);
      expect(result.text).toBe(expected);
    });
  }

  it("leaves a list whose numbers all stay as written", async () => {
    const result = await convertNoteCitations("Fee (L120 and 150).", part(100, 200));
    expect(result.text).toBe("Fee (L120 and 150).");
  });

  it("keeps a Hebrew list in a workbook as written (sheet rows)", async () => {
    const result = await convertNoteCitations("Fee (שורות 120 ו-250).", part(100, 200, true));
    expect(result.text).toBe("Fee (שורות 120 ו-250).");
  });
});

describe("R3-wholeread: a citation the two readers read otherwise", () => {
  it("is read run by run, its range not cut short", async () => {
    // A direction mark in the range: the hider reads lines 100-200, the converter L100 only.
    const result = await convertNoteCitations("Fee (L100‏–200 and 120).", part(100, 200));
    expect(result.text).not.toBe("Fee (L100).");
  });
});
