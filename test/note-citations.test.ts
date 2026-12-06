// CIT-13: the citations in a whole-file read's notes, checked against the parts the notes cover.
// Since 0.99.17 a note cites with a mark, "[[L49]]", read by the one reader of marks. A line the
// notes cover stays; a citation into another part, a part that could not be read or past the end is
// taken out and counted; a note that cites its own whole part gets the part's words. A line told in
// words ("שורה 49", "line 49", "(L49)") is not read, and stays as the note wrote it.
import { describe, expect, it } from "vitest";
import { convertNoteCitations, marksWithFile, noteCitations, type NoteScope } from "../src/note-citations.js";

/** A file of 300 lines read in 3 parts; part 2 starts under the heading on line 95. */
const scope = (over: Partial<NoteScope> = {}): NoteScope => ({
  parts: [{ from: 101, to: 200, heading: 95 }],
  failed: [],
  lineCount: 300,
  words: (from, to, language) => (language === "he" ? `<מקום ${from}-${to}>` : `<place ${from}-${to}>`),
  ...over,
});

const convert = async (text: string, over: Partial<NoteScope> = {}) => convertNoteCitations(text, scope(over));

const NONE = { kept: 0, dropped: { otherPart: 0, failedPart: 0, pastEnd: 0 }, converted: 0 };

describe("the marks of a note", () => {
  it("keeps a line inside the part: alone, in a list or as a range", async () => {
    const result = await convert("A fine of 500 [[L120]]. Two more [[L130, L140]]. A range [[L150-L152]].");
    expect(result.text).toBe("A fine of 500 [[L120]]. Two more [[L130, L140]]. A range [[L150-L152]].");
    expect(result.checked).toEqual({ ...NONE, kept: 4 });
    // A mark written another way is written again in the one form.
    expect((await convert("A range [[L150-152]] and [[l 160]].")).text).toBe("A range [[L150-L152]] and [[L160]].");
  });

  it("keeps the heading line the part was shown, alone or as the start of a range", async () => {
    const result = await convert("The day starts [[L95]]. Its morning [[L95-L110]].");
    expect(result.text).toBe("The day starts [[L95]]. Its morning [[L95-L110]].");
    expect(result.checked.kept).toBe(2);
  });

  it("reads a mark that carries the file's name, and writes it with no file", async () => {
    const result = await convert("A fee [[lease.md:L120]]. Elsewhere [[lease.md:L20]].", { name: "lease.md" });
    expect(result.text).toBe("A fee [[L120]]. Elsewhere.");
    expect(result.checked).toEqual({ ...NONE, kept: 1, dropped: { otherPart: 1, failedPart: 0, pastEnd: 0 } });
    // Another file's name, or a name the scope does not give: no mark of these notes, and it stays.
    expect((await convert("A fee [[other.md:L20]].", { name: "lease.md" })).text).toBe("A fee [[other.md:L20]].");
    const unnamed = await convert("A fee [[lease.md:L20]].");
    expect(unnamed.text).toBe("A fee [[lease.md:L20]].");
    expect(unnamed.checked).toEqual(NONE);
  });

  it("leaves a mark of rows as written, and does not count it", async () => {
    const result = await convert("Fee [[L250]] [[Row 5]]. Ours [[L120]] [[Rows 5-7]].");
    expect(result.text).toBe("Fee [[Row 5]]. Ours [[L120]] [[Rows 5-7]].");
    expect(result.checked).toEqual({ ...NONE, kept: 1, dropped: { otherPart: 1, failedPart: 0, pastEnd: 0 } });
  });

  it("does not read a line told in words: it stays, in the part or out of it", async () => {
    for (const text of [
      "סעיף 95 (שורה 120): קנס. סעיף 27 בשורה 20 קובע קנס.",
      "See lines 120–125 for the fines, and lines 20, 30.",
      "A fine (L120). Two more [L130, L20]. A bare L250.",
      "* **שורה 20 (סעיף 18):** קנס",
      "Form 1040, line 11 is the adjusted gross income. The L2 cache size is 4MB. Cell L12 holds the total.",
      "הלקוח הגדול ביותר נמצא בשורה 128 בגיליון, סכום 1250.",
    ]) {
      const result = await convert(text);
      expect(result.text).toBe(text);
      expect(result.checked).toEqual(NONE);
    }
  });

  it("is the same text when converted twice", async () => {
    const once = await convert("A fee [[L120]]; two [[L130, L20, L140]]; a range [[L150-152]]; another part [[L250]]; the heading [[L95-L110]].");
    const twice = await convert(once.text);
    expect(twice.text).toBe(once.text);
    expect(twice.checked.kept).toBe(once.checked.kept);
    expect(twice.checked.dropped).toEqual(NONE.dropped);
  });
});

