// The citation marks of an answer (0.99.17): "[[app.log:L1203]]", "[[sales.xlsx:Sales:Row 8]]".
// What is a mark, what stays text, and that the pieces are the same however the text is cut. The
// shapes that are no plain mark and are read all the same come from the answers of the live pilot
// of 2026-12-01 (1,658 citations written under the mark's prompt), and from the 118 recordings made
// with it on 2026-12-02 (test/citation-marks-recorded.test.ts reads every answer of those). The
// mark with one bracket on each side (0.99.19) comes from the live count of 2026-12-06: 150 answers
// of Gemini 3.5 Flash-Lite about a small file sent whole with no tool, of which 24 cite with one
// bracket (16 of the 80 about a note asked with a new document ID each time, 8 of 10 about a PDF).
// Three more shapes (0.99.19) come from the live probe of 2026-12-06, 15 answers of Gemini 4
// Hydrogen at three thinking levels and 15 of Flash-Lite: a range written as two marks joined by a
// dash (7 of the 9 follow-up answers of Hydrogen, 9 times), and a whole mark alone in an inline code
// span (the 3 marks of one answer of Hydrogen about a file with a Hebrew name; the recordings of
// the evals hold 5 more), and the document ID of the file alone in double brackets (one answer of
// Flash-Lite about that file).
import { describe, expect, it } from "vitest";
import { MARK_CHARACTERS, MarkReader, MarkScanner, OwnParentheses, markInBrackets, markWritten, scanMarks, type MarkDocument, type MarkPiece } from "../src/citation-marks.js";

const LOG: MarkDocument = { id: "log-1", name: "app.log" };
const SALES: MarkDocument = { id: "doc_0123456789abcdef0123456789abcdef", name: "sales.xlsx", sheets: ["Sales", "לקוחות 2026"] };
const BOTH = [LOG, SALES];
/** A file with a Hebrew name, as the live probe of 2026-12-06 asked about one. */
const HEBREW: MarkDocument = { id: "doc_c258be0f1d2e4a6b8c9d0e1f2a3b4c5d", name: "יומן שרת.log" };
const S = SALES.id;

/** The pieces as short text: a mark as <ids|sheet|places>, with the spaces before it in braces. */
const shown = (pieces: MarkPiece[]): string => pieces.map((piece) => ("text" in piece
  ? piece.text
  : `${piece.before ? `{${piece.before}}` : ""}<${piece.mark.ids.join("+")}${piece.mark.inherited ? "^" : ""}|${piece.mark.sheet ?? ""}|${piece.mark.places.map((place) => `${place.form === "line" ? "L" : "R"}${place.from}${place.to !== place.from ? `-${place.to}` : ""}`).join(",")}>`)).join("");

/** The pieces of `text` pushed `size` characters at a time, joined as `scanMarks` joins them. */
function cut(text: string, documents: readonly MarkDocument[], size: number): MarkPiece[] {
  const scanner = new MarkScanner(new MarkReader(documents));
  const pieces: MarkPiece[] = [];
  const add = (more: MarkPiece[]) => {
    for (const piece of more) {
      const last = pieces.at(-1);
      if ("text" in piece && last && "text" in last) last.text += piece.text;
      else pieces.push("text" in piece ? { text: piece.text } : piece);
    }
  };
  for (let at = 0; at < text.length; at += size) add(scanner.push(text.slice(at, at + size)));
  add(scanner.flush());
  return pieces;
}

describe("a mark", () => {
  it.each([
    ["The fee is 5% [[app.log:L1203]].", "The fee is 5%{ }<log-1||L1203>."],
    ["[[app.log:L12-L15]]", "<log-1||L12-15>"],
    ["[[app.log:L12-15]]", "<log-1||L12-15>"],
    ["[[app.log:L6–L23]]", "<log-1||L6-23>"],
    ["[[app.log:L4, L9, L12-L14]]", "<log-1||L4,L9,L12-14>"],
    ["[[log-1:L7]]", "<log-1||L7>"],
    ["[[APP.LOG:L7]]", "<log-1||L7>"],
    ["[[sales.xlsx:Sales:Row 8]]", `<${S}|Sales|R8>`],
    ["[[sales.xlsx:Sales:Rows 8-12]]", `<${S}|Sales|R8-12>`],
    ["[[sales.xlsx:Sales:Row 4, Row 5]]", `<${S}|Sales|R4,R5>`],
    ["[[sales.xlsx:לקוחות 2026:Row 8]]", `<${S}|לקוחות 2026|R8>`],
    [`[[${S}:Sales:Row 8]]`, `<${S}|Sales|R8>`],
    // A sheet by its number, as the workbook's text heads it, with a space after the colon.
    ["[[sales.xlsx:Sheet 1: Row 32]]", `<${S}|Sheet 1|R32>`],
    ["[[sales.xlsx:Row 8]]", `<${S}||R8>`],
    // A sheet with no file: of the one workbook that has it.
    ["[[Sales:Row 8]]", `<${S}|Sales|R8>`],
    ["a [[app.log:L1]][[app.log:L2]] b", "a{ }<log-1||L1><log-1||L2> b"],
  ])("%s", (text, pieces) => {
    expect(shown(scanMarks(text, BOTH))).toBe(pieces);
  });

  it("names no file: the question's one document", () => {
    expect(shown(scanMarks("x [[L12]]", [LOG]))).toBe("x{ }<log-1||L12>");
    expect(shown(scanMarks("x [[Row 3]] [[Sales:Row 4]]", [SALES]))).toBe(`x{ }<${S}||R3>{ }<${S}|Sales|R4>`);
  });

  it("names no file among several: the file of the mark before it in the answer, or none", () => {
    expect(shown(scanMarks("x [[L12]]", BOTH))).toBe("x{ }<||L12>");
    expect(shown(scanMarks("סעיף 137 [[app.log:L141]]:\n* סעיף 3 [[L7]]\n* סעיף 7 [[L11]] [[sales.xlsx:Sales:Row 2]] [[Row 3]]", BOTH)))
      .toBe(`סעיף 137{ }<log-1||L141>:\n* סעיף 3{ }<log-1^||L7>\n* סעיף 7{ }<log-1^||L11>{ }<${S}|Sales|R2>{ }<${S}^||R3>`);
  });

  it("is read from its end, so a colon in a file's name is part of the name", () => {
    const odd: MarkDocument[] = [{ id: "a", name: "report: final.docx" }, { id: "b", name: "q3: plan.xlsx", sheets: ["Costs"] }];
    expect(shown(scanMarks("[[report: final.docx:L3]] [[q3: plan.xlsx:Costs:Row 2]]", odd))).toBe("<a||L3>{ }<b|Costs|R2>");
  });

  it("names every document of a name two files share", () => {
    expect(shown(scanMarks("[[app.log:L3]]", [LOG, { id: "log-2", name: "app.log" }]))).toBe("<log-1+log-2||L3>");
  });

  it("is read with the direction marks a model puts in mixed text", () => {
    expect(shown(scanMarks("הקנס ‏[[‎app.log:L12‎]]‏.", BOTH))).toBe("הקנס ‏<log-1||L12>‏.");
  });

  it("says where it is in all the text scanned, over several requests", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    const first = [...scanner.push("ab [[app.log:L1]]"), ...scanner.flush()];
    const second = [...scanner.push("\n\ncd [[app.log:L2]]."), ...scanner.flush()];
    expect(first[1]).toMatchObject({ start: 3, end: 17 });
    expect(second[1]).toMatchObject({ start: 22, end: 36 });
  });
});

