// CIT-13 (0.99.16, u4): the citations in a whole-file read's notes, put in the one form the hider
// reads and checked against the parts the notes cover. Every form the recordings hold, lists among
// them; a citation into another part, a part that could not be read or past the end is taken out and
// counted; a note that cites its own whole part gets the part's words.
import { describe, expect, it } from "vitest";
import { convertNoteCitations, noteCitations, type NoteScope } from "../src/note-citations.js";

/** A file of 300 lines read in 3 parts; part 2 starts under the heading on line 95. */
const scope = (over: Partial<NoteScope> = {}): NoteScope => ({
  parts: [{ from: 101, to: 200, heading: 95 }],
  failed: [],
  lineCount: 300,
  words: (from, to, language) => (language === "he" ? `<מקום ${from}-${to}>` : `<place ${from}-${to}>`),
  ...over,
});

const convert = async (text: string, over: Partial<NoteScope> = {}) => convertNoteCitations(text, scope(over));

describe("the forms a note writes", () => {
  it("leaves L citations inside the part as they are", async () => {
    const result = await convert("A fine of 500 (L120). Two more [L130, L140]. A range (L150-152).");
    expect(result.text).toBe("A fine of 500 (L120). Two more [L130, L140]. A range (L150-152).");
    expect(result.checked).toEqual({ kept: 4, dropped: { otherPart: 0, failedPart: 0, pastEnd: 0 }, converted: 0 });
  });

  it("writes line words as (L…), in a bracket or out of one", async () => {
    expect((await convert("סעיף 95 (שורה 120): קנס.")).text).toBe("סעיף 95 (L120): קנס.");
    expect((await convert("סעיף 27 בשורה 111 קובע קנס.")).text).toBe("סעיף 27 (L111) קובע קנס.");
    expect((await convert("See lines 120–125 for the fines.")).text).toBe("See (L120–125) for the fines.");
    expect((await convert("ראו שורות 120-125.")).text).toBe("ראו (L120–125).");
    expect((await convert("(Lines 120 to 125)")).text).toBe("(L120–125)");
    expect((await convert("שורה מס' 130")).text).toBe("(L130)");
    expect((await convert("(lines 120, 130)")).checked.converted).toBe(2);
  });

  it("reads a whole list, its later numbers with no L or word", async () => {
    const result = await convert("מלאי חלקי חילוף (סעיפים 94, 104, 114; שורות 116, 126, 136).");
    expect(result.text).toBe("מלאי חלקי חילוף (סעיפים 94, 104, 114; L116, L126, L136).");
    expect(result.checked).toEqual({ kept: 3, dropped: { otherPart: 0, failedPart: 0, pastEnd: 0 }, converted: 3 });
    expect((await convert("lines 116, 126 and more")).text).toBe("(L116, L126) and more");
    expect((await convert("(L116, 126, 136)")).text).toBe("(L116, L126, L136)");
  });

  it("does not take a number that goes on with words, a time or a sum as part of a list", async () => {
    expect((await convert("(L120, 500 ש\"ח)")).text).toBe("(L120, 500 ש\"ח)");
    expect((await convert("(L120, 13:00)")).text).toBe("(L120, 13:00)");
    expect((await convert("(L120, 130 more)")).checked.kept).toBe(1);
  });

  it("puts the label form's clause first", async () => {
    expect((await convert("* **שורה 120 (סעיף 118):** שימוש בחלקים")).text).toBe("* **סעיף 118** (L120): שימוש בחלקים");
    expect((await convert("* **L140 (סעיף 138):** אי עמידה")).text).toBe("* **סעיף 138** (L140): אי עמידה");
    expect((await convert("* **סעיף 118 (שורה 120):** שימוש")).text).toBe("* **סעיף 118 (L120):** שימוש");
  });

  it("keeps the heading line the part was shown, alone or as the start of a range", async () => {
    const result = await convert("The day starts (L95). Its morning (L95-110).");
    expect(result.text).toBe("The day starts (L95). Its morning (L95-110).");
    expect(result.checked.kept).toBe(2);
  });

  it("reads a number with thousands as the hider does", async () => {
    const result = await convert("(L1,200)", { parts: [{ from: 1_100, to: 1_300 }], lineCount: 2_000 });
    expect(result.checked.kept).toBe(1);
    expect(result.text).toBe("(L1,200)");
  });

  it("does not take letters before L as a citation", async () => {
    expect((await convert("HTML5 and XL120 stay")).checked.kept).toBe(0);
  });

  it("is the same text when converted twice", async () => {
    const once = await convert("סעיף 95 (שורה 120); שורות 130, 140; **שורה 150 (סעיף 148):** x; lines 160–170");
    const twice = await convert(once.text);
    expect(twice.text).toBe(once.text);
    expect(twice.checked.converted).toBe(0);
    expect(twice.checked.kept).toBe(once.checked.kept);
  });
});

