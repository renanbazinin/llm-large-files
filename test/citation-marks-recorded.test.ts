// The reader of citation marks on every recorded answer. The corpus is the answer of every question
// of every cassette (evals/cassettes/<model>/<case>/case.json: its `modelText`, else its `answer`),
// so it grows when the cassettes are recorded again. On each answer nothing may throw, the scanner
// must give the same pieces however the answer is cut, and a double bracket that is no mark must
// be of a shape listed here. A new shape on real text fails this test: more of a listed shape,
// in any answer, does not, so a recording made again edits nothing here unless a model wrote a
// mark in a new way (until 0.99.17 the test listed each such bracket by its answer, and the count
// of marks, typed again at each recording). A new rule of the reader needs a shape in this corpus
// first: a rule for a way of writing a mark that no recorded answer uses is not added
// (CONTRIBUTING.md, "A parser rule needs a recorded shape"). One rule's shape is recorded elsewhere:
// the mark with one square bracket on each side (0.99.19) was counted live on 2026-12-06 in
// questions about a small file sent whole with no tool, a kind no cassette holds; the answers it
// was read from are in test/citation-marks.test.ts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evalCases } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { MarkReader, MarkScanner, OwnParentheses, scanMarks, type MarkDocument, type MarkPiece } from "../src/citation-marks.js";
import { sheetNamesOf } from "../src/locators.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));

/** A double bracket left in the text, with the character before it and the one after it. */
type Left = { text: string; before: string; after: string };

// The shapes of the double brackets of the recorded answers that are no mark. Each stays in the
// text the user sees, with no chip. The reader has a rule for neither; a rule for one starts
// here. When the recordings were made with citation marks they held 7 such brackets beside 820
// marks. Two more shapes got their rule on 2026-12-04, by the user's word (16 marks): a list with
// the "L" before its first number only, "L28,81,153", and the sheet as the workbook's text heads
// it, "Sheet 1: תקציב".
const NOT_MARK_SHAPES: Array<{ shape: string; is: (left: Left) => boolean }> = [
  // A whole mark, alone in an inline code span, "`[[orders.csv:L8]]`": code is left as written.
  { shape: "alone in a code span", is: ({ before, after }) => before === "`" && after === "`" },
  // Line numbers with no "L": "[[cleaning-1:7-158]]", "[[cleaning-1:141]]".
  { shape: "numbers with no L", is: ({ text }) => /^\[\[[^\]:\n]+:\d+(?:-\d+)?\]\]$/u.test(text) },
];

type Question = { turn?: number; modelText?: string; answer?: string };

/**
 * The pieces of `text` pushed `size` characters at a time, the text between two marks as one piece.
 * With `shown`, as an answer shows them: through `OwnParentheses`.
 */
function cut(text: string, reader: MarkReader, size: number, shown = false): MarkPiece[] {
  const scanner = new MarkScanner(reader);
  const parentheses = shown ? new OwnParentheses() : undefined;
  const pieces: MarkPiece[] = [];
  const add = (more: MarkPiece[]) => {
    for (const piece of parentheses ? parentheses.push(more) : more) {
      const last = pieces.at(-1);
      if ("text" in piece && last && "text" in last) last.text += piece.text;
      else pieces.push("text" in piece ? { text: piece.text } : piece);
    }
  };
  for (let at = 0; at < text.length; at += size) add(scanner.push(text.slice(at, at + size)));
  add(scanner.flush());
  if (parentheses) for (const piece of parentheses.flush()) pieces.push(piece);
  return pieces;
}

/** How many "(" the text pieces hold. */
const opened = (pieces: MarkPiece[]): number => pieces.reduce((sum, piece) => sum + ("text" in piece ? piece.text.split("(").length - 1 : 0), 0);

describe("the reader of citation marks on the recorded answers", { timeout: 120_000 }, () => {
  it("does not throw, reads the same however the answer is cut, and leaves only double brackets of the shapes listed", async () => {
    const library = await evalLibrary();
    const cases = new Map(evalCases(library.facts).map((one) => [one.id, one]));
    const documents = new Map<string, MarkDocument>();
    for (const [id, name] of Object.entries(library.names)) {
      const meta = await library.files.getMeta(id);
      const sheets = meta ? sheetNamesOf(meta) : undefined;
      documents.set(id, { id, name, ...(sheets ? { sheets } : {}) });
    }
    const found = { threw: [] as string[], cut: [] as string[], newShapes: [] as string[], moreParentheses: [] as string[] };
    let answers = 0;
    let marks = 0;
    for (const model of readdirSync(CASSETTES).sort()) {
      for (const caseId of readdirSync(path.join(CASSETTES, model)).sort()) {
        const file = path.join(CASSETTES, model, caseId, "case.json");
        if (!existsSync(file)) continue;
        const questions = (JSON.parse(readFileSync(file, "utf8")) as { questions: Question[] }).questions;
        for (const [index, question] of questions.entries()) {
          const text = typeof question.modelText === "string" ? question.modelText : question.answer;
          if (typeof text !== "string" || text === "") continue;
          answers++;
          const turn = question.turn ?? index + 1;
          const id = `${model}/${caseId}#${turn}`;
          // The documents of the question, as `askWithFiles` gives them to its scanner.
          const reader = new MarkReader((cases.get(caseId)?.turns[turn - 1]?.documentIds ?? []).flatMap((one) => (documents.has(one) ? [documents.get(one)!] : [])));
          try {
            const whole = scanMarks(text, reader);
            for (const size of [7, 1]) if (JSON.stringify(cut(text, reader, size)) !== JSON.stringify(whole)) found.cut.push(`${id}, ${size} at a time`);
            marks += whole.filter((piece) => "mark" in piece).length;
            const left = whole.flatMap((piece) => ("text" in piece
              ? [...piece.text.matchAll(/\[\[[^\n]{0,300}?\]\]/gu)].map((match): Left => ({ text: match[0], before: piece.text[match.index - 1] ?? "", after: piece.text[match.index + match[0].length] ?? "" }))
              : []));
            for (const one of left) if (!NOT_MARK_SHAPES.some((known) => known.is(one))) found.newShapes.push(`${id}: ${one.before}${one.text}${one.after}`);
            // As shown: the same pieces however it is cut, and the same marks as read, in the same order.
            const shown = cut(text, reader, text.length || 1, true);
            for (const size of [7, 1]) if (JSON.stringify(cut(text, reader, size, true)) !== JSON.stringify(shown)) found.cut.push(`${id}, as shown, ${size} at a time`);
            if (JSON.stringify(shown.flatMap((piece) => ("mark" in piece ? [piece.mark] : []))) !== JSON.stringify(whole.flatMap((piece) => ("mark" in piece ? [piece.mark] : [])))) found.cut.push(`${id}, as shown: other marks`);
            // The parentheses that hold marks alone go in the text shown (`OwnParentheses`): none is added.
            if (opened(shown) > opened(whole)) found.moreParentheses.push(id);
          } catch (error) {
            found.threw.push(`${id}: ${String(error)}`);
          }
        }
      }
    }
    expect(answers).toBeGreaterThan(0);
    // Most answers cite: marks no longer read at all would fail here.
    expect(marks).toBeGreaterThan(answers);
    expect(found).toEqual({ threw: [], cut: [], newShapes: [], moreParentheses: [] });
  });
});
