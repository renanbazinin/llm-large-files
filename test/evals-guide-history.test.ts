// The eval runner builds the history the chatbot guide's way (0.99.17, E30): remove mode,
// pruneToolTurns, assistantTurnOf ("forget"), history { 2, 2 }, and the files new with a question
// marked as its attachments, never on the first question. Only for cases that ask for it
// (`guideHistory`) or with `--guide-history on`.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AskResult } from "llm-large-files";
import { evalCases } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { GUIDE_HISTORY, guideMessages, newUploads } from "../evals/lib/runner.js";
import { REMOVED_NOTE } from "../src/history.js";

describe("the guide's history in the runner", () => {
  it("marks the files new with a question, never the first", () => {
    const turns = [{ documentIds: ["policy-1"] }, { documentIds: ["policy-1", "deck-1"] }, { documentIds: ["policy-1", "deck-1", "log-1"] }, { documentIds: ["policy-1"] }];
    expect([0, 1, 2, 3].map((index) => newUploads(turns, index))).toEqual([[], ["deck-1"], ["log-1"], []]);
    expect(GUIDE_HISTORY).toEqual({ fullQuestions: 2, wholeReads: 2 });
  });

  it("sends each earlier question with its attachments, its rounds pruned, and its answer by assistantTurnOf", () => {
    const result = {
      answered: true,
      modelText: "Dana earns 31,000 (salary.txt L1).",
      text: "Dana earns 31,000.",
      usedDocumentIds: ["salary-1"],
      toolTurns: [{ role: "tools", version: 1, calls: [{ id: "c1", name: "read_document", args: { document_id: "salary-1", start_line: 1 }, result: { document: "salary.txt", lines: "1-1", total_lines: 1, text: "1| Dana: 31,000" } }] }],
    } as unknown as AskResult;
    const unanswered = { ...result, answered: false } as AskResult;
    const live = new Set(["memo-1"]);
    const messages = guideMessages([{ question: "Salary?", attachments: ["salary-1"], result }, { question: "Again?", result: unanswered }], { text: "Hours?", attachments: ["memo-1"] }, live);
    expect(messages).toEqual([
      { role: "user", text: "Salary?", attachments: ["salary-1"] },
      { role: "tools", version: 1, calls: [{ id: "c1", name: "read_document", args: { document_id: "salary-1", start_line: 1 }, result: { document: "salary.txt", removed: true, note: REMOVED_NOTE } }] },
      { role: "assistant", text: '[This answer is not shown: it used a file that was removed ("salary.txt").]' },
      { role: "user", text: "Again?" },
      { role: "tools", version: 1, calls: [{ id: "c1", name: "read_document", args: { document_id: "salary-1", start_line: 1 }, result: { document: "salary.txt", removed: true, note: REMOVED_NOTE } }] },
      { role: "user", text: "Hours?", attachments: ["memo-1"] },
    ]);
  });

  it("has the 2-question workbook chat, recorded on both models with the guide's history", { timeout: 60_000 }, async () => {
    const library = await evalLibrary();
    const evalCase = evalCases(library.facts).find((one) => one.id === "budget-chat-rows")!;
    expect(evalCase.turns).toHaveLength(2);
    expect(evalCase.guideHistory).toBe(true);
    // First recorded with the cassettes of 0.99.17: each case.json says the history was the guide's.
    expect(evalCase.awaitsRecording).toBeUndefined();
    for (const model of ["gemini-3.5-flash-lite", "gemini-3.8-flash"]) {
      const file = new URL(`../evals/cassettes/${model}/budget-chat-rows/case.json`, import.meta.url);
      expect(existsSync(file), model).toBe(true);
      expect((JSON.parse(readFileSync(file, "utf8")) as { guideHistory?: boolean }).guideHistory, model).toBe(true);
    }
  });
});
