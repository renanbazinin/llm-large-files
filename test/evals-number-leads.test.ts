// The number fact since 0.99.17: the gate is "the number is in the answer", and whether the answer
// leads with it (its first 3 non-empty lines) is reported apart, as `leads` on the fact's result
// and as one line of the report's gates. Until then the first 3 lines were the gate, and an answer
// that listed its rows before the right total failed about half the time, on both arms of an A/B.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evalCases, type EvalCase } from "../evals/cases.js";
import { buildFixtures, type EvalFacts } from "../evals/fixtures.js";
import { checkFact, type FactContext, type FactResult } from "../evals/lib/facts.js";
import { gatesOf, markdown } from "../evals/lib/report.js";
import type { CaseRun, QuestionRun } from "../evals/lib/runner.js";

const question = (facts: FactResult[], turn = 1): QuestionRun => ({
  turn, answered: true, facts, passed: facts.every((fact) => fact.status !== "fail"), requests: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, thoughtTokens: 0,
  ms: 1, ceilingReached: false, citations: null, tools: [], reads: 0, wholeReads: 0, log: [],
});
const run = (model: string, questions: QuestionRun[], n = 1): CaseRun => ({ case: "c", model, mode: "live", run: n, language: "en", kinds: ["lookup"], questions, passed: questions.every((one) => one.passed) });
const leadsLine = (runs: CaseRun[]) => gatesOf(runs).find((gate) => gate.name === "Answers that lead with their number")!;

describe("the report's line \"Answers that lead with their number\"", () => {
  const runs = [
    run("m", [question([{ fact: "number 5", status: "pass", leads: true }, { fact: "says x", status: "pass" }]), question([{ fact: "number 9", status: "pass", leads: false }], 2)]),
    run("m", [question([{ fact: "number 5", status: "fail", detail: "numbers in the answer: 4" }]), question([{ fact: "number 9", status: "pass", leads: true }, { fact: "number 2 next to Total", status: "pass" }], 2)], 2),
  ];

  it("counts, of the number facts that passed, those the answer leads with: a failed fact and a fact tied to a label are not counted", () => {
    expect(leadsLine(runs)).toEqual({ name: "Answers that lead with their number", figure: "2 of 3", bar: "reported", met: null });
    expect(leadsLine([run("m", [question([{ fact: "says x", status: "pass" }])])]).figure).toBe("none");
  });

  it("is a line of the gates table for each model, never marked as missed", () => {
    const other = run("n", [question([{ fact: "number 5", status: "pass", leads: false }])]);
    const report = markdown({ title: "T", notes: [], runs: [...runs, other] }, []);
    expect(report).toContain("| Answers that lead with their number | reported | 2 of 3 | 0 of 1 |");
  });
});

describe("the recordings, checked again with the rule of 0.99.17", () => {
  const cassettes = path.join(fileURLToPath(new URL("..", import.meta.url)), "evals", "cassettes");
  const context: FactContext = { evidence: [], names: {}, formats: {}, linesWith: () => [] };

  it("give every number fact that passed and has no label its leads, as the checker says it now, and no other fact one", async () => {
    const cases = evalCases((await buildFixtures()).facts as EvalFacts);
    const models = readdirSync(cassettes, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    let numbers = 0;
    for (const model of models) {
      for (const one of cases as EvalCase[]) {
        const recorded = JSON.parse(readFileSync(path.join(cassettes, model, one.id, "case.json"), "utf8")) as { questions: Array<{ answer?: string; facts: FactResult[] }> };
        recorded.questions.forEach((kept, at) => {
          one.turns[at]!.facts.forEach((fact, index) => {
            const result = kept.facts[index]!;
            const where = `${model}/${one.id}, question ${at + 1}: ${result.fact}`;
            if (!("number" in fact) || fact.near) {
              expect(result.leads, where).toBeUndefined();
              return;
            }
            // A number fact reads the answer's text alone, so it is checked here as the recheck did.
            const now = checkFact(fact, kept.answer ?? "", context);
            expect({ status: result.status, leads: result.leads }, where).toEqual({ status: now.status, leads: now.leads });
            expect(typeof result.leads, where).toBe(result.status === "pass" ? "boolean" : "undefined");
            numbers++;
          });
        });
      }
    }
    expect(numbers).toBeGreaterThan(100);
  });
});
