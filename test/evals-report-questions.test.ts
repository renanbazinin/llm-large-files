// The report per question (0.99.17). A chat of several questions passes only when every question
// passes, so one hard question hid the others: each case's row now gives the pass rate of each
// question after the case's own. And the answer printed for a failed fact is that of the failing
// question in the run the detail is from, with both its ends: a total given after its rows is at
// the end, which the first 200 characters did not reach.
import { describe, expect, it } from "vitest";
import type { EvalCase } from "../evals/cases.js";
import type { FactResult } from "../evals/lib/facts.js";
import { answerEnds, byQuestion, markdown, passesOf, summarize, turnRates } from "../evals/lib/report.js";
import type { CaseRun, QuestionRun } from "../evals/lib/runner.js";

const question = (turn: number, facts: FactResult[] = [{ fact: "says x", status: "pass" }], more: Partial<QuestionRun> = {}): QuestionRun => ({
  turn, answered: true, facts, passed: facts.every((fact) => fact.status !== "fail"), requests: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, thoughtTokens: 0,
  ms: 1, ceilingReached: false, citations: null, tools: [], reads: 0, wholeReads: 0, log: [], ...more,
});
const run = (id: string, n: number, questions: QuestionRun[]): CaseRun => ({ case: id, model: "m", mode: "live", run: n, language: "en", kinds: ["follow-up"], questions, passed: questions.every((one) => one.passed) });
const failedFact = (detail: string): FactResult[] => [{ fact: "number 500", status: "fail", detail }];
const rowOf = (report: string, id: string) => report.split("\n").find((line) => line.startsWith(`| ${id} |`))!;
const cases: EvalCase[] = [];

describe("the pass rate of each question of a chat", () => {
  // A chat of 5 questions, 3 runs: the third question fails in every run, the others pass in every run.
  const chat = [1, 2, 3].map((n) => run("chat", n, [1, 2, 3, 4, 5].map((turn) => (turn === 3 ? question(turn, failedFact(`numbers in the answer: ${n}`)) : question(turn)))));
  // A case of one question: 2 of 3.
  const single = [1, 2, 3].map((n) => run("single", n, [n === 2 ? question(1, failedFact("numbers in the answer: 7")) : question(1)]));

  it("is in the summary: the runs that hold each question, and those of them where it passed", () => {
    const [first, second] = summarize([...chat, ...single], ["chat", "single"]);
    expect(first).toMatchObject({ case: "chat", passes: 0, runs: 3, passAll: false });
    expect(first!.turns).toEqual([{ turn: 1, passes: 3, runs: 3 }, { turn: 2, passes: 3, runs: 3 }, { turn: 3, passes: 0, runs: 3 }, { turn: 4, passes: 3, runs: 3 }, { turn: 5, passes: 3, runs: 3 }]);
    expect(second).toMatchObject({ case: "single", passes: 2, runs: 3 });
    expect(second!.turns).toEqual([{ turn: 1, passes: 2, runs: 3 }]);
  });

  it("counts a question that was not asked, or that ended with an error, as not passed", () => {
    const stopped = run("chat", 4, [question(1), question(2, [], { answered: false, passed: false, error: "GeminiError: quota" }), question(3, [], { answered: false, passed: false, error: "not asked: question 2 ended with an error" })]);
    expect(turnRates([chat[0]!, stopped])).toEqual([{ turn: 1, passes: 2, runs: 2 }, { turn: 2, passes: 1, runs: 2 }, { turn: 3, passes: 0, runs: 2 }, { turn: 4, passes: 1, runs: 1 }, { turn: 5, passes: 1, runs: 1 }]);
  });

  it("is in the case's row after the case's own figure, and a one-question case is shown as before", () => {
    const report = markdown({ title: "T", notes: [], runs: [...chat, ...single] }, cases);
    expect(rowOf(report, "chat")).toMatch(/^\| chat \| en \| follow-up \| 0 of 3 ✗ \(by question: 3\/3, 3\/3, 0\/3, 3\/3, 3\/3\) \| /);
    expect(rowOf(report, "single")).toMatch(/^\| single \| en \| follow-up \| 2 of 3 ✗ \| /);
    const passing = markdown({ title: "T", notes: [], runs: [run("two", 1, [question(1), question(2)]), run("one", 1, [question(1)])] }, cases);
    expect(rowOf(passing, "two")).toMatch(/\| 1 of 1 \(by question: 1\/1, 1\/1\) \| /);
    expect(rowOf(passing, "one")).toMatch(/\| 1 of 1 \| /);
    expect(byQuestion([{ turn: 1, passes: 2, runs: 3 }, { turn: 2, passes: 0, runs: 3 }])).toBe("2/3, 0/3");
    expect(passesOf(0, 3, [{ turn: 1, passes: 3, runs: 3 }, { turn: 2, passes: 0, runs: 3 }])).toBe("0 of 3 (by question: 3/3, 0/3)");
    expect(passesOf(2, 3, [{ turn: 1, passes: 2, runs: 3 }])).toBe("2 of 3");
  });
});