describe("citations outside the part", () => {
  const failedScope = { failed: [[201, 250]] as Array<[number, number]> };

  it("are taken out and counted by kind", async () => {
    const result = await convert("In part 1 (L20). In the failed part (L210). Past the end (L400). Ours (L150).", failedScope);
    expect(result.text).toBe("In part 1. In the failed part. Past the end. Ours (L150).");
    expect(result.checked).toEqual({ kept: 1, dropped: { otherPart: 1, failedPart: 1, pastEnd: 1 }, converted: 0 });
  });

  it("are taken out of a list, the rest kept", async () => {
    const result = await convert("Fines (L120, L20, L130). Words (שורות 140, 260, 999).", failedScope);
    expect(result.text).toBe("Fines (L120, L130). Words (L140).");
    expect(result.checked).toEqual({ kept: 3, dropped: { otherPart: 2, failedPart: 0, pastEnd: 1 }, converted: 1 });
  });

  it("take their separator with them inside a bracket with other words", async () => {
    expect((await convert("(סעיף 3, שורה 20)")).text).toBe("(סעיף 3)");
    expect((await convert("(L20, סעיף 3)")).text).toBe("(סעיף 3)");
    expect((await convert("סעיף 27 בשורה 20 קובע")).text).toBe("סעיף 27 קובע");
  });

  it("a range that leaves the part, or starts at line 0, is taken out", async () => {
    const result = await convert("(L90-110) (L195-260) (L0) (L250-310)", failedScope);
    expect(result.text).toBe("");
    expect(result.checked.dropped).toEqual({ otherPart: 1, failedPart: 1, pastEnd: 2 });
  });

  it("the label form keeps its clause", async () => {
    expect((await convert("* **שורה 20 (סעיף 18):** קנס")).text).toBe("* **סעיף 18**: קנס");
  });
});

describe("a note that cites its own whole part", () => {
  it("gets the part's words in its language", async () => {
    expect((await convert("**פרטי החוזה (חלק 2, שורות 101–200):**")).text).toBe("**פרטי החוזה (חלק 2, <מקום 101-200>):**");
    expect((await convert("הערות מחלק 2 (שורות 101–200) לסיכום")).text).toBe("הערות מחלק 2 (<מקום 101-200>) לסיכום");
    expect((await convert("Relevant clauses in Part 2 (lines 101-200, clauses 1-44)")).text).toBe("Relevant clauses in Part 2 (<place 101-200>, clauses 1-44)");
    expect((await convert("Relevant clauses in lines 101–200 where")).text).toBe("Relevant clauses in <place 101-200> where");
    // From the heading line it was shown, too; an L range in a Hebrew note gets Hebrew words.
    expect((await convert("סיכום (L95-200):")).text).toBe("סיכום (<מקום 101-200>):");
    expect((await convert("### שבוע 2 (Lines 101–200)")).text).toBe("### שבוע 2 (<מקום 101-200>)");
  });

  it("is counted as kept and converted", async () => {
    const result = await convert("(שורות 101–200)");
    expect(result.checked).toEqual({ kept: 1, dropped: { otherPart: 0, failedPart: 0, pastEnd: 0 }, converted: 1 });
  });

  it("says the words once when the bracket already has them", async () => {
    const words = () => "סעיפים 93–137";
    expect((await convert("### ממצאים מחלק 3 (שורות 101–200, סעיפים 93–137):", { words })).text).toBe("### ממצאים מחלק 3 (סעיפים 93–137):");
  });

  it("keeps a Hebrew prefix letter on words that start with a noun", async () => {
    const words = () => "סעיפים 1–92";
    expect((await convert("בהתבסס על השורות 101–200:", { words })).text).toBe("בהתבסס על הסעיפים 1–92:");
    expect((await convert("(10 משורות 101–200)", { words })).text).toBe("(10 מסעיפים 1–92)");
  });

  it("for notes that cover several parts, a range over a run of whole parts", async () => {
    const parts = [{ from: 1, to: 100 }, { from: 101, to: 200, heading: 95 }, { from: 201, to: 300 }];
    expect((await convert("### Summary (lines 1–200)", { parts })).text).toBe("### Summary (<place 1-200>)");
    // Line 95 is in part 1 too: the range is part 1's from line 95 on, kept.
    expect((await convert("### Summary (lines 95–300)", { parts })).text).toBe("### Summary (L95–300)");
    // Line 1 is part 1's first line and part 2's heading: read as part 1's (a recorded merge).
    const headed = [{ from: 1, to: 48 }, { from: 49, to: 92, heading: 1 }];
    expect((await convert("(סעיפים 1–87, שורות 1–92):", { parts: headed, lineCount: 164 })).text).toBe("(סעיפים 1–87, <מקום 1-92>):");
    // Not a run of whole parts: kept as a range.
    expect((await convert("### Summary (lines 1–150)", { parts })).text).toBe("### Summary (L1–150)");
  });
});

describe("a long answer", () => {
  it("is converted in one pass, even on one line", async () => {
    // 3,000 citations on one line of 60,000 characters: a pass per citation over the line took seconds.
    const text = "Found 😀 here (L1). Words (שורה 150). ".repeat(3_000);
    const started = performance.now();
    const result = await convert(text, { parts: [{ from: 1, to: 300 }] });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(result.checked.kept).toBe(6_000);
    expect(result.text).toBe("Found 😀 here (L1). Words (L150). ".repeat(3_000));
  });
});

describe("noteCitations", () => {
  it("gives every line and range a note cites, lists whole", () => {
    expect(noteCitations("(L12) שורות 96, 106, 116; lines 3-5 [L7, L9-10] L20, 21")).toEqual([[12, 12], [96, 96], [106, 106], [116, 116], [3, 5], [7, 7], [9, 10], [20, 20], [21, 21]]);
  });
});