describe("two ways of writing a list, read as the list", () => {
  it.each([
    // The file again before each place (Flash-Lite, 9 times in the pilot).
    ["[[log-1:L17, log-1:L28]]", "<log-1||L17,L28>"],
    ["[[app.log:L17, app.log:L27-31]]", "<log-1||L17,L27-31>"],
    ["[[sales.xlsx:Sales:Row 4, sales.xlsx:Sales:Row 5]]", `<${S}|Sales|R4,R5>`],
    // Each place in brackets of its own (15 times, mostly after a whole-file read).
    ["[[app.log:L6], [L19], [L21]]", "<log-1||L6,L19,L21>"],
    ["[[app.log:L7]–[L18]]", "<log-1||L7-18>"],
    ["[[app.log:L912]–[L1119], [L1121]–[L1122]]", "<log-1||L912-1119,L1121-1122>"],
    ["[[log-1:L17], [log-1:L28]]", "<log-1||L17,L28>"],
    ["[[app.log:L3-L25], [app.log:L183-L202]]", "<log-1||L3-25,L183-202>"],
  ])("%s", (text, pieces) => {
    expect(shown(scanMarks(text, BOTH))).toBe(pieces);
  });

  it("each place in brackets, with no file", () => {
    expect(shown(scanMarks("[[L1258]-[L1299]]", [LOG]))).toBe("<log-1||L1258-1299>");
  });

  it.each([
    ["two files in one list", "[[app.log:L3, sales.xlsx:L4]]"],
    ["two sheets in one list", "[[sales.xlsx:Sales:Row 4, sales.xlsx:לקוחות 2026:Row 5]]"],
    ["lines and rows", "[[app.log:L3, app.log:Row 4]]"],
  ])("not %s", (_name, text) => {
    expect(shown(scanMarks(text, BOTH))).toBe(text);
  });
});

describe("two shapes of the recordings, read as the mark they are", () => {
  it.each([
    // A list of lines with the "L" before its first number only (Flash-Lite, 10 times).
    ["[[app.log:L28,81,153]]", "<log-1||L28,L81,L153>"],
    ["[[app.log:L129, 191]]", "<log-1||L129,L191>"],
    ["[[app.log:L12-L15,20]]", "<log-1||L12-15,L20>"],
    ["[[app.log:L7,11,L15]]", "<log-1||L7,L11,L15>"],
    ["[[L28,81]]", "<log-1||L28,L81>"],
    // So a comma in a number is a list: a line number is written with none.
    ["[[app.log:L1,200]]", "<log-1||L1,L200>"],
  ])("%s", (text, pieces) => {
    expect(shown(scanMarks(text, [LOG]))).toBe(pieces);
  });

  it.each([
    // The sheet as the workbook's text heads it, its number and then its name (both models, 6 times).
    ["[[sales.xlsx:Sheet 1: Sales:Row 32]]", `<${S}|Sales|R32>`],
    [`[[${S}:Sheet 2: לקוחות 2026:Row 7]]`, `<${S}|לקוחות 2026|R7>`],
    ["[[sales.xlsx:sheet 1:Sales:Rows 4-6]]", `<${S}|Sales|R4-6>`],
  ])("%s", (text, pieces) => {
    expect(shown(scanMarks(text, BOTH))).toBe(pieces);
  });

  it("a heading before the rows of a workbook whose sheets are not known here", () => {
    expect(shown(scanMarks("[[book.xlsx:Sheet 3: Any name:Row 5]]", [{ id: "b", name: "book.xlsx" }]))).toBe("<b|Any name|R5>");
  });

  it.each([
    ["a number and a name of two sheets", "[[sales.xlsx:Sheet 2: Sales:Row 32]]"],
    ["a heading of a sheet the workbook has not", "[[sales.xlsx:Sheet 3: Totals:Row 32]]"],
    ["a heading and no file", "[[Sheet 1: Sales:Row 32]]"],
    ["numbers with no \"L\" at all", "[[app.log:28,81]] [[app.log:7-158]] [[app.log:141]]"],
    ["a range with no \"L\" in a list", "[[app.log:L28,81-90]]"],
    ["rows with \"Row\" before the first only", "[[sales.xlsx:Sales:Row 4,5]]"],
    ["a zero in a list", "[[app.log:L28,0]]"],
  ])("not %s", (_name, text) => {
    expect(shown(scanMarks(text, BOTH))).toBe(text);
  });
});

