// lineTalk on the rows of a workbook (src/line-talk.ts): a row is called wrong only by the text of
// the file. With no text in hand, or when the sentence names no cell of either line, "Row 7" and
// "שורה 7" are judged alike, and neither is harmful.
import { describe, expect, it } from "vitest";
import { lineTalkOf, type LineTalkFile } from "../src/line-talk.js";

/** A sheet whose text line 7 is Row 5 and whose Row 7 is text line 9, as a workbook's stored text has them. */
const LINES = [
  "## Sheet 1: Budget",
  "",
  "Row 1: | Department | Q1 budget | Q1 actual |",
  "Row 2: | Quality North | 310 | 305 |",
  "Row 3: | Quality South | 220 | 231 |",
  "Row 4: | Finance South | 198 | 190 |",
  "Row 5: | Sales Centre | 455 | 470 |",
  "Row 6: | Sales North | 120 | 118 |",
  "Row 7: | Finance North | 261 | 250 |",
  // Row 8 is not in the sheet.
  "Row 9: | Total | 1564 | 1564 |",
];
const meta = { id: "budget-1", name: "budget.xlsx", format: "xlsx" as const, lines: LINES.length, wrappedLines: 0 };
const withText: LineTalkFile = { ...meta, lineAt: (line) => LINES[line - 1] };
const withoutText: LineTalkFile = meta;
/** A reader that gives no line: the text is not in hand either. */
const emptyReader: LineTalkFile = { ...meta, lineAt: () => undefined };

const classOf = (text: string, file: LineTalkFile) => {
  const { left, verdict } = lineTalkOf(text, [file]);
  const classes = [...Object.entries(left.harmless), ...Object.entries(left.harmful)].filter(([, count]) => count > 0).map(([name]) => name);
  return { classes, verdict, mentions: left.mentions, harmfulMentions: left.harmfulMentions };
};

describe("lineTalk on a workbook whose text is not in hand", () => {
  for (const [name, file] of [["no reader of its lines", withoutText], ["a reader that gives no line", emptyReader]] as const) {
    it(`never calls a row wrong: ${name}`, () => {
      for (const text of ["Finance North is in Row 7, with a budget of 261.", "המחלקה מופיעה בשורה 7, והתקציב שלה 261.", "See rows 3 and 7.", "ראו שורות 3 ו-7."]) {
        const judged = classOf(text, file);
        expect(judged.classes, text).not.toContain("wrongWorkbookRow");
        expect(judged, text).toMatchObject({ mentions: 1, harmfulMentions: 0, verdict: "harmless" });
      }
    });

    it(`gives "Row 7" and "שורה 7" the same class: ${name}`, () => {
      expect(classOf("It is in Row 7.", file).classes).toEqual(classOf("זה בשורה 7.", file).classes);
    });

    it(`still tells a row past the end of the file, and a text line: ${name}`, () => {
      expect(classOf("It is in Row 700.", file).classes).toEqual(["outOfRange"]);
      expect(classOf("It is in line 7.", file).classes).toEqual(["workbookTextLine"]);
    });
  }
});

describe("lineTalk on a workbook whose text is in hand", () => {
  it("gives \"Row 7\" and \"שורה 7\" the same class when the sentence names no cell of either line", () => {
    const english = classOf("The department is in Row 7.", withText);
    const hebrew = classOf("המחלקה מופיעה בשורה 7.", withText);
    expect(english.classes).toEqual(["excelRow"]);
    expect(hebrew.classes).toEqual(english.classes);
    expect(hebrew.verdict).toBe("harmless");
  });

  it("calls a row right when the sentence names its cells, in both languages", () => {
    expect(classOf("Finance North is in Row 7, with a budget of 261.", withText).classes).toEqual(["excelRow"]);
    expect(classOf("Finance North מופיעה בשורה 7, והתקציב שלה 261.", withText).classes).toEqual(["excelRow"]);
  });

  it("calls a row wrong when the sentence names the cells of the text line of that number", () => {
    // Text line 7 is Row 5 (Sales Centre, 455, 470): the number is a line of the text, not Excel's row.
    expect(classOf("Sales Centre is in Row 7, with a budget of 455.", withText)).toMatchObject({ classes: ["wrongWorkbookRow"], verdict: "harmful" });
    expect(classOf("Sales Centre מופיעה בשורה 7, והתקציב שלה 455.", withText)).toMatchObject({ classes: ["wrongWorkbookRow"], verdict: "harmful" });
  });

  it("calls a row wrong when the sheet has no such row", () => {
    expect(classOf("It is in Row 8.", withText).classes).toEqual(["wrongWorkbookRow"]);
    expect(classOf("זה בשורה 8.", withText).classes).toEqual(["wrongWorkbookRow"]);
  });

  it("keeps a tie of cells named as it was: \"Row\" is the library's own word, \"שורה\" may be a line", () => {
    // 1564 is on text line 10 (Row 9) only; "Sales Centre" is on text line 7, "Finance North" on Row 7's.
    const sentence = (word: string) => `Sales Centre and Finance North: ${word} 7.`;
    expect(classOf(sentence("Row"), withText).classes).toEqual(["excelRow"]);
    expect(classOf(sentence("שורה"), withText).classes).toEqual(["wrongWorkbookRow"]);
  });
});
