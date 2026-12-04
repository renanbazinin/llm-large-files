// The reader of citation marks on every recorded answer. The corpus is the answer of every question
// of every cassette (evals/cassettes/<model>/<case>/case.json: its `modelText`, else its `answer`),
// so it grows when the cassettes are recorded again. On each answer nothing may throw, the scanner
// must give the same pieces however the answer is cut, and the double brackets that are no mark
// must be the ones listed here, each as it is written. A new one on real text fails this test, and
// so does one that went away while the list still names it. A new rule of the reader needs a shape
// in this corpus first: a rule for a way of writing a mark that no recorded answer uses is not
// added (CONTRIBUTING.md, "A parser rule needs a recorded shape").
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evalCases } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { MarkReader, MarkScanner, scanMarks, type MarkDocument, type MarkPiece } from "../src/citation-marks.js";
import { sheetNamesOf } from "../src/locators.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));

// The double brackets of the recorded answers that are no mark, by answer, as written: 23 in 9 of the
// 158 answers, beside 782 marks. Each stays in the text the user sees, with no chip. They are of
// four shapes, none of which the reader has a rule for; a rule for one starts here.
const NOT_MARKS: Record<string, string[]> = {
  // The sheet as the workbook's text heads it, "Sheet 1: תקציב", where a mark takes its name or its number.
  "gemini-3.5-flash-lite/budget-chat-rows#1": ["[[budget-1:Sheet 1: תקציב:Row 32]]", "[[budget-1:Sheet 1: תקציב:Row 32]]"],
  // The same.
  "gemini-3.5-flash-lite/budget-chat-rows#2": ["[[budget-1:Sheet 1: תקציב:Row 7]]", "[[budget-1:Sheet 1: תקציב:Row 7]]"],
  // A list whose later numbers have no "L": "L28,81,153".
  "gemini-3.5-flash-lite/chat-five-questions-history#2": ["[[חוזה שירותי תחזוקה.docx:L28,81,153]]", "[[חוזה שירותי תחזוקה.docx:L34,97,159]]", "[[חוזה שירותי תחזוקה.docx:L39,102,164]]", "[[חוזה שירותי תחזוקה.docx:L44,108,171]]", "[[חוזה שירותי תחזוקה.docx:L49,113,177]]", "[[חוזה שירותי תחזוקה.docx:L55,118,180]]", "[[חוזה שירותי תחזוקה.docx:L60,124,187]]", "[[חוזה שירותי תחזוקה.docx:L129,191]]"],
  // The same.
  "gemini-3.5-flash-lite/chat-five-questions-history#3": ["[[הסכם שירותי ניקיון.md:L7,11,15]]", "[[הסכם שירותי ניקיון.md:L20,24,28,32]]"],
  // A whole mark, alone in an inline code span: code is left as written.
  "gemini-3.5-flash-lite/chat-log-orders#1": ["[[payments-service.log:L17280]]", "[[payments-service.log:L25680]]"],
  // The same.
  "gemini-3.5-flash-lite/chat-log-orders#2": ["[[orders.csv:L8]]", "[[orders.csv:L14]]", "[[orders.csv:L20]]"],
  // Line numbers with no "L": "7-158", "141".
  "gemini-3.5-flash-lite/cleaning-sanctions#1": ["[[cleaning-1:7-158]]", "[[cleaning-1:141]]"],
  // The same, with the file's name.
  "gemini-3.8-flash/budget-chat-rows#1": ["[[תקציב מחלקות 2026.xlsx:Sheet 1: תקציב:Row 32]]"],
  // The same.
  "gemini-3.8-flash/budget-chat-rows#2": ["[[תקציב מחלקות 2026.xlsx:Sheet 1: תקציב:Row 7]]"],
};

type Question = { turn?: number; modelText?: string; answer?: string };

/** The pieces of `text` pushed `size` characters at a time, the text between two marks as one piece. */
function cut(text: string, reader: MarkReader, size: number): MarkPiece[] {
  const scanner = new MarkScanner(reader);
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
    const found = { threw: [] as string[], cut: [] as string[], notMarks: {} as Record<string, string[]> };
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
          } catch (error) {
            found.threw.push(`${id}: ${String(error)}`);
          }
        }
      }
    }
    expect(answers).toBeGreaterThanOrEqual(158);
    expect(marks).toBeGreaterThan(0);
    expect(found).toEqual({ threw: [], cut: [], notMarks: NOT_MARKS });
  });
});