describe("one bracket on each side, read as the mark it is (0.99.19)", () => {
  const NOTE: MarkDocument = { id: "doc_5f1c2a9be07d4c3f8a6b1d2e3f405162", name: "note.txt" };
  const PDF: MarkDocument = { id: "doc_0a1b2c3d4e5f60718293a4b5c6d7e8f9", name: "facility.pdf" };

  // Answers of Gemini 3.5 Flash-Lite as the live count of 2026-12-06 recorded them, the file sent
  // whole with no tool: the note's question (16 of 80 answers cite so), and the PDF's (8 of 10).
  it.each([
    [NOTE, "Based on the shift handover note, the new loading dock door code is **4471** [note.txt:L2].", `Based on the shift handover note, the new loading dock door code is **4471**{ }<${NOTE.id}||L2>.`],
    [NOTE, "The new loading dock door code is **4471** [note.txt:L2].", `The new loading dock door code is **4471**{ }<${NOTE.id}||L2>.`],
    [
      PDF,
      "Based on the report in `facility.pdf`:\n\n* **Generator capacity:** 4.2 MW [facility.pdf:L3]\n* **Inspector on record:** Dana Ortiz [facility.pdf:L4]\n* **Number of bars on page 2:** 3 bars",
      `Based on the report in \`facility.pdf\`:\n\n* **Generator capacity:** 4.2 MW{ }<${PDF.id}||L3>\n* **Inspector on record:** Dana Ortiz{ }<${PDF.id}||L4>\n* **Number of bars on page 2:** 3 bars`,
    ],
    // One answer has both forms, and words in two of its brackets: those two stay as written.
    [
      PDF,
      "* **Generator capacity:** 4.2 MW [[facility.pdf:L3]]\n* **Bars on Page 2:** There are **3 bars** drawn on the chart [facility.pdf:L8].\n* **Colours:** Red, green, and blue [facility.pdf:L8, Page 2 image].",
      `* **Generator capacity:** 4.2 MW{ }<${PDF.id}||L3>\n* **Bars on Page 2:** There are **3 bars** drawn on the chart{ }<${PDF.id}||L8>.\n* **Colours:** Red, green, and blue [facility.pdf:L8, Page 2 image].`,
    ],
  ])("a recorded answer about %o", (document, text, pieces) => {
    for (const size of [text.length, 7, 2, 1]) expect(shown(cut(text, [document], size)), `${size} at a time`).toBe(pieces);
  });

  it.each([
    ["by the document ID, in any case", "[LOG-1:L7] [App.Log:L8]", "<log-1||L7>{ }<log-1||L8>"],
    ["a range and a list", "[app.log:L12-L15] [app.log:L4, L9]", "<log-1||L12-15>{ }<log-1||L4,L9>"],
    ["the rows of a sheet", "[sales.xlsx:Sales:Row 8] [sales.xlsx:Sheet 1: Sales:Rows 4-6]", `<${S}|Sales|R8>{ }<${S}|Sales|R4-6>`],
    ["the file again before each place", "[app.log:L17, app.log:L28]", "<log-1||L17,L28>"],
    ["spaces inside the brackets", "[ app.log : L7 ]", "<log-1||L7>"],
    ["two in a row", "x [app.log:L1][app.log:L2] y", "x{ }<log-1||L1><log-1||L2> y"],
    ["beside a mark of two brackets", "[[app.log:L1]] [app.log:L2]", "<log-1||L1>{ }<log-1||L2>"],
    ["a bracket too many at its end, which is text", "[app.log:L3]] x", "<log-1||L3>] x"],
    ["at the end of a line, and of the text", "a [app.log:L3]\nb [app.log:L4]", "a{ }<log-1||L3>\nb{ }<log-1||L4>"],
    ["with the direction marks a model puts in mixed text", "הקנס ‏[‎app.log:L12‎]‏.", "הקנס ‏<log-1||L12>‏."],
    ["before a parenthesis that a space parts from it", "[app.log:L3] (twice)", "<log-1||L3> (twice)"],
  ])("%s: %s", (_name, text, pieces) => {
    for (const size of [text.length, 7, 2, 1]) expect(shown(cut(text, BOTH, size)), `${size} at a time`).toBe(pieces);
  });

  it("a file whose name has a colon, or starts as another's does", () => {
    const odd: MarkDocument[] = [{ id: "a", name: "report: final.docx" }, { id: "b", name: "report" }, { id: "c", name: "report.docx" }];
    expect(shown(scanMarks("[report: final.docx:L3] [report:L4] [report.docx:L5] [report: draft.docx:L6]", odd))).toBe("<a||L3>{ }<b||L4>{ }<c||L5> [report: draft.docx:L6]");
  });

  it("a name with an accent, written with the accent apart and cut before it", () => {
    const cv: MarkDocument = { id: "cv-1", name: "résumé.pdf" };
    const text = "see [re\u0301sume\u0301.pdf:L2].";
    for (const size of [text.length, 3, 1]) expect(shown(cut(text, [cv], size)), `${size} at a time`).toBe("see{ }<cv-1||L2>.");
  });

  it.each([
    ["a place with no file", "[L12] [Row 3] [L4, L9]", [LOG]],
    ["a sheet with no file", "[Sales:Row 8]", [SALES]],
    ["the label of a Markdown link", "[app.log:L3](https://example.com/app.log) and [app.log:L4]()", BOTH],
    ["a file that is not in the question", "[other.txt:L3]", BOTH],
    ["other words in the brackets", "[see app.log:L3] [app.log:L3 and more] [app.log:L8, Page 2 image]", BOTH],
    ["a place of no form", "[app.log:12] [app.log:line 12] [app.log:L0] [app.log]", BOTH],
    ["a mark across lines", "[app.log:\nL3]", BOTH],
    ["one bracket of two at its start", "[[app.log:L3] and more", BOTH],
    ["an inline code span", "run `[app.log:L3]` here", BOTH],
    ["a fenced block", "```\n[app.log:L3]\n```", BOTH],
    ["a bracket left open", "[app.log:L3", BOTH],
    ["a checkbox, an index and a footnote", "- [ ] todo [x] a[0] and more [1]", BOTH],
  ])("not %s", (_name, text, documents) => {
    for (const size of [text.length, 7, 2, 1]) expect(shown(cut(text, documents, size)), `${size} at a time`).toBe(text);
  });

  it("is in parentheses of its own as any mark: they go, in the text shown", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    const parentheses = new OwnParentheses();
    const pieces = [...parentheses.push(scanner.push("Within 90 days ([app.log:L33]).")), ...parentheses.push(scanner.flush()), ...parentheses.flush()];
    expect(shown(pieces)).toBe("Within 90 days{ }<log-1||L33>.");
  });

  it("says where it is, and how it was written", () => {
    const text = "ab [app.log:L1] cd [app.log:L2]";
    const marks = scanMarks(text, BOTH).flatMap((piece) => ("mark" in piece ? [piece] : []));
    expect(marks.map((piece) => [piece.start, piece.end, piece.mark.written])).toEqual([[3, 15, "[app.log:L1]"], [19, 31, "[app.log:L2]"]]);
    for (const piece of marks) expect(text.slice(piece.start, piece.end)).toBe(piece.mark.written);
    expect(markInBrackets(marks[0]!.mark, "app.log")).toBe("(app.log L1)");
    expect(markWritten(marks[0]!.mark, "app.log")).toBe("[[app.log:L1]]");
  });

  it("gives its file to the mark with no file after it", () => {
    expect(shown(scanMarks("[app.log:L141]: [[L7]] [sales.xlsx:Sales:Row 2] [[Row 3]]", BOTH))).toBe(`<log-1||L141>:{ }<log-1^||L7>{ }<${S}|Sales|R2>{ }<${S}^||R3>`);
  });

  it("holds one bracket back only while what follows may be a file's name, and one character after the mark", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    // No file of the question starts so: given at once.
    expect(scanner.push("a [te")).toEqual([{ text: "a [te" }]);
    expect(scanner.push("xt](u) [")).toEqual([{ text: "xt](u)" }]);
    // The start of "app.log": held, with the space before it, until it is no name any more.
    expect(scanner.push("app")).toEqual([]);
    expect(scanner.push(" store] [app.log:L3]")).toEqual([{ text: " [app store]" }]);
    // The mark waits for the character after it.
    expect(scanner.push(".")).toEqual([{ mark: { written: "[app.log:L3]", file: "app.log", ids: ["log-1"], places: [{ from: 3, to: 3, form: "line" }] }, before: " ", start: 24, end: 36 }, { text: "." }]);
    expect(scanner.push(" [app.log:L4]")).toEqual([]);
    expect(scanner.push("(http://x)")).toEqual([{ text: " [app.log:L4](http://x)" }]);
    expect(scanner.push(" [app.log:L5]")).toEqual([]);
    expect(shown(scanner.flush())).toBe("{ }<log-1||L5>");
    // The most held at once: the space and the mark. Only two brackets are counted as a hold.
    expect(scanner.holds()).toEqual({ characters: 13, times: 0 });
  });

  it("a run longer than a mark can be is not held back", () => {
    const long = `[app.log:${"L1,".repeat(120)}`;
    expect(long.length).toBeGreaterThan(MARK_CHARACTERS);
    const scanner = new MarkScanner(new MarkReader(BOTH));
    expect(shown(scanner.push(long))).toBe(long);
  });

  it("is taken back with its request, also while it waits for the character after it", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    scanner.push("a");
    scanner.flush();
    const memory = scanner.memory();
    expect(scanner.push(" [app.log:L1]")).toEqual([]);
    scanner.rewind(memory);
    expect(shown([...scanner.push(" b"), ...scanner.flush()])).toBe(" b");
  });

  it("with no document in the question, nothing is held", () => {
    const scanner = new MarkScanner(new MarkReader([]));
    expect(scanner.push("[app.log:L3] [a")).toEqual([{ text: "[app.log:L3] [a" }]);
  });
});