describe("the answer printed for a failed fact", () => {
  const long = `${"The rows of the East region follow. ".repeat(20)}MIDDLE-OF-THE-ANSWER ${"More rows. ".repeat(30)}Total: 490.`;

  it("is the answer whole when it is short, and its first 200 and last 200 characters when it is longer", () => {
    expect(answerEnds({ answer: "  Total: 490.\n" })).toBe("was: “Total: 490.”");
    expect(answerEnds({ answer: "a".repeat(400) })).toBe(`was: “${"a".repeat(400)}”`);
    const ends = answerEnds({ answer: long })!;
    expect(ends).toBe(`began: “${long.slice(0, 200)}” and ended: “${long.slice(-200)}”`);
    expect(ends).toContain("Total: 490.");
    expect(ends).not.toContain("MIDDLE-OF-THE-ANSWER");
    // A run of an earlier version kept only the start of the answer.
    expect(answerEnds({ excerpt: "b".repeat(400) })).toBe(`began: “${"b".repeat(200)}”`);
    expect(answerEnds({})).toBeUndefined();
  });

  it("is that of the failing question, in the run its detail is from: the last run where the fact failed", () => {
    const runs = [
      run("chat", 1, [question(1, undefined, { answer: "The first answer of run 1." }), question(2, failedFact("numbers in the answer: 480"), { answer: "Run 1 says 480." })]),
      run("chat", 2, [question(1, undefined, { answer: "The first answer of run 2." }), question(2, failedFact("numbers in the answer: 100, 200, 190, 490"), { answer: long })]),
      run("chat", 3, [question(1, undefined, { answer: "The first answer of run 3." }), question(2, undefined, { answer: "Total: 500." })]),
    ];
    expect(summarize(runs)[0]!.failed).toEqual([{ question: 2, fact: "number 500", runs: 2, run: 2, detail: "numbers in the answer: 100, 200, 190, 490", excerpt: answerEnds({ answer: long }) }]);
    const report = markdown({ title: "T", notes: [], runs }, cases);
    const line = report.split("\n").find((one) => one.startsWith("- **chat**, question 2"))!;
    expect(line.startsWith("- **chat**, question 2: number 500, in 2 of 3 runs (run 2: numbers in the answer: 100, 200, 190, 490). The answer to question 2 in run 2 began: “The rows of the East region follow.")).toBe(true);
    expect(line.endsWith("More rows. Total: 490.”")).toBe(true);
    expect(report).not.toContain("The first answer of run");
    expect(report).not.toContain("Run 1 says 480.");
  });

  it("names no run in the detail of a case run once", () => {
    const report = markdown({ title: "T", notes: [], runs: [run("one", 1, [question(1, failedFact("numbers in the answer: 7"), { answer: "It is 7." })])] }, cases);
    expect(report).toContain("- **one**, question 1: number 500, in 1 of 1 runs (numbers in the answer: 7). The answer to question 1 in run 1 was: “It is 7.”");
  });
});