describe("citations outside the part", () => {
  const failedScope = { failed: [[201, 250]] as Array<[number, number]> };

  it("are taken out and counted by kind", async () => {
    const result = await convert("In part 1 [[L20]]. In the failed part [[L210]]. Past the end [[L400]]. Ours [[L150]].", failedScope);
    expect(result.text).toBe("In part 1. In the failed part. Past the end. Ours [[L150]].");
    expect(result.checked).toEqual({ kept: 1, dropped: { otherPart: 1, failedPart: 1, pastEnd: 1 }, converted: 0 });
  });

  it("are taken out of a list, the rest kept", async () => {
    const result = await convert("Fines [[L120, L20, L130]]. More [[L140, L260, L999]].", failedScope);
    expect(result.text).toBe("Fines [[L120, L130]]. More [[L140]].");
    expect(result.checked).toEqual({ kept: 3, dropped: { otherPart: 2, failedPart: 0, pastEnd: 1 }, converted: 0 });
  });

  it("go with the spaces before them when nothing of the mark is left", async () => {
    expect((await convert("Late fee 5%   [[L250]].")).text).toBe("Late fee 5%.");
    expect((await convert("- [[L250]] late fee 5%")).text).toBe("- late fee 5%");
    const list = await convert("Fee [[L20, L250]] here.");
    expect(list.text).toBe("Fee here.");
    expect(list.checked.dropped.otherPart).toBe(2);
  });

  it("of two separators left around a mark taken out, one goes", async () => {
    expect((await convert("A [[L150]], [[L250]], B.")).text).toBe("A [[L150]], B.");
    expect((await convert("A, [[L250]]; B.")).text).toBe("A, B.");
    // One separator after words stays.
    expect((await convert("A [[L250]], B.")).text).toBe("A, B.");
  });

  it("a range that leaves the part is taken out", async () => {
    const result = await convert("[[L90-L110]] [[L195-L260]] [[L250-L310]]", failedScope);
    expect(result.text).toBe("");
    expect(result.checked.dropped).toEqual({ otherPart: 1, failedPart: 1, pastEnd: 1 });
    // Line 0 is no line: no mark, and it stays as written.
    expect((await convert("Start [[L0]].")).text).toBe("Start [[L0]].");
  });
});