describe("a range written as two marks joined by a dash, read as the one mark it is (0.99.19)", () => {
  it.each([
    // As Gemini 4 Hydrogen wrote it, at low, medium and high thinking (2026-12-06).
    ["In the 15 lines before the failure ([[app.log:L1172]]–[[app.log:L1186]], spanning `08:35:15` to `08:35:43`), the log", "In the 15 lines before the failure (<log-1||L1172-1186>, spanning `08:35:15` to `08:35:43`), the log"],
    ["two slow queries ([[app.log:L1172]]–[[app.log:L1173]]).", "two slow queries (<log-1||L1172-1173>)."],
    ["- **Slow-query warnings ([[app.log:L1172]]–[[app.log:L1173]]):** `gateway`", "- **Slow-query warnings (<log-1||L1172-1173>):** `gateway`"],
    ["lines [[app.log:L1172]]–[[app.log:L1186]]), the log", "lines{ }<log-1||L1172-1186>), the log"],
    // The dashes a range is written with, and a space on either side.
    ["[[app.log:L3]]-[[app.log:L9]]", "<log-1||L3-9>"],
    ["[[app.log:L3]]—[[app.log:L9]]", "<log-1||L3-9>"],
    ["see [[app.log:L3]] – [[app.log:L9]].", "see{ }<log-1||L3-9>."],
    // The file by its name in one and by its ID in the other, and with no file in the second.
    ["[[app.log:L3]]–[[log-1:L9]]", "<log-1||L3-9>"],
    // Rows of one sheet.
    ["[[sales.xlsx:Sales:Row 8]]–[[sales.xlsx:Sales:Row 12]]", `<${S}|Sales|R8-12>`],
  ])("%s", (text, pieces) => {
    expect(shown(scanMarks(text, BOTH))).toBe(pieces);
    for (const size of [1, 2, 7]) expect(cut(text, BOTH, size)).toEqual(scanMarks(text, BOTH));
  });

  it.each([
    ["marks of two files", "[[app.log:L3]]–[[sales.xlsx:Row 9]]", `<log-1||L3>–<${S}||R9>`],
    ["rows of two sheets", "[[sales.xlsx:Sales:Row 8]]–[[sales.xlsx:לקוחות 2026:Row 12]]", `<${S}|Sales|R8>–<${S}|לקוחות 2026|R12>`],
    ["a line and a row", "[[sales.xlsx:L3]]–[[sales.xlsx:Row 9]]", `<${S}||L3>–<${S}||R9>`],
    ["the second before the first", "[[app.log:L9]]–[[app.log:L3]]", "<log-1||L9>–<log-1||L3>"],
    ["the same line twice", "[[app.log:L3]]–[[app.log:L3]]", "<log-1||L3>–<log-1||L3>"],
    ["a list before the dash", "[[app.log:L3, L5]]–[[app.log:L9]]", "<log-1||L3,L5>–<log-1||L9>"],
    ["a range after the dash", "[[app.log:L3]]–[[app.log:L9-L12]]", "<log-1||L3>–<log-1||L9-12>"],
    ["words after the dash", "[[app.log:L3]] – see [[app.log:L9]]", "<log-1||L3> – see{ }<log-1||L9>"],
    ["a comma, as a list is written", "[[app.log:L3]], [[app.log:L9]]", "<log-1||L3>,{ }<log-1||L9>"],
    ["two spaces before the second mark", "[[app.log:L3]]–  [[app.log:L9]]", "<log-1||L3>–{  }<log-1||L9>"],
    ["a third mark after a range: it starts no second range", "[[app.log:L3]]–[[app.log:L9]]–[[app.log:L12]]", "<log-1||L3-9>–<log-1||L12>"],
    ["a dash and no mark", "[[app.log:L3]]–", "<log-1||L3>–"],
    ["a dash at the end of a line", "[[app.log:L3]] –\n[[app.log:L9]]", "<log-1||L3> –\n<log-1||L9>"],
  ])("no range: %s", (_name, text, pieces) => {
    expect(shown(scanMarks(text, BOTH))).toBe(pieces);
    for (const size of [1, 2, 7]) expect(cut(text, BOTH, size)).toEqual(scanMarks(text, BOTH));
  });

  it("says where it is, and how it was written: from the first bracket to the last", () => {
    const text = "x [[app.log:L3]] – [[app.log:L9]] y";
    const [, piece] = scanMarks(text, BOTH);
    expect(piece).toEqual({ mark: { written: "[[app.log:L3]] – [[app.log:L9]]", file: "app.log", ids: ["log-1"], places: [{ from: 3, to: 9, form: "line" }] }, before: " ", start: 2, end: 33 });
    expect(markInBrackets((piece as { mark: Parameters<typeof markInBrackets>[0] }).mark, "app.log")).toBe("(app.log L3-L9)");
  });

  it("a mark waits for what follows it, for one character: then it is given", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    expect(shown(scanner.push("a [[app.log:L3]]"))).toBe("a");
    expect(shown(scanner.push("."))).toBe("{ }<log-1||L3>.");
    expect(shown(scanner.push(" b [[app.log:L4]]"))).toBe(" b");
    expect(shown(scanner.push("–"))).toBe("");
    expect(shown(scanner.push("[[app.log:L8]"))).toBe("");
    expect(shown(scanner.push("] c"))).toBe("{ }<log-1||L4-8> c");
    // At the end of a request nothing follows: the mark is given.
    expect(shown(scanner.push(" d [[app.log:L9]] –"))).toBe(" d");
    expect(shown(scanner.flush())).toBe("{ }<log-1||L9> –");
  });

  it("is taken back with its request, also while it waits", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    scanner.push("a.");
    scanner.flush();
    const memory = scanner.memory();
    expect(shown(scanner.push(" b [[app.log:L4]]–"))).toBe(" b");
    scanner.rewind(memory);
    expect(shown([...scanner.push("[[app.log:L8]] c"), ...scanner.flush()])).toBe("<log-1||L8> c");
  });
});

