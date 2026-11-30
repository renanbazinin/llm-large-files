// The two citation readers on every recorded answer. The corpus is the answer of every question of
// every cassette (evals/cassettes/<model>/<case>/case.json: its `modelText`, else its `answer`), so
// it grows when the cassettes are recorded again. On each answer nothing may throw, the streaming
// hider must give the same text and entries however the answer is cut, and the answers on which the
// hider and `attributedCitations` differ must be the ones listed here, each with its differences. A
// new difference on real text fails this test, and so does one that went away while the list still
// names it. A new parser rule needs a shape in this corpus first: a rule for a way of writing a
// citation that no recorded answer uses is not added.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { attributedCitations, CitationHider, type HiderEntry } from "llm-large-files";
import { evalCases } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { sheetNamesOf } from "../src/locators.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));

// The answers on which the readers differ, and how many times in each way. "hider-only": the hider
// reads a number that `attributedCitations` does not. "file: hider only": both read it, and only the
// hider gives it a file. "checker-only in brackets": `attributedCitations` reads a number inside
// brackets that the hider leaves (one it reads in bare prose is no difference: the hider leaves prose
// alone). The list is that of the recordings of 0.99.17: 17 answers (those of 0.99.15 gave 6). Each
// was read beside the text the hider shows for it, and is of one of three classes:
// - "As written": the hider leaves the model's text as it is, and the checker reads a number in it.
//   Harmless.
// - "Readers disagree": both read the citation, and only the hider gives it a file.
// - "BROKEN TEXT": the hider took part of a parenthesis or of a list out and left the rest. A bug
//   in what the user sees, to fix: it is listed so that this test passes, and its fix will show
//   here. An earlier list named one "by design": the list "(שורות 2 עד 4, 6 עד 8, ו-10 בגיליון)"
//   of expenses-total-row, shown as "(6 עד 8, ו-10 בגיליון)". Both readers now read its three ranges.
const DIFFER: Record<string, Record<string, number>> = {
  // Readers disagree: a document ID written where a file name goes, in doubled parentheses,
  // "18 ימים ((policy-1 L28))". It is taken out whole (it was shown as "18 ימים ()" until the hider
  // read a doubled pair as one group).
  "gemini-3.5-flash-lite/chat-dropped-file#1": { "file: hider only": 6 },
  // The same: "אינם נפדים ((policy-1 L23))." is shown as "אינם נפדים.".
  "gemini-3.5-flash-lite/chat-dropped-file#2": { "file: hider only": 1 },
  // Readers disagree: a document ID where a file name goes, "(contract-1 L4)", 22 times. Each is taken out whole.
  "gemini-3.5-flash-lite/chat-five-questions#2": { "file: hider only": 22 },
  // Readers disagree: the same, "(diary-1 L1307-1348)", taken out whole.
  "gemini-3.5-flash-lite/chat-five-questions#5": { "file: hider only": 1 },
  // As written: the log's profile quoted in code, "(`[ERROR ×37, L17280] ERROR [worker-<n>] …`)".
  "gemini-3.5-flash-lite/chat-log-orders#1": { "checker-only in brackets": 1 },
  // As written: a line after the file's name in code, "(`payments-service.log` L17280 ואילך)".
  "gemini-3.5-flash-lite/chat-uploads#3": { "checker-only in brackets": 1 },
  // As written: a row in words beside its sheet, "(שורה 32 בגיליון "תקציב")".
  "gemini-3.8-flash/budget-chat-rows#1": { "checker-only in brackets": 1 },
  // As written: the same, "(שורה 7 בגיליון "תקציב")".
  "gemini-3.8-flash/budget-chat-rows#2": { "checker-only in brackets": 1 },
  // As written: a row named inside a remark, "*(הערה: במחלקת "שיווק - צפון" ב-Row 10 התקציב והביצוע היו זהים …)*".
  "gemini-3.8-flash/budget-count#1": { "checker-only in brackets": 1 },
  // As written: the same remark, "(… 372 מול 372, שורה 10 – ולכן אינה נכללת ברשימה זו)".
  "gemini-3.8-flash/budget-count-searched#1": { "checker-only in brackets": 1 },
  // As written: lines after a word that is no file name, "(יומן L138, L140, L149)", "(יומן L462)" and
  // "(יומן L1202)". The first was shown as "(יומן L138)" until a list whose start stays was left whole.
  "gemini-3.8-flash/chat-five-questions-history#1": { "checker-only in brackets": 5 },
  // As written: a line before other words, "(סעיף 137, L141: בגין החלפת עובד ניקיון ללא הודעה)", and
  // two lines in prose inside a parenthesis, "(בטווח שבין שורה 109 לשורה 136)".
  "gemini-3.8-flash/chat-five-questions-history#3": { "checker-only in brackets": 3 },
  // As written: lines in a word form, "(occurring between lines 17280 and 25680)".
  "gemini-3.8-flash/chat-log-orders#1": { "checker-only in brackets": 2 },
  // As written: "*(Reference: `payments-service.log`, line 30000: `…`)*".
  "gemini-3.8-flash/log-deploy#1": { "checker-only in brackets": 1 },
  // As written: a range in a word form, "(spanning lines 17280 to 25680, between 09:12:00 and 09:47:00 UTC)".
  "gemini-3.8-flash/log-pay5031#1": { "checker-only in brackets": 1 },
  // As written: "*(The deployment finished at `2026-11-12T10:07:30.000Z` per line 30600)*".
  "gemini-3.8-flash/log-tight-window#2": { "checker-only in brackets": 1 },
  // As written: rows after words, "*(e.g., see rows such as Row 53, Row 106, and Row 159)*". It was
  // shown as "*(e.g., see rows such as Row 53)*" until a list whose start stays was left whole.
  "gemini-3.8-flash/sales-east-searched#1": { "checker-only in brackets": 3 },
};

