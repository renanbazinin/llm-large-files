// The gate of a live run since 0.99.17 (`judgeLive`, evals/lib/gate.ts). Until then a live case
// failed when any of its runs failed (pass^k), or when a fact of the baseline failed in any run:
// one miss in three, which a case that had not changed gives about as often as one that had. Now
// the gate fails what a few runs can show, and asks for a rerun only where more runs can help. The
// gate of a recording (`gateProblems`) is as it was: a recording is one run.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { EvalCase } from "../evals/cases.js";
import type { FactResult } from "../evals/lib/facts.js";
import { gateProblems, judgeLive, lostFacts, withEarlier } from "../evals/lib/gate.js";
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
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

describe("the live gate: what is still a failure", () => {
  it("fails a question that ended with an error, and the questions not asked after it", () => {
    const stopped = run(2, [], { questions: [question([], { answered: false, passed: false, error: "GeminiError: quota" }), question([], { turn: 2, answered: false, passed: false, error: "not asked: question 1 ended with an error" })], passed: false });
    const judged = judgeLive(evalCase, [run(1), stopped, run(3)], runs(3, 3));
    expect(judged.failures).toEqual(["run 2, question 1: GeminiError: quota", "run 2, question 2: not asked: question 1 ended with an error"]);
    // More runs do not take the error out of the file: no rerun is asked for.
    expect(judged.rerun).toBeUndefined();
  });

  it("fails a case that passes none of its runs, unless it is known to fail on that model", () => {
    const none = judgeLive(evalCase, runs(0, 3));
    expect(none).toMatchObject({ now: { passes: 0, runs: 3 }, known: false, failures: ["no run passed: 0 of 3 (failed: question 1: number 18)."] });
    expect(none.rerun).toBeUndefined();
    const known = judgeLive(knownOn("m"), runs(0, 3));
    expect(known).toMatchObject({ known: true, failures: [] });
    expect(known.rerun).toBeUndefined();
    expect(judgeLive(knownOn("another"), runs(0, 3)).failures).toHaveLength(1);
    // The baseline passed none either: the runs equal the baseline's, and the case still has no entry that says so.
    const same = judgeLive(evalCase, runs(0, 3), runs(0, 3));
    expect(same.failures).toEqual(["no run passed: 0 of 3 (failed: question 1: number 18)."]);
    expect(same.label).toBeUndefined();
  });

  it("does not take `failsOn090` for a reason to pass: it says why a case fails on 0.9.0, and the baseline is 0.99.15's", () => {
    const old: EvalCase = { ...evalCase, failsOn090: "Flash-Lite adds up 48 rows by eye: no tools in 0.9.0." };
    expect(judgeLive(old, runs(0, 3))).toMatchObject({ known: false, failures: ["no run passed: 0 of 3 (failed: question 1: number 18)."] });
    expect(judgeLive(old, runs(0, 3), runs(0, 3)).failures).toHaveLength(1);
    // The gate of a recording does not either.
    expect(gateProblems(old, runs(0, 1))).toEqual(["pass^1 missed: 0 of 1 runs passed (failed: question 1: number 18)."]);
    // `failsOn`, by model, keeps working beside it.
    expect(judgeLive({ ...old, failsOn: { m: "It gives 12." } }, runs(0, 3))).toMatchObject({ known: true, failures: [] });
    expect(gateProblems({ ...old, failsOn: { m: "It gives 12." } }, runs(0, 1))).toEqual([]);
  });

  it("fails a regression against the baseline, by the rule of the compare", () => {
    // The baseline passed 3 of 3, and no run of 3 passes now.
    const none = judgeLive(evalCase, runs(0, 3), runs(3, 3));
    expect(none).toMatchObject({ baseline: { passes: 3, runs: 3 }, label: "regression" });
    expect(none.failures).toEqual([
      "no run passed: 0 of 3 (failed: question 1: number 18).",
      "a regression: 0 of 3 runs passed, against 3 of 3 in the baseline.",
      "lost against the baseline: question 1, \"number 18\" held in every baseline run and failed in 3 of 3 (not in the answer).",
    ]);
    // 12 runs on both sides and a pass rate lower by 50 points: 6 of 12 against 12 of 12. The fact is lost in 6 of 12 runs, and confirmed by the case.
    const half = judgeLive(evalCase, runs(6, 12), runs(12, 12));
    expect(half.label).toBe("regression");
    expect(half.failures).toEqual([
      "a regression: 6 of 12 runs passed, against 12 of 12 in the baseline.",
      "lost against the baseline: question 1, \"number 18\" held in every baseline run and failed in 6 of 12 (not in the answer).",
    ]);
    expect(half.rerun).toBeUndefined();
    // 42 points lower with 12 runs on both sides, and 50 points lower than a baseline of 3 runs: a difference, no failure.
    expect(judgeLive(evalCase, runs(7, 12), runs(12, 12))).toMatchObject({ label: "differs", failures: [] });
    expect(judgeLive(evalCase, runs(6, 12), runs(3, 3))).toMatchObject({ label: "differs", failures: [] });
    // A case known to fail is a regression all the same when the baseline passed every run.
    expect(judgeLive(knownOn("m"), runs(0, 3), runs(3, 3)).failures).toHaveLength(2);
  });

  it("fails a baseline fact lost in every run, even in a case known to fail", () => {
    // The baseline failed "says x" in every run and held "number 18": 0 of 3 against 0 of 3, with a fact lost.
    const judged = judgeLive(knownOn("m"), runs(0, 3, "number 18"), runs(0, 3, "says x"));
    expect(judged.known).toBe(true);
    expect(judged.failures).toEqual(["lost against the baseline: question 1, \"number 18\" held in every baseline run and failed in 3 of 3 (not in the answer)."]);
  });
});

