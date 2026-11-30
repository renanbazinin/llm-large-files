// The compare mode of the evals (evals/lib/compare.ts, `npm run eval:compare`, 0.99.17): two
// results files, each one arm, both checked again with this build's facts and then compared as a
// plain diff. A live A/B once read 6 of 6 against 3 of 6 because the two builds had been checked
// with two versions of the fact checker; checked with one, the case had not changed.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { EvalCase } from "../evals/cases.js";
import { compareMarkdown, compareResults, compareRuns, recheckResults, rerunCommands } from "../evals/lib/compare.js";
import type { FactContext } from "../evals/lib/facts.js";
import { labelOf, RUNS_TO_JUDGE } from "../evals/lib/gate.js";
import type { Results } from "../evals/lib/report.js";
import type { CaseRun, QuestionRun } from "../evals/lib/runner.js";

const context: Omit<FactContext, "evidence"> = { names: {}, formats: {}, linesWith: () => [] };
const question = (turn: number, passed: boolean, more: Partial<QuestionRun> = {}): QuestionRun => ({
  turn, answered: true, facts: [{ fact: "says x", status: passed ? "pass" : "fail" }], passed, requests: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, thoughtTokens: 0,
  ms: 1, ceilingReached: false, citations: null, tools: [], reads: 0, wholeReads: 0, log: [], ...more,
});
const run = (id: string, n: number, questions: QuestionRun[], model = "m"): CaseRun => ({ case: id, model, mode: "live", run: n, language: "en", kinds: ["lookup"], questions, passed: questions.every((one) => one.passed) });
/** `passes` of `runs` runs of a one-question case: the first ones pass. */
const arm = (id: string, passes: number, runs: number, model = "m") => Array.from({ length: runs }, (_, index) => run(id, index + 1, [question(1, index < passes)], model));
const about = (runs: number, file?: string) => ({ ...(file ? { file } : {}), title: "Evals: live", runs, runsPerCase: [runs, runs] as [number, number], changed: [], leftOut: [], unchecked: 0 });

describe("labelOf: the one rule of the compare and of the live gate", () => {
  const of = (passes: number, runs: number) => ({ passes, runs });

  it("calls a regression a case the control passed in every run and the treatment in none, with at least 3 runs in both arms", () => {
    expect(labelOf(of(3, 3), of(0, 3))).toBe("regression");
    expect(labelOf(of(3, 3), of(0, 12))).toBe("regression");
    // Fewer than 3 runs in an arm, or a control that missed a run: a difference, and no more.
    expect(labelOf(of(3, 3), of(0, 1))).toBe("differs");
    expect(labelOf(of(2, 2), of(0, 3))).toBe("differs");
    expect(labelOf(of(2, 3), of(0, 3))).toBe("differs");
    expect(labelOf(of(3, 3), of(1, 3))).toBe("differs");
  });

  it("calls a regression a pass rate lower by 50 points or more, with at least 12 runs in both arms", () => {
    expect(RUNS_TO_JUDGE).toBe(12);
    expect(labelOf(of(12, 12), of(2, 12))).toBe("regression");
    expect(labelOf(of(12, 12), of(5, 12))).toBe("regression");
    expect(labelOf(of(12, 12), of(6, 12))).toBe("regression");
    expect(labelOf(of(12, 12), of(7, 12))).toBe("differs");
    expect(labelOf(of(9, 12), of(3, 14))).toBe("regression");
    // 11 runs in an arm are not 12, whatever the drop.
    expect(labelOf(of(12, 12), of(2, 11))).toBe("differs");
    expect(labelOf(of(10, 11), of(2, 12))).toBe("differs");
  });

  it("calls the mirror of each an improvement, and gives equal pass rates no label", () => {
    expect(labelOf(of(0, 3), of(3, 3))).toBe("improvement");
    expect(labelOf(of(2, 12), of(12, 12))).toBe("improvement");
    expect(labelOf(of(0, 1), of(3, 3))).toBe("differs");
    expect(labelOf(of(7, 12), of(12, 12))).toBe("differs");
    expect(labelOf(of(6, 12), of(6, 12))).toBeUndefined();
    expect(labelOf(of(1, 3), of(4, 12))).toBeUndefined();
  });
});