describe("a whole mark alone in an inline code span, read as the mark it is (0.99.19)", () => {
  const H = HEBREW.id;
  it.each([
    // As Gemini 4 Hydrogen wrote every mark of an answer about a file with a Hebrew name, at medium thinking (2026-12-06).
    ["* **שגיאת התשלום (`PAY-7731`):** התרחשה בבקשה `rq-58f2c1` (`[[יומן שרת.log:L1187]]`).", `* **שגיאת התשלום (\`PAY-7731\`):** התרחשה בבקשה \`rq-58f2c1\` (<${H}||L1187>).`],
    ["על ידי המשתמש `u-40817` (`[[יומן שרת.log:L1180]]`).", `על ידי המשתמש \`u-40817\` (<${H}||L1180>).`],
    // As 5 recorded answers of the evals have it.
    ["run `[[app.log:L3]]` here", "run{ }<log-1||L3> here"],
    ["`[[app.log:L4, L9]]`", "<log-1||L4,L9>"],
    ["``[[app.log:L3]]``", "<log-1||L3>"],
    ["`[[sales.xlsx:Sales:Row 8]]`.", `<${S}|Sales|R8>.`],
    // Two of them with a dash between are a range, as two marks are.
    ["`[[app.log:L3]]`–`[[app.log:L9]]`", "<log-1||L3-9>"],
    // Other code on the line stays code.
    ["`a` `[[app.log:L3]]` `b`", "`a`{ }<log-1||L3> `b`"],
  ])("%s", (text, pieces) => {
    const documents = [...BOTH, HEBREW];
    expect(shown(scanMarks(text, documents))).toBe(pieces);
    for (const size of [1, 2, 7]) expect(cut(text, documents, size)).toEqual(scanMarks(text, documents));
  });

  it("says where it is, and how it was written: with its backticks", () => {
    const text = "x `[[app.log:L3]]` y";
    const [, piece] = scanMarks(text, BOTH);
    expect(piece).toEqual({ mark: { written: "`[[app.log:L3]]`", file: "app.log", ids: ["log-1"], places: [{ from: 3, to: 3, form: "line" }] }, before: " ", start: 2, end: 18 });
    expect(text.slice(2, 18)).toBe("`[[app.log:L3]]`");
  });

  it("holds a code span back only while it may be a mark alone", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    // Code that does not start with a bracket is given as it comes, after its first character.
    expect(shown(scanner.push("a `"))).toBe("a");
    expect(shown(scanner.push("x"))).toBe(" `x");
    expect(shown(scanner.push("` b `"))).toBe("` b");
    expect(shown(scanner.push("[[app.log"))).toBe("");
    expect(shown(scanner.push(":L3]]`"))).toBe("");
    // The character after the backticks closes the span; the mark then waits one more, as any mark.
    expect(shown(scanner.push(" c"))).toBe("{ }<log-1||L3> c");
    expect(shown(scanner.push(" `[[app.log:L4]] and"))).toBe(" `[[app.log:L4]] and");
    expect(shown(scanner.flush())).toBe("");
    // At the end of a request the span closes on its backticks.
    expect(shown([...scanner.push("d `[[app.log:L5]]`"), ...scanner.flush()])).toBe("d{ }<log-1||L5>");
    expect(shown([...scanner.push("e `[[app.log:L6]]"), ...scanner.flush()])).toBe("e `[[app.log:L6]]");
  });

  it("is taken back with its request, also while it is held", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    scanner.push("a.");
    scanner.flush();
    const memory = scanner.memory();
    expect(shown(scanner.push(" b `[[app.log:L4]]"))).toBe(" b");
    scanner.rewind(memory);
    expect(shown([...scanner.push(" c `[[app.log:L8]]`"), ...scanner.flush()])).toBe(" c{ }<log-1||L8>");
  });
});

