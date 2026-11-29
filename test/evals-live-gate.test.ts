// The gate of a live run since 0.99.17 (`judgeLive`, evals/lib/gate.ts). Until then a live case
// failed when any of its runs failed (pass^k), or when a fact of the baseline failed in any run:
// one miss in three, which a case that had not changed gives about as often as one that had. Now
// the gate fails what a few runs can show, and lists the rest to rerun before judging. The gate of
// a recording (`gateProblems`) is as it was: a recording is one run.
import { describe, expect, it } from "vitest";
import type { EvalCase } from "../evals/cases.js";
import type { FactResult } from "../evals/lib/facts.js";
import { gateProblems, judgeLive, lostFacts } from "../evals/lib/gate.js";
import { gatesOf, liveCommand, markdown } from "../evals/lib/report.js";
import type { CaseRun, QuestionRun } from "../evals/lib/runner.js";

const question = (facts: FactResult[], more: Partial<QuestionRun> = {}): QuestionRun => ({
  turn: 1, answered: true, facts, passed: facts.every((fact) => fact.status !== "fail"), requests: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, thoughtTokens: 0,
  ms: 1, ceilingReached: false, citations: null, tools: [], reads: 0, wholeReads: 0, log: [], ...more,
});
const held: FactResult[] = [{ fact: "number 18", status: "pass", leads: true }, { fact: "says x", status: "pass" }];
const missed = (fact = "number 18"): FactResult[] => held.map((one) => (one.fact === fact ? { fact, status: "fail", detail: "not in the answer" } : one));
const run = (n: number, facts: FactResult[] = held, more: Partial<CaseRun> = {}): CaseRun => {
  const questions = [question(facts)];
  return { case: "c", model: "m", mode: "live", run: n, language: "en", kinds: ["lookup"], questions, passed: questions.every((one) => one.passed), ...more };
};
/** `passes` of `runs` runs: the first ones pass, the others miss `fact`. */
const runs = (passes: number, of: number, fact = "number 18") => Array.from({ length: of }, (_, index) => run(index + 1, index < passes ? held : missed(fact)));
const evalCase: EvalCase = { id: "c", language: "en", kinds: ["lookup"], turns: [{ question: "?", documentIds: [], facts: [{ number: 18 }, { says: "x" }] }] };
const knownOn = (model: string): EvalCase => ({ ...evalCase, failsOn: { [model]: "It gives 12." } });

