// The citation marks of an answer (0.99.17): "[[app.log:L1203]]", "[[sales.xlsx:Sales:Row 8]]".
// What is a mark, what stays text, and that the pieces are the same however the text is cut. The
// shapes that are no plain mark and are read all the same come from the answers of the live pilot
// of 2026-12-01 (1,658 citations written under the mark's prompt).
import { describe, expect, it } from "vitest";
import { MarkReader, MarkScanner, markInBrackets, markWritten, scanMarks, type MarkDocument, type MarkPiece } from "../src/citation-marks.js";

const LOG: MarkDocument = { id: "log-1", name: "app.log" };
const SALES: MarkDocument = { id: "doc_0123456789abcdef0123456789abcdef", name: "sales.xlsx", sheets: ["Sales", "לקוחות 2026"] };
const BOTH = [LOG, SALES];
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
    ["one bracket", "[app.log:L3] and a link [text](http://x/[[y]])"],
    ["a mark across lines", "[[app.log:\nL3]]"],
    ["a wiki link", "[[Home page]] [[a|b]]"],
    ["an inline code span", "run `[[app.log:L3]]` here"],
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
