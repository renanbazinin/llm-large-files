// The eval cases of 0.99.17's history cost (E30): a tight-window chat that passes half of the token
// limit, and a five-question chat in two arms, every round full and history
// { fullQuestions: 2, wholeReads: 2 } (decision 2's A/B). They were first recorded with the
// cassettes of 0.99.17.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evalCases } from "../evals/cases.js";
import { buildFixtures, type EvalFacts } from "../evals/fixtures.js";

describe("the history cost cases (E30)", () => {
  it("are shaped for what they measure, and are recorded on both models", async () => {
    const { facts } = await buildFixtures();
    const byId = new Map(evalCases(facts as EvalFacts).map((evalCase) => [evalCase.id, evalCase]));
    const tight = byId.get("log-tight-window")!;
    // G58: a window its requests pass half of (test/evals-tight-window.test.ts).
    expect(tight.budget).toEqual({ inlineTokens: 2_000, contextTokens: 14_000 });
    expect(tight.turns).toHaveLength(4);
    expect(tight.history).toBeUndefined();
    const control = byId.get("chat-five-questions")!;
    const treated = byId.get("chat-five-questions-history")!;
    expect(control.history).toBeUndefined();
    expect(treated.history).toEqual({ fullQuestions: 2, wholeReads: 2 });
    // The same questions in both arms, every file listed in every question (G56: the second and
    // third read the contract and the cleaning agreement whole; test/evals-five-questions.test.ts).
    expect(treated.turns).toEqual(control.turns);
    expect(control.turns).toHaveLength(5);
    for (const turn of control.turns) expect(turn.documentIds).toEqual(["diary-1", "contract-1", "cleaning-1", "log-1"]);
    for (const evalCase of [tight, control, treated]) {
      expect(evalCase.awaitsRecording).toBeUndefined();
      for (const model of ["gemini-3.5-flash-lite", "gemini-3.8-flash"]) expect(existsSync(new URL(`../evals/cassettes/${model}/${evalCase.id}/case.json`, import.meta.url)), `${model}/${evalCase.id}`).toBe(true);
    }
  });
});
