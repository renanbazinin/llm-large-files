// The reader of citation marks on every recorded answer. The corpus is the answer of every question
// of every cassette (evals/cassettes/<model>/<case>/case.json: its `modelText`, else its `answer`),
// so it grows when the cassettes are recorded again. On each answer nothing may throw, the scanner
// must give the same pieces however the answer is cut, the double brackets that are no mark must
// be the ones listed here, each as it is written, and the parentheses that hold marks alone must
// be in the answers listed. A new one on real text fails this test, and so does one that went
// away while the list still names it. A new rule of the reader needs a shape in this corpus first:
// a rule for a way of writing a mark that no recorded answer uses is not added (CONTRIBUTING.md,
// "A parser rule needs a recorded shape").
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evalCases } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { MarkReader, MarkScanner, OwnParentheses, scanMarks, type MarkDocument, type MarkPiece } from "../src/citation-marks.js";
import { sheetNamesOf } from "../src/locators.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));

// The double brackets of the recorded answers that are no mark, by answer, as written: 7 in 3 of the
// 158 answers, beside 820 marks. Each stays in the text the user sees, with no chip. They are of
// two shapes, neither of which the reader has a rule for; a rule for one starts here. Two more
// shapes of these recordings got their rule on 2026-12-04, by the user's word (16 marks): a list
// with the "L" before its first number only, "L28,81,153", and the sheet as the workbook's text
// heads it, "Sheet 1: תקציב".
const NOT_MARKS: Record<string, string[]> = {
  // A whole mark, alone in an inline code span: code is left as written.
  "gemini-3.5-flash-lite/chat-log-orders#1": ["[[payments-service.log:L17280]]", "[[payments-service.log:L25680]]"],
  // The same.
  "gemini-3.5-flash-lite/chat-log-orders#2": ["[[orders.csv:L8]]", "[[orders.csv:L14]]", "[[orders.csv:L20]]"],
  // Line numbers with no "L": "7-158", "141".
  "gemini-3.5-flash-lite/cleaning-sanctions#1": ["[[cleaning-1:7-158]]", "[[cleaning-1:141]]"],
};

// The answers that put marks in parentheses of their own, "… 90 ימים ([[policy-1:L33]]).", and how
// many pairs each has: in the text shown the parentheses go (`OwnParentheses`, 2026-12-04).
const OWN_PARENTHESES: Record<string, number> = {
  "gemini-3.5-flash-lite/chat-uploads#1": 1,
  "gemini-3.5-flash-lite/planted-instruction#1": 4,
};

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
  it("does not throw, reads the same however the answer is cut, and leaves only the double brackets listed", async () => {
    const library = await evalLibrary();
    const cases = new Map(evalCases(library.facts).map((one) => [one.id, one]));
    const documents = new Map<string, MarkDocument>();
    for (const [id, name] of Object.entries(library.names)) {
      const meta = await library.files.getMeta(id);
      const sheets = meta ? sheetNamesOf(meta) : undefined;
      documents.set(id, { id, name, ...(sheets ? { sheets } : {}) });
    }
    const found = { threw: [] as string[], cut: [] as string[], notMarks: {} as Record<string, string[]>, ownParentheses: {} as Record<string, number> };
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
            const left = whole.flatMap((piece) => ("text" in piece ? [...piece.text.matchAll(/\[\[[^\n]{0,300}?\]\]/gu)].map((match) => match[0]) : []));
            if (left.length > 0) found.notMarks[id] = left;
            // As shown: the same pieces however it is cut, and the same marks as read, in the same order.
            const shown = cut(text, reader, text.length || 1, true);
            for (const size of [7, 1]) if (JSON.stringify(cut(text, reader, size, true)) !== JSON.stringify(shown)) found.cut.push(`${id}, as shown, ${size} at a time`);
            if (JSON.stringify(shown.flatMap((piece) => ("mark" in piece ? [piece.mark] : []))) !== JSON.stringify(whole.flatMap((piece) => ("mark" in piece ? [piece.mark] : [])))) found.cut.push(`${id}, as shown: other marks`);
            const pairs = opened(whole) - opened(shown);
            if (pairs !== 0) found.ownParentheses[id] = pairs;
          } catch (error) {
            found.threw.push(`${id}: ${String(error)}`);
          }
        }
      }
    }
    expect(answers).toBeGreaterThanOrEqual(158);
    expect(marks).toBeGreaterThan(0);
    expect(marks).toBe(820);
    expect(found).toEqual({ threw: [], cut: [], notMarks: NOT_MARKS, ownParentheses: OWN_PARENTHESES });
  });
});