describe("a note that cites its own whole part", () => {
  it("gets the part's words in its language", async () => {
    expect((await convert("**פרטי החוזה [[L101-L200]]:**")).text).toBe("**פרטי החוזה (<מקום 101-200>):**");
    expect((await convert("Relevant clauses in Part 2 [[L101-L200]] where")).text).toBe("Relevant clauses in Part 2 (<place 101-200>) where");
    // From the heading line it was shown, too.
    expect((await convert("סיכום [[L95-L200]]:")).text).toBe("סיכום (<מקום 101-200>):");
    expect((await convert("### Week 2 [[L95-L200]]")).text).toBe("### Week 2 (<place 101-200>)");
  });

  it("is counted as kept and converted", async () => {
    const result = await convert("[[L101-L200]]");
    expect(result.text).toBe("(<place 101-200>)");
    expect(result.checked).toEqual({ kept: 1, dropped: { otherPart: 0, failedPart: 0, pastEnd: 0 }, converted: 1 });
  });

  it("in a list, stays lines like any other range", async () => {
    const whole = await convert("Fee [[L101-L200, L250]].");
    expect(whole.text).toBe("Fee [[L101-L200]].");
    expect(whole.checked).toEqual({ kept: 1, dropped: { otherPart: 1, failedPart: 0, pastEnd: 0 }, converted: 0 });
  });

  it("for notes that cover several parts, a mark over a run of whole parts", async () => {
    const parts = [{ from: 1, to: 100 }, { from: 101, to: 200, heading: 95 }, { from: 201, to: 300 }];
    expect((await convert("### Summary [[L1-L200]]", { parts })).text).toBe("### Summary (<place 1-200>)");
    // Line 95 is in part 1 too: the range is part 1's from line 95 on, kept.
    expect((await convert("### Summary [[L95-L300]]", { parts })).text).toBe("### Summary [[L95-L300]]");
    // Line 1 is part 1's first line and part 2's heading: read as part 1's (a recorded merge).
    const headed = [{ from: 1, to: 48 }, { from: 49, to: 92, heading: 1 }];
    expect((await convert("סעיפים 1–87 [[L1-L92]]:", { parts: headed, lineCount: 164 })).text).toBe("סעיפים 1–87 (<מקום 1-92>):");
    // Not a run of whole parts: kept as a range.
    expect((await convert("### Summary [[L1-L150]]", { parts })).text).toBe("### Summary [[L1-L150]]");
  });
});

describe("a long answer", () => {
  it("is converted in one pass, even on one line", async () => {
    // 6,000 marks on one line of about 110,000 characters.
    const text = "Found 😀 here [[L1]]. More [[L150]]. ".repeat(3_000);
    const started = performance.now();
    const result = await convert(text, { parts: [{ from: 1, to: 300 }] });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(result.checked.kept).toBe(6_000);
    expect(result.text).toBe(text);
  });
});

describe("noteCitations", () => {
  it("gives every line and range the marks of a note name, each place of a list", () => {
    expect(noteCitations("[[L12]] then [[L96, L106, L116]]; [[L3-L5]] [[L7, L9-L10]]")).toEqual([[12, 12], [96, 96], [106, 106], [116, 116], [3, 5], [7, 7], [9, 10]]);
    // Not a row, and not a line told in words.
    expect(noteCitations("[[Row 7]] (L20) line 21, שורה 22")).toEqual([]);
  });

  it("reads a mark that carries the file's name, when given the name", () => {
    expect(noteCitations("[[L12]] [[lease.md:L4]] [[other.md:L5]]", "lease.md")).toEqual([[12, 12], [4, 4]]);
    expect(noteCitations("[[L12]] [[lease.md:L4]]")).toEqual([[12, 12]]);
  });
});

describe("marksWithFile", () => {
  it("writes the file's name into each mark, and leaves the rest as written", () => {
    expect(marksWithFile("A fee [[L49]], more [[L49-L52, L96]]. A row [[Row 8]]. (L3) and `see [[L4]]` stay.", "contract.docx"))
      .toBe("A fee [[contract.docx:L49]], more [[contract.docx:L49-L52, L96]]. A row [[contract.docx:Row 8]]. (L3) and `see [[L4]]` stay.");
    // The shapes read as marks since 0.99.19 are written as the mark they are: a mark alone in a
    // code span, and a range written as two marks.
    expect(marksWithFile("Signed `[[L4]]`, in force [[L7]]–[[L9]].", "contract.docx")).toBe("Signed [[contract.docx:L4]], in force [[contract.docx:L7-L9]].");
    // A mark that has the name already is the same.
    expect(marksWithFile("Named [[contract.docx:L7]].", "contract.docx")).toBe("Named [[contract.docx:L7]].");
  });
});