describe("the live gate: what is still a failure", () => {
  it("fails a question that ended with an error, and the questions not asked after it", () => {
    const stopped = run(2, [], { questions: [question([], { answered: false, passed: false, error: "GeminiError: quota" }), question([], { turn: 2, answered: false, passed: false, error: "not asked: question 1 ended with an error" })], passed: false });
    expect(judgeLive(evalCase, [run(1), stopped, run(3)], runs(3, 3)).failures).toEqual(["run 2, question 1: GeminiError: quota", "run 2, question 2: not asked: question 1 ended with an error"]);
  });

  it("fails a case that passes none of its runs, unless it is known to fail on that model", () => {
    expect(judgeLive(evalCase, runs(0, 3))).toMatchObject({ now: { passes: 0, runs: 3 }, known: false, failures: ["no run passed: 0 of 3 (failed: question 1: number 18)."], rerun: [] });
    expect(judgeLive(knownOn("m"), runs(0, 3))).toMatchObject({ known: true, failures: [], rerun: [] });
    expect(judgeLive(knownOn("another"), runs(0, 3)).failures).toHaveLength(1);
    expect(judgeLive({ ...evalCase, failsOn090: "known on 0.9.0" }, runs(0, 3)).failures).toEqual([]);
    // The baseline passed none either: the case is the same, and still has no entry that says so.
    expect(judgeLive(evalCase, runs(0, 3), runs(0, 3))).toMatchObject({ verdict: "same", failures: ["no run passed: 0 of 3 (failed: question 1: number 18)."] });
  });

  it("fails a case whose passes are worse than the baseline's by the rule of the compare mode", () => {
    // No run of 3 passes, where the baseline passes 3 of 3: p is 0.1, and the second rule holds.
    const none = judgeLive(evalCase, runs(0, 3), runs(3, 3));
    expect(none).toMatchObject({ baseline: { passes: 3, runs: 3 }, verdict: "worse", p: expect.closeTo(0.1, 12) });
    expect(none.failures).toEqual([
      "no run passed: 0 of 3 (failed: question 1: number 18).",
      "worse than the baseline: 0 of 3 runs passed, against 3 of 3 in the baseline (p 0.100).",
      "lost against the baseline: question 1, \"number 18\" held in every baseline run and failed in 3 of 3 (not in the answer).",
    ]);
    // A lower rate with p under 0.05: 6 of 12 against 12 of 12. The fact is lost in 6 of 12 runs, and confirmed by the case.
    const half = judgeLive(evalCase, runs(6, 12), runs(12, 12));
    expect(half.verdict).toBe("worse");
    expect(half.failures).toEqual([
      "worse than the baseline: 6 of 12 runs passed, against 12 of 12 in the baseline (p 0.014).",
      "lost against the baseline: question 1, \"number 18\" held in every baseline run and failed in 6 of 12 (not in the answer).",
    ]);
    expect(half.rerun).toEqual([]);
    // A case known to fail is worse all the same when it passed in the baseline.
    expect(judgeLive(knownOn("m"), runs(0, 3), runs(3, 3)).failures).toHaveLength(2);
  });

  it("fails a baseline fact lost in every run, even in a case known to fail", () => {
    // The baseline failed "says x" in every run and held "number 18": 0 of 3 against 0 of 3 is the same case, with a fact lost.
    const judged = judgeLive(knownOn("m"), runs(0, 3, "number 18"), runs(0, 3, "says x"));
    expect(judged).toMatchObject({ verdict: "same", known: true, lost: [{ fact: "number 18", runs: 3, of: 3, confirmed: true }] });
    expect(judged.failures).toEqual(["lost against the baseline: question 1, \"number 18\" held in every baseline run and failed in 3 of 3 (not in the answer)."]);
  });
});

describe("the live gate: what is no longer a failure, and is to rerun before judging", () => {
  it("does not fail a case with some failed runs that is not worse", () => {
    const judged = judgeLive(evalCase, runs(2, 3), runs(3, 3));
    expect(judged).toMatchObject({ now: { passes: 2, runs: 3 }, baseline: { passes: 3, runs: 3 }, verdict: "rerun", failures: [] });
    expect(judged.rerun).toEqual([
      "2 of 3 runs passed (failed: question 1: number 18), against 3 of 3 in the baseline (p 1.000).",
      "lost in some runs: question 1, \"number 18\" held in every baseline run and failed in 1 of 3 (not in the answer).",
    ]);
    // Until 0.99.17 the same runs failed twice: pass^3 missed, and a fact lost against the baseline.
    expect(gateProblems(evalCase, runs(2, 3), runs(3, 3))).toEqual([expect.stringMatching(/^pass\^3 missed: 2 of 3/), expect.stringMatching(/^lost against the baseline: question 1, "number 18"/)]);
    // 1 of 3 against 3 of 3 is p 0.4, and one run passed: a question still.
    expect(judgeLive(evalCase, runs(1, 3), runs(3, 3))).toMatchObject({ verdict: "rerun", failures: [] });
  });

  it("does not fail a case with no baseline run: nothing says whether it changed", () => {
    const judged = judgeLive(evalCase, runs(1, 3));
    expect(judged.baseline).toBeUndefined();
    expect(judged.verdict).toBeUndefined();
    expect(judged).toMatchObject({ failures: [], rerun: ["1 of 3 runs passed (failed: question 1: number 18), and the baseline has no run of the case."] });
  });

  it("does not fail a baseline fact lost in some runs but not all, and lists it", () => {
    // The baseline failed "says x" and held "number 18": the case passes no run in either, and is known to fail.
    const mixed = [run(1, missed("says x")), run(2, missed("number 18")), run(3, missed("says x"))];
    const judged = judgeLive(knownOn("m"), mixed, runs(0, 3, "says x"));
    expect(judged.lost).toEqual([{ model: "m", case: "c", question: 1, fact: "number 18", runs: 1, of: 3, detail: "not in the answer", confirmed: false }]);
    expect(judged).toMatchObject({ failures: [], rerun: ["lost in some runs: question 1, \"number 18\" held in every baseline run and failed in 1 of 3 (not in the answer)."] });
  });

  it("lists nothing for a case that passes every run, nor for a case known to fail that fails some", () => {
    expect(judgeLive(evalCase, runs(3, 3), runs(3, 3))).toMatchObject({ verdict: "same", doubt: false, failures: [], rerun: [] });
    expect(judgeLive(evalCase, runs(2, 3), runs(3, 3)).doubt).toBe(true);
    expect(judgeLive(evalCase, runs(3, 3), runs(1, 3))).toMatchObject({ verdict: "rerun", failures: [], rerun: [] });
    expect(judgeLive(knownOn("m"), runs(1, 3))).toMatchObject({ failures: [], rerun: [] });
  });
});