describe("the document ID of a file alone in double brackets, read as a mark of the file (0.99.19)", () => {
  const H = HEBREW.id;
  it.each([
    // As Gemini 3.5 Flash-Lite wrote it about a file with a Hebrew name (2026-12-06).
    [`על פי יומן השרת [[${H}]]:`, `על פי יומן השרת{ }<${H}||>:`],
    ["[[log-1]]", "<log-1||>"],
    ["[[LOG-1]] and ( [[log-1]] )", "<log-1||> and ({ }<log-1||> )"],
    ["`[[log-1]]`", "<log-1||>"],
    // A mark with no file after it is of that file.
    [`[[${S}]] [[Row 8]]`, `<${S}||>{ }<${S}^||R8>`],
  ])("%s", (text, pieces) => {
    const documents = [...BOTH, HEBREW];
    expect(shown(scanMarks(text, documents))).toBe(pieces);
    for (const size of [1, 2, 7]) expect(cut(text, documents, size)).toEqual(scanMarks(text, documents));
  });

  it("has no place, and is written out with the file's name", () => {
    const [piece] = scanMarks("[[log-1]]", BOTH);
    expect(piece).toEqual({ mark: { written: "[[log-1]]", file: "log-1", ids: ["log-1"], places: [] }, before: "", start: 0, end: 9 });
    expect(markInBrackets({ places: [] }, "app.log")).toBe("(app.log)");
    expect(markWritten({ places: [] }, "app.log")).toBe("[[app.log]]");
  });

  it("is no start of a range, and with no document in the question it is text", () => {
    expect(shown(scanMarks("[[log-1]]–[[log-1:L9]]", BOTH))).toBe("<log-1||>–<log-1||L9>");
    expect(shown(scanMarks("[[log-1]]", []))).toBe("[[log-1]]");
    // The notes of a whole-file read name their file by no ID: empty brackets are text.
    expect(shown(scanMarks("[[]] [[ ]]", [{ id: "", name: "contract.docx" }]))).toBe("[[]] [[ ]]");
  });
});