type Question = { turn?: number; modelText?: string; answer?: string; sources?: Array<{ documentId?: string }>; citations?: { cited?: Array<{ documentId?: string; document?: string }> } };

/** What the hider shows and records of `text`, fed `size` characters at a time, as `askWithFiles` feeds it. */
function streamed(text: string, names: Record<string, string>, sheets: Record<string, readonly string[]>, size: number): { shown: string; entries: HiderEntry[] } {
  const hider = new CitationHider(names, [], { wholeAnswer: false, sheets });
  const entries: HiderEntry[] = [];
  let shown = "";
  for (let at = 0; at < text.length; at += size) {
    shown += hider.push(text.slice(at, at + size));
    entries.push(...hider.drainEntries());
  }
  shown += hider.flush();
  entries.push(...hider.drainEntries());
  return { shown, entries };
}

/** Whether `at` is inside brackets: after an opening bracket of its line that is not closed yet. */
function inBrackets(text: string, at: number): boolean {
  let depth = 0;
  for (const unit of text.slice(text.lastIndexOf("\n", at - 1) + 1, at)) depth = "([【（［".includes(unit) ? depth + 1 : ")]】）］".includes(unit) ? Math.max(0, depth - 1) : depth;
  return depth > 0;
}

/** The differences between the hider's entries and `attributedCitations`, counted by kind. A number of an entry is the citation with its lines inside the entry's place. */
function differences(text: string, names: Record<string, string>, entries: HiderEntry[]): Record<string, number> {
  const read = attributedCitations(text, names);
  const used = new Set<number>();
  const counts: Record<string, number> = {};
  const count = (kind: string) => (counts[kind] = (counts[kind] ?? 0) + 1);
  for (const entry of entries) {
    const ids = [...new Set(entry.ids ?? (entry.documentId !== undefined ? [entry.documentId] : []))].sort();
    for (const number of entry.numbers) {
      const at = read.findIndex((cited, index) => !used.has(index) && cited.start >= entry.span[0] && cited.end <= entry.span[1] && cited.from === number.from && cited.to === number.to);
      if (at < 0) {
        count("hider-only");
        continue;
      }
      used.add(at);
      const theirs = [...new Set(read[at]!.ids ?? [])].sort();
      if (read[at]!.form !== number.form) count("form");
      if (theirs.join("|") !== ids.join("|")) count(ids.length === 0 ? "file: checker only" : theirs.length === 0 ? "file: hider only" : "file: different");
    }
  }
  for (const [index, cited] of read.entries()) if (!used.has(index) && inBrackets(text, cited.start)) count("checker-only in brackets");
  return counts;
}

describe("the citation readers on the recorded answers", { timeout: 120_000 }, () => {
  it("do not throw, read the same however the answer is cut, and differ only on the answers listed", async () => {
    const library = await evalLibrary();
    const cases = new Map(evalCases(library.facts).map((one) => [one.id, one]));
    const sheetsById: Record<string, readonly string[]> = {};
    for (const id of Object.keys(library.names)) {
      const meta = await library.files.getMeta(id);
      if (meta && sheetNamesOf(meta)) sheetsById[id] = sheetNamesOf(meta)!;
    }
    const found = { threw: [] as string[], cut: [] as string[], differ: {} as Record<string, Record<string, number>> };
    let answers = 0;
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
          // The files of the question, and those its recorded citations and sources name.
          const cited = question.citations?.cited ?? [];
          const ids = new Set([...(cases.get(caseId)?.turns[turn - 1]?.documentIds ?? []), ...[...cited, ...(question.sources ?? [])].flatMap((one) => (typeof one.documentId === "string" ? [one.documentId] : []))]);
          const names: Record<string, string> = {};
          for (const one of ids) if (library.names[one]) names[one] = library.names[one]!;
          for (const one of cited) if (one.documentId && one.document && !names[one.documentId]) names[one.documentId] = one.document;
          const sheets = Object.fromEntries(Object.keys(names).flatMap((one) => (sheetsById[one] ? [[one, sheetsById[one]!]] : [])));
          try {
            const whole = streamed(text, names, sheets, text.length);
            for (const size of [7, 1]) if (JSON.stringify(streamed(text, names, sheets, size)) !== JSON.stringify(whole)) found.cut.push(`${id}, ${size} at a time`);
            const counts = differences(text, names, whole.entries);
            if (Object.keys(counts).length > 0) found.differ[id] = counts;
          } catch (error) {
            found.threw.push(`${id}: ${String(error)}`);
          }
        }
      }
    }
    expect(answers).toBeGreaterThanOrEqual(158); // 158 answers in the recordings of 0.99.17 (124 in those of 0.99.15).
    expect(found).toEqual({ threw: [], cut: [], differ: DIFFER });
  });
});
