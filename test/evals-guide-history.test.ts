// The eval runner builds the history the chatbot guide's way (0.99.17, E30): remove mode,
// pruneToolTurns, assistantTurnOf ("forget"), history { 2, 2 }, and the files new with a question
// marked as its attachments, never on the first question. Only for cases that ask for it
// (`guideHistory`) or with `--guide-history on`: the recorded cassettes' strict replay is unchanged
// either way while their recorded units (every one off) are used.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AskResult } from "llm-large-files";
import { evalCases } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { GUIDE_HISTORY, guideMessages, newUploads, runCase } from "../evals/lib/runner.js";
import { REMOVED_NOTE } from "../src/history.js";
import { ALL_UNITS_OFF } from "../src/units.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));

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

  it("replays the recorded multi-turn cassettes as recorded, with the guide's history and their recorded units", { timeout: 120_000 }, async () => {
    const library = await evalLibrary();
    const cases = evalCases(library.facts).filter((one) => ["chat-uploads", "chat-dropped-file", "chat-log-orders"].includes(one.id));
    for (const evalCase of cases) {
      for (const model of ["gemini-3.5-flash-lite", "gemini-3.8-flash"]) {
        const run = await runCase({ mode: "replay", evalCase, model, library, cassettes: CASSETTES, guideHistory: true });
        expect(run.replayProblems, `${model}/${evalCase.id}`).toEqual([]);
        expect(run.guideHistory).toBe(true);
      }
    }
  });

  it("names chat-uploads as u13's scope: with u13 on, its requests change", { timeout: 60_000 }, async () => {
    const library = await evalLibrary();
    const evalCase = evalCases(library.facts).find((one) => one.id === "chat-uploads")!;
    const run = await runCase({ mode: "replay", evalCase, model: "gemini-3.8-flash", library, cassettes: CASSETTES, guideHistory: true, units: { ...ALL_UNITS_OFF, u13: true } });
    expect(run.replayProblems?.join("\n")).toMatch(/request/i);
  });

  it("has the 2-question workbook chat, waiting for its first recording", { timeout: 60_000 }, async () => {
    const library = await evalLibrary();
    const evalCase = evalCases(library.facts).find((one) => one.id === "budget-chat-rows")!;
    expect(evalCase.turns).toHaveLength(2);
    expect(evalCase.guideHistory).toBe(true);
    expect(evalCase.awaitsRecording).toMatch(/0\.99\.17/);
  });
});
