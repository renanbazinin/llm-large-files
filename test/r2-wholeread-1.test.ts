// Review round 2 of 0.99.16, R2-wholeread-1: an other-part L citation inside a bracket the hider
// reads as a pure citation group (more citations, a list joiner, a lead-in) is dropped and counted.
import { describe, expect, it } from "vitest";
import { convertNoteCitations, noteCitations, type NoteScope } from "../src/note-citations.js";
import { CitationHider } from "../src/citations.js";

const part = (from: number, to: number): NoteScope => ({
  parts: [{ from, to }],
  failed: [],
  lineCount: 300,
  words: (a, b, language) => (language === "he" ? `<מקום ${a}-${b}>` : `<place ${a}-${b}>`),
});

const CASES: Array<[string, number]> = [
  ["Fee (L120 and L250).", 1],
  ["Fee (L250, L260 and L270).", 3],
  ["Fee (L250 ו-L260).", 2],
  ["Fee 5% (L250 or L260).", 2],
  ["Fee (L250 / L260).", 2],
  ["Fee (L250 & L260).", 2],
  ["Fee (L250 או L260).", 2],
  ["Fee (L250 etc.).", 1],
  ["Fee (e.g. L250).", 1],
  ["Fee (למשל L250).", 1],
  ["Fee (כגון L250).", 1],
  ["Fee (found at L250).", 1],
  ["Fee (see: L250).", 1],
];

const hiderLinesOf = (text: string): number[][] => {
  const hider = new CitationHider({ "f-1": "f.txt" }, [], { wholeAnswer: false });
  hider.push(text);
  hider.flush();
  return hider.drainEntries().flatMap((entry: any) => (entry.numbers ?? []).map((n: any) => [n.from, n.to]));
};

describe("R2-wholeread-1: other-part L citations inside a bracket are dropped and counted", () => {
  for (const [text, droppedCount] of CASES) {
    it(text, async () => {
      const result = await convertNoteCitations(text, part(100, 200));
      // What the hider makes of the output: no chip may name a line outside the part.
      expect(hiderLinesOf(result.text).filter(([a, b]) => a! < 100 || b! > 200)).toEqual([]);
      expect(noteCitations(result.text).filter(([a, b]) => a < 100 || b > 200)).toEqual([]);
      expect(result.checked.dropped.otherPart).toBe(droppedCount);
    });
  }

  it("keeps the part's own citations of the group, and leaves no broken text", async () => {
    expect((await convertNoteCitations("Fee (L120 and L250).", part(100, 200))).text).toBe("Fee (L120).");
    expect((await convertNoteCitations("Fee (L250, L260 and L270).", part(100, 200))).text).toBe("Fee.");
    expect((await convertNoteCitations("Fee (L250 ו-L260).", part(100, 200))).text).toBe("Fee.");
    expect((await convertNoteCitations("Fee 5% (L250 or L260) here.", part(100, 200))).text).toBe("Fee 5% here.");
    expect((await convertNoteCitations("Fee (see L120 and L250).", part(100, 200))).text).toBe("Fee (see L120).");
    const both = await convertNoteCitations("Fee (L120, L130 and L250).", part(100, 200));
    expect(both.text).toBe("Fee (L120, L130).");
    expect(both.checked).toMatchObject({ kept: 2, dropped: { otherPart: 1 } });
  });

  it("keeps the part's own whole range in a group as lines, like any other range", async () => {
    const whole = await convertNoteCitations("Fee (L100-200 and L250).", part(100, 200));
    expect(whole.text).toBe("Fee (L100–200).");
    expect(whole.checked).toEqual({ kept: 1, dropped: { otherPart: 1, failedPart: 0, pastEnd: 0 }, converted: 0 });
    // Outside a group the part's own whole range still gets the part's words.
    expect((await convertNoteCitations("Fee (L100-200).", part(100, 200))).text).toBe("Fee (<place 100-200>).");
  });

  it("leaves a bracket of the answer's own words as before", async () => {
    // Not a citation group as the hider reads it: an L in words stays, uncounted.
    const words = await convertNoteCitations("The cache (the L250 model and others) is fast.", part(100, 200));
    expect(words.text).toBe("The cache (the L250 model and others) is fast.");
    expect(hiderLinesOf(words.text)).toEqual([]);
  });
});