describe("the gate of a recording is as it was", () => {
  it("fails one failed run, and a fact lost against the baseline in it", () => {
    expect(gateProblems(evalCase, runs(0, 1), runs(3, 3))).toEqual([
      "pass^1 missed: 0 of 1 runs passed (failed: question 1: number 18).",
      "lost against the baseline: question 1, \"number 18\" held in every baseline run and failed in 1 of 1 (not in the answer).",
    ]);
    expect(gateProblems(knownOn("m"), runs(0, 1))).toEqual([]);
    expect(gateProblems(evalCase, runs(1, 1), runs(3, 3))).toEqual([]);
  });
});

describe("the report of a live run against the baseline", () => {
  const other: EvalCase = { ...evalCase, id: "d" };
  const third: EvalCase = { ...evalCase, id: "e" };
  const fourth: EvalCase = { ...evalCase, id: "f" };
  const as = (id: string, list: CaseRun[]) => list.map((one) => ({ ...one, case: id }));
  // c: 2 of 3 against 3 of 3 (to rerun). d: 0 of 3 against 3 of 3 (worse). e: 1 of 3, no baseline (to rerun). f: 3 of 3.
  const now = [...runs(2, 3), ...as("d", runs(0, 3)), ...as("e", runs(1, 3)), ...as("f", runs(3, 3))];
  const baseline = [...runs(3, 3), ...as("d", runs(3, 3)), ...as("f", runs(3, 3))];
  const lost = lostFacts(baseline, now);
  const report = markdown({ title: "T", notes: [], runs: now }, [evalCase, other, third, fourth], lost, { baseline, resultsFile: "evals/results/live.json" });

  it("keeps listing every lost fact with its runs, and says which is confirmed and which is to rerun", () => {
    expect(report).toContain("- **m/c**, question 1: number 18, in 1 of 3 runs (not in the answer). To rerun: lost in some runs, not all.");
    expect(report).toContain("- **m/d**, question 1: number 18, in 3 of 3 runs (not in the answer). Confirmed: lost in every run.");
    expect(report).toContain("| Facts lost against the baseline | none confirmed | 2 (1 confirmed) ✗ |");
    // A fact lost in some runs of a case that is worse is confirmed by the case.
    const half = [...runs(6, 12)];
    const wide = markdown({ title: "T", notes: [], runs: half }, [evalCase], lostFacts(runs(12, 12), half), { baseline: runs(12, 12) });
    expect(wide).toContain("- **m/c**, question 1: number 18, in 6 of 12 runs (not in the answer). Confirmed: the case is worse than the baseline.");
    expect(wide).not.toContain("### To rerun before judging");
  });

  it("counts a lost fact as confirmed for the gate only when it is, and none lost in some runs alone", () => {
    const row = (list: CaseRun[]) => gatesOf(list, lostFacts(baseline, list)).find((gate) => gate.name === "Facts lost against the baseline")!;
    expect(row(runs(2, 3))).toEqual({ name: "Facts lost against the baseline", figure: "1 (0 confirmed)", bar: "none confirmed", met: true });
    expect(row(as("d", runs(0, 3)))).toMatchObject({ figure: "1 (1 confirmed)", met: false });
    expect(row(runs(3, 3))).toMatchObject({ figure: "0", met: true });
  });

  it("lists under \"To rerun before judging\" the cases that are a question, with the command that runs them to 12", () => {
    const section = report.slice(report.indexOf("### To rerun before judging"), report.indexOf("\n## m"));
    expect(section).toContain("- **m/c**: 2 of 3 runs passed, against 3 of 3 in the baseline (p 1.000). Baseline facts lost in some runs: question 1, number 18 (1 of 3).\n");
    expect(section).toContain("- **m/e**: 1 of 3 runs passed, and the baseline has no run of the case.\n");
    // The worse case is a failure, and the case that passed every run is no question.
    expect(section).not.toContain("**m/d**");
    expect(section).not.toContain("**m/f**");
    expect(section).toContain("```bash\nnpm run eval:live -- --cases c,e --models m --k 9 --results evals/results/live.json\n```");
    expect(section).toContain("npm run eval:compare -- --control <the baseline's runs> --treatment <these runs>");
  });

  it("lists a case known to fail for a baseline fact it lost in some runs, and says that it is known", () => {
    const known: EvalCase = { ...evalCase, failsOn: { m: "It gives 12." } };
    const mixed = [run(1, missed("says x")), run(2, missed("number 18")), run(3, missed("says x"))];
    const before = runs(0, 3, "says x");
    const text = markdown({ title: "T", notes: [], runs: mixed }, [known], lostFacts(before, mixed), { baseline: before, resultsFile: "live.json" });
    expect(text).toContain("- **m/c**: 0 of 3 runs passed, as a case known to fail on the model. Baseline facts lost in some runs: question 1, number 18 (1 of 3).");
    expect(text).toContain("npm run eval:live -- --cases c --models m --k 9 --results live.json");
  });

  it("gives a chat its per-question figures there too", () => {
    const chat = [1, 2, 3].map((n) => run(n, held, { questions: [question(held), question(n === 1 ? missed() : held, { turn: 2 })], passed: n !== 1 }));
    const text = markdown({ title: "T", notes: [], runs: chat }, [evalCase], [], { baseline: [] });
    expect(text).toContain("- **m/c**: 2 of 3 (by question: 3/3, 2/3) runs passed, and the baseline has no run of the case.");
  });

  it("has no such heading when no case is a question, or when the runs were compared with no baseline", () => {
    const clean = [...runs(3, 3), ...as("d", runs(0, 3))];
    expect(markdown({ title: "T", notes: [], runs: clean }, [evalCase, other], lostFacts(baseline, clean), { baseline })).not.toContain("### To rerun before judging");
    expect(markdown({ title: "T", notes: [], runs: now }, [evalCase, other, third, fourth])).not.toContain("### To rerun before judging");
  });

  it("writes the command of each arm and of each number of runs lacking", () => {
    expect(liveCommand({ cases: ["a", "b"], model: "m", k: 9, results: "evals/results/live.json" })).toBe("npm run eval:live -- --cases a,b --models m --k 9 --results evals/results/live.json");
    expect(liveCommand({ cases: ["a"], model: "m", k: 6, results: "/tmp/my runs/live.json", closeAfter: 1 })).toBe("npm run eval:live -- --cases a --models m --k 6 --close-after 1 --results \"/tmp/my runs/live.json\"");
    expect(liveCommand({ cases: ["a"], model: "m", k: 6 })).toBe("npm run eval:live -- --cases a --models m --k 6 --results <its results file>");
    // 6 runs of one case and 3 of another: 6 more and 9 more, each with its own command.
    const uneven = [...runs(5, 6), ...as("e", runs(1, 3))];
    const text = markdown({ title: "T", notes: [], runs: uneven }, [evalCase, third], [], { baseline: runs(3, 3), resultsFile: "live.json" });
    expect(text).toContain("```bash\nnpm run eval:live -- --cases c --models m --k 6 --results live.json\nnpm run eval:live -- --cases e --models m --k 9 --results live.json\n```");
  });
});