describe("compareRuns: a plain diff of two arms, per model", () => {
  const order = ["thin", "lost", "drop", "half", "dip", "even", "found", "doubt", "steady", "gone", "new"];
  const control = [...arm("thin", 3, 3), ...arm("lost", 3, 3), ...arm("drop", 12, 12), ...arm("half", 12, 12), ...arm("dip", 12, 12), ...arm("even", 6, 12), ...arm("found", 0, 3), ...arm("doubt", 3, 3), ...arm("steady", 3, 3), ...arm("gone", 2, 3)];
  const treatment = [...arm("thin", 0, 1), ...arm("lost", 0, 3), ...arm("drop", 2, 12), ...arm("half", 5, 12), ...arm("dip", 7, 12), ...arm("even", 6, 12), ...arm("found", 3, 3), ...arm("doubt", 2, 3), ...arm("steady", 6, 6), ...arm("new", 1, 3)];
  const [model] = compareRuns(control, treatment, order);
  const report = compareMarkdown({ title: "T", control: about(63, "evals/results/before.json"), treatment: about(64, "/tmp/my runs/after.json"), models: [model!] });

  it("lists each case whose pass rates differ with its passes, the difference in points and its label", () => {
    expect(model!.differences.map((one) => [one.case, `${one.treatment.passes} of ${one.treatment.runs}`, `${one.control.passes} of ${one.control.runs}`, Math.round(one.points), one.label])).toEqual([
      ["thin", "0 of 1", "3 of 3", -100, "differs"],
      ["lost", "0 of 3", "3 of 3", -100, "regression"],
      ["drop", "2 of 12", "12 of 12", -83, "regression"],
      ["half", "5 of 12", "12 of 12", -58, "regression"],
      ["dip", "7 of 12", "12 of 12", -42, "differs"],
      ["found", "3 of 3", "0 of 3", 100, "improvement"],
      ["doubt", "2 of 3", "3 of 3", -33, "differs"],
    ]);
    expect(report).toContain("| Case | Control | Treatment | Difference, in points | Label | More runs to reach 12 |");
    expect(report).toContain("| thin | 3 of 3 | 0 of 1 | -100 | differs | control 9, treatment 11 |");
    expect(report).toContain("| lost | 3 of 3 | 0 of 3 | -100 | regression |  |");
    expect(report).toContain("| half | 12 of 12 | 5 of 12 | -58 | regression |  |");
    expect(report).toContain("| dip | 12 of 12 | 7 of 12 | -42 | differs |  |");
    expect(report).toContain("| found | 0 of 3 | 3 of 3 | +100 | improvement |  |");
  });

  it("only counts the cases with equal pass rates: 6 of 12 against 6 of 12 is not listed, nor 3 of 3 against 6 of 6", () => {
    expect(model!.differences.map((one) => one.case)).not.toContain("even");
    expect(model!.differences.map((one) => one.case)).not.toContain("steady");
    expect(model!.compared - model!.differences.length).toBe(2);
    expect(report).not.toContain("| even |");
    expect(report).not.toContain("| steady |");
  });

  it("gives the model the cases compared, the passes of all their runs in each arm, and the count of each label", () => {
    expect(model).toMatchObject({ model: "m", compared: 9, control: { passes: 3 + 3 + 12 + 12 + 12 + 6 + 0 + 3 + 3, runs: 63 }, treatment: { passes: 0 + 0 + 2 + 5 + 7 + 6 + 3 + 2 + 6, runs: 64 } });
    expect(report).toContain("| Model | Cases compared | Control, passed of runs | Treatment, passed of runs | Regressions | Improvements | Differs | Equal |");
    expect(report).toContain("| m | 9 | 54 of 63 | 31 of 64 | 3 | 1 | 3 | 2 |");
  });

  it("says how many more runs each arm of a case that differs needs to reach 12, and of no other case", () => {
    expect(model!.differences.filter((one) => one.more).map((one) => [one.case, one.more])).toEqual([["thin", { control: 9, treatment: 11 }], ["doubt", { control: 9, treatment: 9 }]]);
    const uneven = compareRuns(arm("a", 5, 6), arm("a", 9, 14))[0]!.differences[0]!;
    expect(uneven).toMatchObject({ label: "differs", more: { control: 6, treatment: 0 } });
  });

  it("lists apart the cases only one file holds, with their figures, and compares none of them", () => {
    expect(model!.noControl).toEqual([{ case: "new", passes: 1, runs: 3, turns: [{ turn: 1, passes: 1, runs: 3 }] }]);
    expect(model!.noTreatment).toEqual([{ case: "gone", passes: 2, runs: 3, turns: [{ turn: 1, passes: 2, runs: 3 }] }]);
    expect(report).toContain("### No control on m");
    expect(report).toContain("a case with no control cannot be called a regression");
    expect(report).toContain("- **new**: 1 of 3.");
    expect(report).toContain("### No treatment on m");
    expect(report).toContain("- **gone**: 2 of 3.");
    expect(report).not.toContain("| new |");
  });

  it("ends with the eval:live command of each arm that brings the cases that differ to 12 runs", () => {
    // One command for each number of runs lacking; a path with a space is quoted.
    expect(rerunCommands(model!, "treatment", "/tmp/my runs/after.json")).toEqual([
      "npm run eval:live -- --cases doubt --models m --k 9 --results \"/tmp/my runs/after.json\"",
      "npm run eval:live -- --cases thin --models m --k 11 --results \"/tmp/my runs/after.json\"",
    ]);
    expect(rerunCommands(model!, "control", "evals/results/before.json")).toEqual(["npm run eval:live -- --cases thin,doubt --models m --k 9 --results evals/results/before.json"]);
    const end = report.slice(report.indexOf("## To reach 12 runs"));
    for (const command of [...rerunCommands(model!, "treatment", "/tmp/my runs/after.json"), ...rerunCommands(model!, "control", "evals/results/before.json")]) expect(end).toContain(command);
    expect(end).toContain("When the control's file is the committed baseline, copy it first and name the copy");
    // A regression, an improvement and a case with its 12 runs in both arms are in no command.
    for (const id of ["lost", "drop", "half", "dip", "found"]) expect(end).not.toContain(id);
    // An arm that has its 12 runs gets no command, and a comparison with nothing short of 12 has no such section.
    expect(rerunCommands(compareRuns(arm("a", 5, 6), arm("a", 9, 14))[0]!, "treatment", "after.json")).toEqual([]);
    expect(compareMarkdown({ title: "T", control: about(24), treatment: about(24), models: compareRuns([...arm("a", 12, 12), ...arm("b", 12, 12)], [...arm("a", 7, 12), ...arm("b", 0, 12)]) })).not.toContain("## To reach");
  });

  it("says so when no case differs, and when no case is in both files", () => {
    const steady = compareMarkdown({ title: "T", control: about(3), treatment: about(3), models: compareRuns(arm("steady", 3, 3), arm("steady", 3, 3)) });
    expect(steady).toContain("| m | 1 | 3 of 3 | 3 of 3 | 0 | 0 | 0 | 1 |");
    expect(steady).toContain("Every case compared has the same pass rate in both arms.");
    expect(steady).not.toContain("| Case |");
    expect(compareMarkdown({ title: "T", control: about(3), treatment: about(3), models: compareRuns(arm("a", 3, 3), arm("b", 3, 3)) })).toContain("No case is in both files.");
  });

  it("keeps models apart, and a model only one file has compares no case", () => {
    const both = compareRuns([...arm("a", 3, 3, "m"), ...arm("a", 0, 3, "n")], [...arm("a", 3, 3, "m"), ...arm("a", 3, 3, "n"), ...arm("a", 1, 3, "o")]);
    expect(both.map((one) => [one.model, one.compared, one.differences.map((each) => each.label), one.noControl.length])).toEqual([["m", 1, [], 0], ["n", 1, ["improvement"], 0], ["o", 0, [], 1]]);
  });

  it("gives a chat the passes of each question in each arm", () => {
    const chat = (n: number, second: boolean) => run("chat", n, [question(1, true), question(2, second), question(3, true)]);
    const [own] = compareRuns([chat(1, true), chat(2, true), chat(3, false)], [chat(1, false), chat(2, false), chat(3, false)]);
    expect(own!.differences[0]).toMatchObject({
      control: { passes: 2, runs: 3, turns: [{ turn: 1, passes: 3, runs: 3 }, { turn: 2, passes: 2, runs: 3 }, { turn: 3, passes: 3, runs: 3 }] },
      treatment: { passes: 0, runs: 3, turns: [{ turn: 1, passes: 3, runs: 3 }, { turn: 2, passes: 0, runs: 3 }, { turn: 3, passes: 3, runs: 3 }] },
      label: "differs",
    });
    expect(compareMarkdown({ title: "T", control: about(3), treatment: about(3), models: [own!] })).toContain("| chat | 2 of 3 (by question: 3/3, 2/3, 3/3) | 0 of 3 (by question: 3/3, 0/3, 3/3) | -67 | differs | control 9, treatment 9 |");
  });
});