describe("parentheses that hold marks alone, for the text shown", () => {
  /** The scanner's pieces of `text`, `size` characters at a time, through `OwnParentheses`. */
  const own = (text: string, size = text.length || 1): { pieces: string; most: number } => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    const parentheses = new OwnParentheses();
    const pieces: MarkPiece[] = [];
    const add = (more: MarkPiece[]) => {
      for (const piece of more) {
        const last = pieces.at(-1);
        if ("text" in piece && last && "text" in last) last.text += piece.text;
        else pieces.push("text" in piece ? { text: piece.text } : piece);
      }
    };
    for (let at = 0; at < text.length; at += size) add(parentheses.push(scanner.push(text.slice(at, at + size))));
    add(parentheses.push(scanner.flush()));
    add(parentheses.flush());
    return { pieces: shown(pieces), most: parentheses.most() };
  };

  it.each([
    // Flash-Lite, 5 times in 2 recorded answers: "… 90 ימים ([[policy-1:L33]])."
    ["Within 90 days ([[app.log:L33]]).", "Within 90 days{ }<log-1||L33>."],
    ["x ([[app.log:L4]], [[app.log:L9]]).", "x{ }<log-1||L4>,{ }<log-1||L9>."],
    ["x ([[app.log:L4]]; [[app.log:L9]] [[app.log:L12]])", "x{ }<log-1||L4>;{ }<log-1||L9>{ }<log-1||L12>"],
    ["x ( [[app.log:L4]] ) y", "x{ }<log-1||L4> y"],
    ["f([[app.log:L4]])", "f<log-1||L4>"],
    ["([[app.log:L4]])\n([[sales.xlsx:Sales:Row 8]])", `<log-1||L4>\n<${S}|Sales|R8>`],
    ["a ([[app.log:L4]]) (b) ([[app.log:L9]])", "a{ }<log-1||L4> (b){ }<log-1||L9>"],
  ])("go: %s", (text, pieces) => {
    for (const size of [text.length, 7, 2, 1]) expect(own(text, size).pieces, `${size} at a time`).toBe(pieces);
  });

  it.each([
    ["words beside the mark", "x (see [[app.log:L4]]).", "x (see{ }<log-1||L4>)."],
    ["words after the mark", "x ([[app.log:L4]] and more).", "x (<log-1||L4> and more)."],
    ["words between two marks", "x ([[app.log:L4]], see [[app.log:L9]]).", "x (<log-1||L4>, see{ }<log-1||L9>)."],
    ["two separators", "x ([[app.log:L4]],, [[app.log:L9]]).", "x (<log-1||L4>,,{ }<log-1||L9>)."],
    ["never closed", "x ([[app.log:L4]]", "x (<log-1||L4>"],
    ["closed on another line", "x ([[app.log:L4]]\n)", "x (<log-1||L4>\n)"],
    ["no mark in them", "x ([[other.txt:L3]]) and (y) and (", "x ([[other.txt:L3]]) and (y) and ("],
    ["a mark after them", "(a) [[app.log:L4]]", "(a){ }<log-1||L4>"],
    ["two pairs", "x (([[app.log:L4]]))", "x (<log-1||L4>)"],
  ])("stay, with %s", (_name, text, pieces) => {
    for (const size of [text.length, 7, 2, 1]) expect(own(text, size).pieces, `${size} at a time`).toBe(pieces);
  });

  it("holds no more than a mark may be long: a longer run of marks stays as written", () => {
    const marks = Array.from({ length: 30 }, (_, index) => `[[app.log:L${index + 1}]]`).join(", ");
    expect(marks.length).toBeGreaterThan(MARK_CHARACTERS);
    const read = own(`x (${marks}).`, 5);
    expect(read.pieces.startsWith("x (<log-1||L1>,{ }<log-1||L2>")).toBe(true);
    expect(read.pieces.endsWith("<log-1||L30>).")).toBe(true);
    expect(read.most).toBeLessThanOrEqual(MARK_CHARACTERS + "[[app.log:L30]]".length + 2);
  });

  it("says the most it held: the parentheses' text up to where they close", () => {
    expect(own("ab ([[app.log:L4]], [[app.log:L9]]).", 3).most).toBe(" ([[app.log:L4]], [[app.log:L9]]".length);
    expect(own("no parentheses [[app.log:L4]] here").most).toBe(0);
    // The same however the text is cut, also when the parentheses do not close on marks alone:
    // the text that follows the last mark is not counted.
    const open = "x ([[app.log:L4]][[app.log:L9]]،(`code [[app.log:L1]] and more";
    for (const size of [open.length, 7, 2, 1]) expect(own(open, size).most, `${size} at a time`).toBe(" ([[app.log:L4]][[app.log:L9]]".length);
  });

  it("holds nothing after reset: the text it was of is taken back", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    const parentheses = new OwnParentheses();
    const start = scanner.memory();
    expect(shown(parentheses.push(scanner.push("x ([[app.log:L4]]")))).toBe("x");
    // As a take-back does: the scanner goes back too, since the mark still waits there for what follows it (0.99.19).
    parentheses.reset();
    scanner.rewind(start);
    expect(shown([...parentheses.push(scanner.push(") y")), ...parentheses.push(scanner.flush()), ...parentheses.flush()])).toBe(") y");
  });
});

describe("what stays as written", () => {
  it.each([
    ["a file that is not in the question", "see [[other.txt:L3]]"],
    ["other words in the brackets", "[[see app.log:L3]] and [[app.log:L3 and more]]"],
    ["a place of no form", "[[app.log:12]] [[app.log:line 12]] [[app.log:L0]] [[app.log:L9-L3]]"],
    ["lines and rows in one list", "[[sales.xlsx:Sales:Row 4, L5]]"],
    ["a sheet before lines", "[[sales.xlsx:Sales:L12]]"],
    // The three shapes the pilot held once each: listed as limits.
    ["a sheet and no row", "[[sales.xlsx:Sales]]"],
    ["a range with a word", "[[sales.xlsx:Sales:Row 5 עד Row 50]]"],
    ["a tool's field inside", "[[log-1:L7-L53, total_matching_lines: 28]]"],
    ["a word that is no sheet, before rows", "[[the table:Row 5]]"],
    ["a word that is no sheet of the workbook", "[[sales.xlsx:Totals:Row 5]]"],
    ["a link", "a link [text](http://x/[[y]])"],
    ["a mark across lines", "[[app.log:\nL3]]"],
    ["a wiki link", "[[Home page]] [[a|b]]"],
    ["a file's name alone", "[[app.log]] [[sales.xlsx]]"],
    ["a document ID that is no file of the question", "[[doc_ffffffffffffffffffffffffffffffff]]"],
    ["a document ID alone in one bracket", "[log-1]"],
    ["a document ID with a colon and no place, or twice", "[[log-1:]] [[log-1, log-1]]"],
    ["an inline code span that holds more than a mark", "run `x [[app.log:L3]]`, `[[app.log:L3]] x`, ` [[app.log:L3]]` and `[[app.log:L3]][[app.log:L4]]` here"],
    ["a mark of no file of the question, in a code span", "run `[[other.txt:L3]]` here"],
    ["one bracket on each side, in a code span", "run `[app.log:L3]` here"],
    ["a code span left open, with a mark", "run `[[app.log:L3]] here"],
    ["a code span left open at the end of the text", "run `[[app.log:L3]]"],
    ["a code span left open at the end of its line", "run `[[app.log:L3]]\nhere"],
    ["backticks that do not close the span", "run ``[[app.log:L3]]` here"],
    ["a span of two backticks", "run ``x ` [[app.log:L3]]`` here"],
    ["a fenced block", "```\n[[app.log:L3]]\n```"],
    ["a fenced block with a word, indented", "  ```json\n{\"a\": \"[[app.log:L3]]\"}\n  ```"],
    ["a tilde fence", "~~~\n[[app.log:L3]]\n~~~"],
    ["brackets left open", "[[app.log:L3"],
  ])("%s", (_name, text) => {
    expect(shown(scanMarks(text, BOTH))).toBe(text);
  });

  it("a word before rows is no sheet of a file that is no workbook", () => {
    expect(shown(scanMarks("[[Sheet1:Row 5]] [[Row 5]]", [{ id: "c", name: "orders.csv" }]))).toBe("[[Sheet1:Row 5]]{ }<c||R5>");
  });

  it("a run longer than a mark can be is not held back", () => {
    const long = `[[${"x".repeat(400)}`;
    const scanner = new MarkScanner(new MarkReader(BOTH));
    expect(shown(scanner.push(long))).toBe(long);
  });

  it("text after code is read again", () => {
    expect(shown(scanMarks("`a` [[app.log:L3]]\n```\nx\n```\n[[app.log:L4]] ~ [[app.log:L5]]", BOTH))).toBe("`a`{ }<log-1||L3>\n```\nx\n```\n<log-1||L4> ~{ }<log-1||L5>");
    // A span left open ends with its paragraph.
    expect(shown(scanMarks("it`s [[app.log:L3]]\n\n[[app.log:L4]]", BOTH))).toBe("it`s [[app.log:L3]]\n\n<log-1||L4>");
  });

  it("brackets before a mark are text", () => {
    expect(shown(scanMarks("[[[app.log:L3]]] [[see [[app.log:L4]]", BOTH))).toBe("[<log-1||L3>] [[see{ }<log-1||L4>");
  });
});