describe("the live gate: a rerun is asked for only when one can help", () => {
  it("asks for one when the pass rate is lower than the baseline's, the case is no regression and has fewer than 12 runs", () => {
    const judged = judgeLive(evalCase, runs(2, 3), runs(3, 3));
    expect(judged).toMatchObject({ now: { passes: 2, runs: 3 }, baseline: { passes: 3, runs: 3 }, label: "differs", failures: [] });
    expect(judged.rerun).toBe("2 of 3 runs passed (failed: question 1: number 18), against 3 of 3 in the baseline.");
    // Until 0.99.17 the same runs failed twice: pass^3 missed, and a fact lost against the baseline.
    expect(gateProblems(evalCase, runs(2, 3), runs(3, 3))).toEqual([expect.stringMatching(/^pass\^3 missed: 2 of 3/), expect.stringMatching(/^lost against the baseline: question 1, "number 18"/)]);
    expect(judgeLive(evalCase, runs(1, 3), runs(3, 3))).toMatchObject({ label: "differs", failures: [], rerun: expect.stringMatching(/^1 of 3 runs passed/) });
    // Lower than a baseline of one run, and 11 runs that are not yet 12.
    expect(judgeLive(evalCase, runs(2, 3), runs(1, 1)).rerun).toBe("2 of 3 runs passed (failed: question 1: number 18), against 1 of 1 in the baseline.");
    expect(judgeLive(evalCase, runs(9, 11), runs(3, 3)).rerun).toMatch(/^9 of 11 runs passed/);
  });

  it("asks for one when the case failed some runs and the baseline has no run of it: nothing says whether it changed", () => {
    const judged = judgeLive(evalCase, runs(1, 3));
    expect(judged.baseline).toBeUndefined();
    expect(judged.label).toBeUndefined();
    expect(judged).toMatchObject({ failures: [], rerun: "1 of 3 runs passed (failed: question 1: number 18), and the baseline has no run of the case." });
  });

  it("asks for none when the runs equal the baseline's or are better", () => {
    // 2 of 3 against 2 of 3, and 2 of 3 against 1 of 3 (policy-searched on Flash in 0.99.17's A/B, which was listed).
    for (const before of [runs(2, 3), runs(1, 3), runs(4, 6), runs(0, 1)]) {
      const judged = judgeLive(evalCase, runs(2, 3), before);
      expect(judged.failures, `${before.length} baseline runs`).toEqual([]);
      expect(judged.rerun, `${before.length} baseline runs`).toBeUndefined();
    }
    expect(judgeLive(evalCase, runs(3, 3), runs(3, 3))).toEqual({ now: { passes: 3, runs: 3 }, baseline: { passes: 3, runs: 3 }, known: false, failures: [] });
    expect(judgeLive(evalCase, runs(3, 3), runs(1, 3))).toEqual({ now: { passes: 3, runs: 3 }, baseline: { passes: 1, runs: 3 }, label: "differs", known: false, failures: [] });
  });

  it("asks for none when the case has its 12 runs: more of them tell no more", () => {
    expect(judgeLive(evalCase, runs(10, 12), runs(3, 3))).toEqual({ now: { passes: 10, runs: 12 }, baseline: { passes: 3, runs: 3 }, label: "differs", known: false, failures: [] });
    expect(judgeLive(evalCase, runs(7, 13), runs(12, 12)).rerun).toBeUndefined();
    expect(judgeLive(evalCase, runs(6, 12)).rerun).toBeUndefined();
    // Lower by 42 points than a baseline of 3 runs, and by 33 than one of 6: no drop of 50 points.
    expect(judgeLive(evalCase, runs(7, 12), runs(3, 3)).rerun).toBeUndefined();
    expect(judgeLive(evalCase, runs(6, 12), runs(5, 6)).rerun).toBeUndefined();
  });

  it("keeps a case of 12 runs listed when it is lower by 50 points than a baseline of fewer than 12: the baseline's build lacks the runs", () => {
    // 6 of 12 against the 3 of 3 of evals/baseline/0.99.15.json. The rule of the compare needs 12 runs on both sides to call it a regression.
    const half = judgeLive(evalCase, runs(6, 12), runs(3, 3));
    expect(half).toMatchObject({ label: "differs", failures: [], baselineLacks: 9 });
    expect(half.rerun).toBe("6 of 12 runs passed (failed: question 1: number 18), against 3 of 3 in the baseline: lower by 50 points or more, and the baseline's build lacks 9 runs to confirm it.");
    expect(judgeLive(evalCase, runs(1, 12), runs(3, 3))).toMatchObject({ label: "differs", failures: [], baselineLacks: 9 });
    expect(judgeLive(evalCase, runs(2, 14), runs(5, 6))).toMatchObject({ label: "differs", failures: [], baselineLacks: 6, rerun: expect.stringMatching(/the baseline's build lacks 6 runs/) });
    // Fewer than 12 runs of its own: the case is run first, as before, and nothing is said of the baseline's build yet.
    const short = judgeLive(evalCase, runs(1, 3), runs(3, 3));
    expect(short.rerun).toBe("1 of 3 runs passed (failed: question 1: number 18), against 3 of 3 in the baseline.");
    expect(short.baselineLacks).toBeUndefined();
    // With 12 runs on both sides it is a regression, and a failure. A case known to fail is not listed.
    expect(judgeLive(evalCase, runs(6, 12), runs(12, 12))).toMatchObject({ label: "regression", failures: expect.arrayContaining([expect.stringMatching(/^a regression/)]) });
    expect(judgeLive(evalCase, runs(6, 12), runs(12, 12)).baselineLacks).toBeUndefined();
    expect(judgeLive(knownOn("m"), runs(6, 12), runs(3, 3))).toMatchObject({ known: true, failures: [] });
    expect(judgeLive(knownOn("m"), runs(6, 12), runs(3, 3)).rerun).toBeUndefined();
  });

  it("asks for none for a baseline fact lost in some runs of a case whose runs equal the baseline's", () => {
    // The baseline failed "says x" and held "number 18": the case passes no run in either, and is known to fail.
    const mixed = [run(1, missed("says x")), run(2, missed("number 18")), run(3, missed("says x"))];
    const before = runs(0, 3, "says x");
    expect(lostFacts(before, mixed)).toEqual([{ model: "m", case: "c", question: 1, fact: "number 18", runs: 1, of: 3, detail: "not in the answer" }]);
    expect(judgeLive(knownOn("m"), mixed, before)).toEqual({ now: { passes: 0, runs: 3 }, baseline: { passes: 0, runs: 3 }, known: true, failures: [] });
  });

  it("asks for none for a case known to fail on the model that fails some runs: that is no question", () => {
    expect(judgeLive(knownOn("m"), runs(1, 3))).toEqual({ now: { passes: 1, runs: 3 }, known: true, failures: [] });
    expect(judgeLive(knownOn("m"), runs(1, 3), runs(2, 3)).rerun).toBeUndefined();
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
  const fifth: EvalCase = { ...evalCase, id: "g" };
  const as = (id: string, list: CaseRun[]) => list.map((one) => ({ ...one, case: id }));
  // c: 2 of 3 against 3 of 3 (to rerun). d: 0 of 3 against 3 of 3 (a regression). e: 1 of 3, no baseline (to rerun).
  // f: 3 of 3. g: 2 of 3 against 1 of 3 (better: no question).
  const now = [...runs(2, 3), ...as("d", runs(0, 3)), ...as("e", runs(1, 3)), ...as("f", runs(3, 3)), ...as("g", runs(2, 3))];
  const baseline = [...runs(3, 3), ...as("d", runs(3, 3)), ...as("f", runs(3, 3)), ...as("g", runs(1, 3))];
  const lost = lostFacts(baseline, now);
  const report = markdown({ title: "T", notes: [], runs: now }, [evalCase, other, third, fourth, fifth], lost, { baseline, resultsFile: "evals/results/live.json" });

  it("keeps listing every lost fact with its runs, and says which is confirmed", () => {
    expect(report).toContain("- **m/c**, question 1: number 18, in 1 of 3 runs (not in the answer). Not confirmed: lost in some runs, not all.");
    expect(report).toContain("- **m/d**, question 1: number 18, in 3 of 3 runs (not in the answer). Confirmed: lost in every run.");
    expect(report).toContain("| Facts lost against the baseline | none confirmed | 2 (1 confirmed) ✗ |");
    // A fact lost in some runs of a case that is a regression is confirmed by the case.
    const half = [...runs(6, 12)];
    const wide = markdown({ title: "T", notes: [], runs: half }, [evalCase], lostFacts(runs(12, 12), half), { baseline: runs(12, 12) });
    expect(wide).toContain("- **m/c**, question 1: number 18, in 6 of 12 runs (not in the answer). Confirmed: the case is a regression against the baseline.");
    expect(wide).not.toContain("### To rerun before judging");
  });

  it("counts a lost fact as confirmed for the gate only when it is, and none lost in some runs alone", () => {
    const row = (list: CaseRun[]) => gatesOf(list, lostFacts(baseline, list)).find((gate) => gate.name === "Facts lost against the baseline")!;
    expect(row(runs(2, 3))).toEqual({ name: "Facts lost against the baseline", figure: "1 (0 confirmed)", bar: "none confirmed", met: true });
    expect(row(as("d", runs(0, 3)))).toMatchObject({ figure: "1 (1 confirmed)", met: false });
    expect(row(runs(3, 3))).toMatchObject({ figure: "0", met: true });
  });

  it("lists under \"To rerun before judging\" the cases the gate asks to rerun, and no other, with the command that runs them to 12", () => {
    const section = report.slice(report.indexOf("### To rerun before judging"), report.indexOf("\n## m"));
    expect(section).toContain("- **m/c**: 2 of 3 runs passed, against 3 of 3 in the baseline.\n");
    expect(section).toContain("- **m/e**: 1 of 3 runs passed, and the baseline has no run of the case.\n");
    // The regression is a failure, the case that passed every run is no question, and neither is the one that did better than the baseline.
    for (const id of ["d", "f", "g"]) expect(section).not.toContain(`**m/${id}**`);
    expect(section).toContain("```bash\nnpm run eval:live -- --cases c,e --models m --k 9 --results evals/results/live.json\n```");
    expect(section).toContain("npm run eval:compare -- --control <the baseline's runs> --treatment <these runs>");
  });

  it("does not list a case known to fail for a baseline fact it lost in some runs: its runs equal the baseline's", () => {
    const mixed = [run(1, missed("says x")), run(2, missed("number 18")), run(3, missed("says x"))];
    const before = runs(0, 3, "says x");
    const text = markdown({ title: "T", notes: [], runs: mixed }, [knownOn("m")], lostFacts(before, mixed), { baseline: before, resultsFile: "live.json" });
    expect(text).toContain("- **m/c**, question 1: number 18, in 1 of 3 runs (not in the answer). Not confirmed: lost in some runs, not all.");
    expect(text).not.toContain("### To rerun before judging");
  });

  it("gives a chat its per-question figures there too", () => {
    const chat = [1, 2, 3].map((n) => run(n, held, { questions: [question(held), question(n === 1 ? missed() : held, { turn: 2 })], passed: n !== 1 }));
    const text = markdown({ title: "T", notes: [], runs: chat }, [evalCase], [], { baseline: [] });
    expect(text).toContain("- **m/c**: 2 of 3 (by question: 3/3, 2/3) runs passed, and the baseline has no run of the case.");
  });

  it("has no such heading when no case is a question, or when the runs were compared with no baseline", () => {
    const clean = [...runs(3, 3), ...as("d", runs(0, 3)), ...as("g", runs(2, 3))];
    expect(markdown({ title: "T", notes: [], runs: clean }, [evalCase, other, fifth], lostFacts(baseline, clean), { baseline })).not.toContain("### To rerun before judging");
    expect(markdown({ title: "T", notes: [], runs: now }, [evalCase, other, third, fourth, fifth])).not.toContain("### To rerun before judging");
  });

  it("writes the command of each number of runs lacking, and none for a case that has its 12 runs", () => {
    expect(liveCommand({ cases: ["a", "b"], model: "m", k: 9, results: "evals/results/live.json" })).toBe("npm run eval:live -- --cases a,b --models m --k 9 --results evals/results/live.json");
    expect(liveCommand({ cases: ["a"], model: "m", k: 6, results: "/tmp/my runs/live.json", closeAfter: 1 })).toBe("npm run eval:live -- --cases a --models m --k 6 --close-after 1 --results \"/tmp/my runs/live.json\"");
    expect(liveCommand({ cases: ["a"], model: "m", k: 6 })).toBe("npm run eval:live -- --cases a --models m --k 6 --results <its results file>");
    // 6 runs of one case and 3 of another: 6 more and 9 more, each with its own command. The case of 12 runs is not listed.
    const uneven = [...runs(5, 6), ...as("e", runs(1, 3)), ...as("d", runs(10, 12))];
    const text = markdown({ title: "T", notes: [], runs: uneven }, [evalCase, third, other], [], { baseline: [...runs(3, 3), ...as("d", runs(3, 3))], resultsFile: "live.json" });
    expect(text).toContain("```bash\nnpm run eval:live -- --cases c --models m --k 6 --results live.json\nnpm run eval:live -- --cases e --models m --k 9 --results live.json\n```");
    expect(text).not.toContain("**m/d**:");
  });

  it("lists a case of 12 runs that is lower by 50 points than a baseline of 3, with no command of this build for it", () => {
    // "d" has its 12 runs and passed 6, against 3 of 3: listed, with what the baseline's build lacks. "c" still lacks runs of its own.
    const some = [...runs(2, 3), ...as("d", runs(6, 12))];
    const before = [...runs(3, 3), ...as("d", runs(3, 3))];
    const text = markdown({ title: "T", notes: [], runs: some }, [evalCase, other], lostFacts(before, some), { baseline: before, resultsFile: "live.json" });
    const section = text.slice(text.indexOf("### To rerun before judging"), text.indexOf("\n## m"));
    expect(section).toContain("- **m/d**: 6 of 12 runs passed, against 3 of 3 in the baseline. This build has its 12 runs: the baseline's build lacks 9.\n");
    expect(section).toContain("```bash\nnpm run eval:live -- --cases c --models m --k 9 --results live.json\n```");
    expect(section).not.toContain("--k 0");
    // Alone, it is listed with no command of this build at all.
    const alone = as("d", runs(6, 12));
    const only = markdown({ title: "T", notes: [], runs: alone }, [other], lostFacts(as("d", runs(3, 3)), alone), { baseline: as("d", runs(3, 3)), resultsFile: "live.json" });
    const own = only.slice(only.indexOf("### To rerun before judging"), only.indexOf("\n## m"));
    expect(own).toContain("- **m/d**: 6 of 12 runs passed, against 3 of 3 in the baseline. This build has its 12 runs: the baseline's build lacks 9.\n");
    expect(own).not.toContain("```bash");
    expect(own).toContain("The baseline's runs come from a checkout of its build");
  });
});

describe("a live run added to a results file (--results) is judged on the file's runs of its model and case", () => {
  /** Runs numbered on from `from`, as a rerun added to a file has them. */
  const added = (list: CaseRun[], from: number) => list.map((one, index) => ({ ...one, run: from + index }));

  it("puts the runs the file held of the same model, case and arm before the new ones, and no other", () => {
    const earlier = [...runs(0, 3), { ...run(9), case: "d" }, { ...run(9), model: "n" }, { ...run(9), closeAfter: 1 }];
    expect(withEarlier(earlier, added(runs(3, 3), 4)).map((one) => [one.model, one.case, one.run, one.passed])).toEqual([["m", "c", 1, false], ["m", "c", 2, false], ["m", "c", 3, false], ["m", "c", 4, true], ["m", "c", 5, true], ["m", "c", 6, true]]);
    expect(withEarlier([], runs(2, 3))).toEqual(runs(2, 3));
    expect(withEarlier(earlier, [])).toEqual([]);
  });

  it("says what the report of the file says: the new runs alone raise nothing, and the file's runs are to rerun", () => {
    const [earlier, now, baseline] = [runs(0, 3), added(runs(3, 3), 4), runs(3, 3)];
    // The three new runs pass, as the baseline's did: judged alone, nothing is said.
    expect(judgeLive(evalCase, now, baseline)).toEqual({ now: { passes: 3, runs: 3 }, baseline: { passes: 3, runs: 3 }, known: false, failures: [] });
    const judged = judgeLive(evalCase, withEarlier(earlier, now), baseline);
    expect(judged).toMatchObject({ now: { passes: 3, runs: 6 }, label: "differs", failures: [], rerun: "3 of 6 runs passed (failed: question 1: number 18), against 3 of 3 in the baseline." });
    const file = [...earlier, ...now];
    const report = markdown({ title: "T", notes: [], runs: file }, [evalCase], lostFacts(baseline, file), { baseline, resultsFile: "live.json" });
    expect(report).toContain("- **m/c**: 3 of 6 runs passed, against 3 of 3 in the baseline.");
    expect(report).toContain("npm run eval:live -- --cases c --models m --k 6 --results live.json");
  });

  it("fails with the report when the file's runs make a regression that the new runs alone do not", () => {
    const [earlier, now, baseline] = [runs(0, 9), added(runs(3, 3), 10), runs(12, 12)];
    expect(judgeLive(evalCase, now, baseline).failures).toEqual([]);
    expect(judgeLive(evalCase, withEarlier(earlier, now), baseline).failures).toEqual([
      "a regression: 3 of 12 runs passed, against 12 of 12 in the baseline.",
      "lost against the baseline: question 1, \"number 18\" held in every baseline run and failed in 9 of 12 (not in the answer).",
    ]);
    const file = [...earlier, ...now];
    const report = markdown({ title: "T", notes: [], runs: file }, [evalCase], lostFacts(baseline, file), { baseline });
    expect(report).toContain("- **m/c**, question 1: number 18, in 9 of 12 runs (not in the answer). Confirmed: the case is a regression against the baseline.");
    expect(report).toContain("| Facts lost against the baseline | none confirmed | 1 (1 confirmed) ✗ |");
  });

  it("is what evals/run.ts judges: a live run needs a key, so this reads the line", () => {
    expect(read("evals/run.ts")).toContain("judgeLive(evalCase, withEarlier(earlier?.runs ?? [], own), baselineRuns)");
  });
});

describe("the baseline a live run compares with by default", () => {
  it("is named the same in evals/run.ts, in the options of evals/cli.mjs and in the docs", () => {
    const name = /const BASELINE = path\.join\(HERE, "baseline", "([^"]+)"\);/.exec(read("evals/run.ts"))?.[1];
    expect(name).toBe("0.99.15.json");
    expect(read("evals/cli.mjs")).toContain(`(evals/baseline/${name} by default; "none" for no comparison)`);
    // 0.9.0's report is the baseline of nothing since 0.99.16: neither page names a file of it.
    const old = (text: string) => text.split("\n").filter((line) => /baseline\/0\.9\.0|`0\.9\.0\.json`/.test(line));
    const testing = read("docs/guides/testing.md");
    expect(testing.split("\n").find((line) => line.startsWith("| `--baseline file.json` |"))).toBe(`| \`--baseline file.json\` | The results to compare facts with (\`evals/baseline/${name}\` by default; \`none\` for no comparison). |`);
    expect(old(testing)).toEqual([]);
    const contributing = read("CONTRIBUTING.md");
    const evals = contributing.slice(contributing.indexOf("\n## The evals\n"), contributing.indexOf("\n## The changelog\n"));
    expect(evals.includes(`\`evals/baseline/${name}\``), `CONTRIBUTING.md names evals/baseline/${name}`).toBe(true);
    expect(old(evals)).toEqual([]);
  });
});