describe("both files are checked again with this build's facts before they are compared", () => {
  // The answer lists its rows and gives the total after them. The control was checked when a
  // number could stand anywhere (pass); the treatment when it had to be in the first 3 lines (fail).
  const answer = "The East rows are:\n\n- Row 53: 100\n- Row 106: 200\n- Row 159: 200\n\nTotal: 500";
  const kept = (status: "pass" | "fail"): QuestionRun => question(1, status === "pass", { answer, facts: [{ fact: "number 500", status, ...(status === "fail" ? { detail: "500 is in the answer, past its first 3 lines; numbers in its first 3 lines: 100, 200" } : {}) }] });
  const total: EvalCase = { id: "total", language: "en", kinds: ["lookup"], turns: [{ question: "What is the total?", documentIds: [], facts: [{ number: 500 }] }] };
  const control: Results = { title: "Control build", notes: [], runs: [1, 2, 3].map((n) => run("total", n, [kept("pass")])) };
  const treatment: Results = { title: "Treatment build", notes: [], runs: [1, 2, 3].map((n) => run("total", n, [kept("fail")])) };

  it("changes a label when a fact changed: as the files were written the case is a regression, checked with one checker it does not differ", () => {
    // As written, 3 of 3 against 0 of 3.
    expect(compareRuns(control.runs, treatment.runs)[0]!.differences[0]).toMatchObject({ control: { passes: 3 }, treatment: { passes: 0 }, label: "regression" });
    const comparison = compareResults({ control, treatment, cases: [total], context, controlFile: "before.json", treatmentFile: "after.json" });
    expect(comparison.models[0]).toMatchObject({ compared: 1, control: { passes: 3, runs: 3 }, treatment: { passes: 3, runs: 3 }, differences: [] });
    expect(comparison.control.changed).toEqual([]);
    expect(comparison.treatment.changed).toEqual([1, 2, 3].map((n) => ({ model: "m", case: "total", run: n, was: false, now: true })));
  });

  it("changes it the other way too: a fact that now asks for another number fails both arms", () => {
    const stricter: EvalCase = { ...total, turns: [{ ...total.turns[0]!, facts: [{ number: 501 }] }] };
    const comparison = compareResults({ control, treatment, cases: [stricter], context });
    expect(comparison.models[0]).toMatchObject({ control: { passes: 0, runs: 3 }, treatment: { passes: 0, runs: 3 }, differences: [] });
    expect(comparison.control.changed.map((one) => [one.run, one.was, one.now])).toEqual([[1, true, false], [2, true, false], [3, true, false]]);
    expect(comparison.treatment.changed).toEqual([]);
  });

  it("leaves out and lists a case that no longer exists, counts a question that kept no answer, and refuses a file of several arms", () => {
    const old: Results = { title: "Old", notes: [], runs: [...control.runs, run("retired", 1, [question(1, true)]), run("total", 4, [question(1, false)])] };
    const { runs, about: read } = recheckResults(old, [total], context, "old.json");
    expect(runs.map((one) => one.case)).toEqual(["total", "total", "total", "total"]);
    expect(read).toMatchObject({ file: "old.json", title: "Old", runs: 4, runsPerCase: [4, 4], leftOut: ["retired"], unchecked: 1 });
    // The run with no answer keeps the verdict it had.
    expect(runs[3]!.passed).toBe(false);
    const arms: Results = { title: "Arms", notes: [], runs: [control.runs[0]!, { ...control.runs[1]!, closeAfter: 1 }] };
    expect(() => recheckResults(arms, [total], context, "arms.json")).toThrow("arms.json holds 2 arms (no unit off; close after 1): the compare mode takes one arm in each file.");
  });

  it("says in its first lines what was compared, the runs of each arm, that one checker checked both, and how many runs changed verdict", () => {
    const uneven: Results = { ...control, runs: [...control.runs, run("other", 1, [question(1, true)])] };
    const other: EvalCase = { id: "other", language: "en", kinds: ["lookup"], turns: [{ question: "?", documentIds: [], facts: [] }] };
    const report = compareMarkdown(compareResults({ control: uneven, treatment, cases: [total, other], context, title: "After against before", controlFile: "before.json", treatmentFile: "runs/after it.json" }));
    const lines = report.split("\n");
    expect(lines[0]).toBe("# After against before");
    expect(lines[2]).toBe("The treatment (`runs/after it.json`, \"Treatment build\") against the control (`before.json`, \"Control build\"): 1 case on m, with 1 to 3 runs of each case in the control and 3 runs in the treatment, and every run of both arms checked again with this build's facts.");
    expect(lines[4]).toBe("- The control: 4 runs. Checked again, no run changes its verdict. 1 question kept no answer and keeps the verdict it had.");
    expect(lines[5]).toBe("- The treatment: 3 runs. Checked again, 3 runs that failed now pass.");
    expect(lines[7]).toMatch(/^A case is a \*\*regression\*\* when both arms have at least 3 runs, the control passed every run and the treatment none, or when both have at least 12 runs and the treatment's pass rate is lower by 50 percentage points or more\./);
    expect(report).toContain("| m | 1 | 3 of 3 | 3 of 3 | 0 | 0 | 0 | 1 |");
    expect(report).toContain("### No treatment on m");
    expect(report).toContain("- **other**: 1 of 1.");
    expect(compareResults({ control, treatment, cases: [total], context }).title).toBe("Evals compared: Treatment build against Control build");
    // One run that changes is said in the singular, and both ways are counted.
    const stricter: EvalCase = { ...total, turns: [{ ...total.turns[0]!, facts: [{ number: 501 }] }] };
    expect(compareMarkdown(compareResults({ control: { ...control, runs: control.runs.slice(0, 1) }, treatment, cases: [stricter], context }))).toContain("- The control: 1 run. Checked again, 1 run that passed now fails.");
  });
});

describe("the compare mode of evals/cli.mjs", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const cli = (...args: string[]) => spawnSync(process.execPath, ["evals/cli.mjs", ...args], { cwd: root, encoding: "utf8" });

  it("is a mode of the CLI with its two options, and an npm script", () => {
    const scripts = (JSON.parse(readFileSync(`${root}/package.json`, "utf8")) as { scripts: Record<string, string> }).scripts;
    expect(scripts["eval:compare"]).toBe("node evals/cli.mjs compare");
    const usage = cli("nothing");
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain("replay|record|live|recheck|report|size|fingerprint|compare");
    expect(usage.stderr).toContain("--control, --treatment");
  });

  it("asks for both results files before it starts anything", () => {
    for (const args of [[], ["--control", "before.json"], ["--treatment", "after.json"]]) {
      const run = cli("compare", ...args);
      expect(run.status, args.join(" ")).toBe(2);
      expect(run.stderr).toBe("The compare mode needs two results files: --control file.json --treatment file.json.\n");
    }
  });
});