describe("the scanner, a piece at a time", () => {
  const text = [
    "הקנס הוא 5% [[app.log:L1203]], ועוד [[sales.xlsx:לקוחות 2026:Row 8]].",
    "- item [[app.log:L4, L9]]\n- `[[app.log:L1]]` and [[other.txt:L2]]",
    "```\n[[app.log:L3]]\n```\nafter [[log-1:L5-L7]] [[app.log:L8]]\n\n| a | [[Sales:Row 2]] |",
    "list [[app.log:L6], [L19], [L21]] and [[L5]] 😀 [[app.log:L7]–[L18]]",
    "one bracket [app.log:L3], a link [app.log:L4](http://x) and [text](http://y), [ ] [L5] [app] [app.log:L6, note] ([sales.xlsx:Sales:Row 2])",
    "at the end of a line [log-1:L8]\nand of the text [app.log:L9]",
  ].join("\n");
  const whole = scanMarks(text, BOTH);

  it.each([1, 2, 3, 7, 16, 64])("%i characters at a time gives the same pieces, at the same places", (size) => {
    expect(cut(text, BOTH, size)).toEqual(whole);
  });

  it("a mark's place is where it is written", () => {
    for (const piece of whole) if ("mark" in piece) expect(text.slice(piece.start, piece.end)).toBe(piece.mark.written);
  });

  it("holds back only what may be a mark, and the spaces before it", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    expect(scanner.push("The fee is 5% ")).toEqual([{ text: "The fee is 5%" }]);
    expect(scanner.push("[[app.")).toEqual([]);
    expect(scanner.push("log:L12]] and")).toEqual([{ mark: { written: "[[app.log:L12]]", file: "app.log", ids: ["log-1"], places: [{ from: 12, to: 12, form: "line" }] }, before: " ", start: 14, end: 29 }, { text: " and" }]);
    expect(scanner.push(" [x")).toEqual([{ text: " [x" }]);
    expect(scanner.push(" [[app.log")).toEqual([]);
    expect(scanner.flush()).toEqual([{ text: " [[app.log" }]);
    // The most held at once: the space and the mark, up to its last bracket.
    expect(scanner.holds()).toEqual({ characters: 15, times: 2 });
  });

  it("starts afresh after flush: a fence left open in one request does not hide the next one's marks", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    scanner.push("```\nopen");
    scanner.flush();
    expect(shown([...scanner.push("[[app.log:L3]]"), ...scanner.flush()])).toBe("<log-1||L3>");
  });

  it("goes back to where a request began: its text is taken back, with the file its marks named", () => {
    const scanner = new MarkScanner(new MarkReader(BOTH));
    scanner.push("a [[app.log:L1]]");
    scanner.flush();
    const memory = scanner.memory();
    scanner.push("\n\nb [[sales.xlsx:Sales:Row 2]] [[");
    scanner.rewind(memory);
    const again = [...scanner.push("\n\nc [[L9]]"), ...scanner.flush()];
    expect(shown(again)).toBe("\n\nc{ }<log-1^||L9>");
    expect(again[1]).toMatchObject({ start: 20, end: 26 });
  });
});

describe("a mark written out", () => {
  const first = (text: string, documents: readonly MarkDocument[] = BOTH) => {
    const piece = scanMarks(text, documents)[0]!;
    if (!("mark" in piece)) throw new Error("not a mark");
    return piece.mark;
  };

  it.each([
    ["[[app.log:L1203]]", "(app.log L1203)"],
    ["[[log-1:L4, L9-L12]]", "(app.log L4, L9-L12)"],
    ["[[sales.xlsx:Sales:Row 4, Row 5]]", "(sales.xlsx, Sales, Row 4, Row 5)"],
    ["[[sales.xlsx:Sales:Rows 8-12]]", "(sales.xlsx, Sales, Row 8-12)"],
  ])("%s in brackets, with the file's name", (text, written) => {
    const mark = first(text);
    expect(markInBrackets(mark, BOTH.find((document) => document.id === mark.ids[0])!.name)).toBe(written);
  });

  it("with no file", () => {
    expect(markInBrackets(first("[[L12]]", [LOG]))).toBe("(L12)");
    expect(markInBrackets(first("[[Sales:Row 8]]"))).toBe("(Sales, Row 8)");
  });

  it("as a mark again", () => {
    expect(markWritten(first("[[app.log:L7]–[L18], [L20]]"), "app.log")).toBe("[[app.log:L7-L18, L20]]");
    expect(markWritten(first("[[sales.xlsx:Sales:Rows 8-12]]"), "sales.xlsx")).toBe("[[sales.xlsx:Sales:Row 8-12]]");
    expect(markWritten(first("[[L12]]", [LOG]))).toBe("[[L12]]");
  });
});
