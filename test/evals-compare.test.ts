// The compare mode of the evals (evals/lib/compare.ts, `npm run eval:compare`, 0.99.17): two
// results files, each one arm, both checked again with this build's facts and then compared case
// by case. A live A/B once read 6 of 6 against 3 of 6 because the two builds had been checked with
// two versions of the fact checker; checked with one, the case had not changed.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { EvalCase } from "../evals/cases.js";
import { compareMarkdown, compareResults, compareRuns, recheckResults, rerunCommands } from "../evals/lib/compare.js";
import type { FactContext, FactResult } from "../evals/lib/facts.js";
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

describe("compareRuns: the cases of two arms, per model", () => {
  const control = [...arm("steady", 3, 3), ...arm("lost", 3, 3), ...arm("found", 0, 3), ...arm("doubt", 3, 3), ...arm("long", 7, 12), ...arm("gone", 2, 3)];
  const treatment = [...arm("steady", 3, 3), ...arm("lost", 0, 3), ...arm("found", 2, 3), ...arm("doubt", 2, 3), ...arm("long", 5, 12), ...arm("new", 1, 3)];
  const [model] = compareRuns(control, treatment, ["steady", "lost", "found", "doubt", "long", "gone", "new"]);

  it("gives each case both arms hold its passes, the Fisher p and the verdict", () => {
    expect(model!.cases.map((one) => [one.case, `${one.control.passes}/${one.control.runs}`, `${one.treatment.passes}/${one.treatment.runs}`, one.verdict])).toEqual([
      ["steady", "3/3", "3/3", "same"],
      ["lost", "3/3", "0/3", "worse"],
      ["found", "0/3", "2/3", "better"],
      ["doubt", "3/3", "2/3", "rerun"],
      ["long", "7/12", "5/12", "varies"],
    ]);
    expect(model!.cases.find((one) => one.case === "lost")!.p).toBeCloseTo(0.1, 12);
    expect(model!.cases.find((one) => one.case === "doubt")!.p).toBeCloseTo(1, 12);
    expect(model!.verdicts).toEqual({ worse: 1, better: 1, rerun: 1, varies: 1, same: 1 });
  });

  it("says how many more runs each arm of a rerun case needs to reach 12, and of no other case", () => {
    expect(model!.cases.find((one) => one.case === "doubt")!.more).toEqual({ control: 9, treatment: 9 });
    expect(model!.cases.filter((one) => one.more).map((one) => one.case)).toEqual(["doubt"]);
    const uneven = compareRuns([...arm("a", 5, 6)], [...arm("a", 9, 14)])[0]!.cases[0]!;
    expect(uneven).toMatchObject({ verdict: "rerun", more: { control: 6, treatment: 0 } });
  });

  it("lists apart the cases only one file holds, and compares none of them", () => {
    expect(model!.noControl).toEqual([{ case: "new", passes: 1, runs: 3, turns: [{ turn: 1, passes: 1, runs: 3 }] }]);
    expect(model!.noTreatment).toEqual([{ case: "gone", passes: 2, runs: 3, turns: [{ turn: 1, passes: 2, runs: 3 }] }]);
    expect(model!.cases.map((one) => one.case)).not.toContain("new");
  });

  it("gives the model the mean rate of each arm, the mean difference with its interval, and pass^3 over the cases of 3 runs or more", () => {
    // Rates: control 1, 1, 0, 1, 7/12; treatment 1, 0, 2/3, 2/3, 5/12.
    expect(model!.rate.control).toBeCloseTo((1 + 1 + 0 + 1 + 7 / 12) / 5, 12);
    expect(model!.rate.treatment).toBeCloseTo((1 + 0 + 2 / 3 + 2 / 3 + 5 / 12) / 5, 12);
    expect(model!.difference.mean).toBeCloseTo(model!.rate.treatment - model!.rate.control, 12);
    expect(model!.difference.low).toBeLessThanOrEqual(model!.difference.mean);
    expect(model!.difference.high).toBeGreaterThanOrEqual(model!.difference.mean);
    // The same runs give the same interval, in whatever order the cases come.
    expect(compareRuns(control, treatment)[0]!.difference).toEqual(model!.difference);
    expect(compareRuns([...control].reverse(), [...treatment].reverse(), ["long", "doubt"])[0]!.difference).toEqual(model!.difference);
    // pass^3: control 1, 1, 0, 1 and C(7,3)/C(12,3); treatment 1, 0, 0, 0 and C(5,3)/C(12,3).
    expect(model!.passHat3.control).toEqual({ mean: expect.closeTo((3 + 35 / 220) / 5, 12), of: 5 });
    expect(model!.passHat3.treatment).toEqual({ mean: expect.closeTo((1 + 10 / 220) / 5, 12), of: 5 });
    // A case of fewer than 3 runs in an arm is not in that arm's pass^3.
    const short = compareRuns([...arm("a", 1, 1), ...arm("b", 3, 3)], [...arm("a", 3, 3), ...arm("b", 3, 3)])[0]!;
    expect(short.passHat3).toEqual({ control: { mean: 1, of: 1 }, treatment: { mean: 1, of: 2 } });
    expect(compareRuns([...arm("a", 1, 2)], [...arm("a", 1, 2)])[0]!.passHat3.control).toEqual({ mean: null, of: 0 });
  });

  it("keeps models apart, and a model only one file has compares no case", () => {
    const both = compareRuns([...arm("a", 3, 3, "m"), ...arm("a", 0, 3, "n")], [...arm("a", 3, 3, "m"), ...arm("a", 3, 3, "n"), ...arm("a", 1, 3, "o")]);
    expect(both.map((one) => [one.model, one.cases.map((each) => each.verdict), one.noControl.length])).toEqual([["m", ["same"], 0], ["n", ["better"], 0], ["o", [], 1]]);
  });

  it("gives a chat the passes of each question in each arm", () => {
    const chat = (n: number, second: boolean) => run("chat", n, [question(1, true), question(2, second), question(3, true)]);
    const [own] = compareRuns([chat(1, true), chat(2, true), chat(3, false)], [chat(1, false), chat(2, false), chat(3, false)]);
    expect(own!.cases[0]).toMatchObject({
      control: { passes: 2, runs: 3, turns: [{ turn: 1, passes: 3, runs: 3 }, { turn: 2, passes: 2, runs: 3 }, { turn: 3, passes: 3, runs: 3 }] },
      treatment: { passes: 0, runs: 3, turns: [{ turn: 1, passes: 3, runs: 3 }, { turn: 2, passes: 0, runs: 3 }, { turn: 3, passes: 3, runs: 3 }] },
      verdict: "worse",
    });
    const report = compareMarkdown({ title: "T", control: about(3), treatment: about(3), models: [own!] });
    expect(report).toContain("| chat | 2 of 3 (by question: 3/3, 2/3, 3/3) | 0 of 3 (by question: 3/3, 0/3, 3/3) | 0.400 | worse |");
  });

  it("counts, per arm and per question, the number facts that passed and those the answer leads with", () => {
    const leading = (n: number, leads: boolean[]) => run("sum", n, [question(1, true, { facts: leads.map((one): FactResult => ({ fact: "number 5", status: "pass", leads: one })) }), question(2, false, { facts: [{ fact: "number 9", status: "fail" }] })]);
    const [own] = compareRuns([leading(1, [true]), leading(2, [false])], [leading(1, [true]), leading(2, [true])]);
    expect(own!.leads).toEqual({ control: { leads: 1, of: 2 }, treatment: { leads: 2, of: 2 }, questions: [{ case: "sum", turn: 1, control: { leads: 1, of: 2 }, treatment: { leads: 2, of: 2 } }] });
    const report = compareMarkdown({ title: "T", control: about(2), treatment: about(2), models: [own!] });
    expect(report).toContain("### Answers that lead with their number on m");
    expect(report).toContain("The control: 1 of 2. The treatment: 2 of 2.");
    expect(report).toContain("| sum | 1 | 1 of 2 | 2 of 2 |");
  });
});

const about = (runs: number, file?: string) => ({ ...(file ? { file } : {}), title: "Evals: live", runs, runsPerCase: [runs, runs] as [number, number], changed: [], leftOut: [], unchecked: 0 });

describe("both files are checked again with this build's facts before they are compared", () => {
  // The answer lists its rows and gives the total after them. The control was checked when a
  // number could stand anywhere (pass); the treatment when it had to be in the first 3 lines (fail).
  const answer = "The East rows are:\n\n- Row 53: 100\n- Row 106: 200\n- Row 159: 200\n\nTotal: 500";
  const kept = (status: "pass" | "fail"): QuestionRun => question(1, status === "pass", { answer, facts: [{ fact: "number 500", status, ...(status === "fail" ? { detail: "500 is in the answer, past its first 3 lines; numbers in its first 3 lines: 100, 200" } : {}) }] });
  const total: EvalCase = { id: "total", language: "en", kinds: ["lookup"], turns: [{ question: "What is the total?", documentIds: [], facts: [{ number: 500 }] }] };
  const control: Results = { title: "Control build", notes: [], runs: [1, 2, 3].map((n) => run("total", n, [kept("pass")])) };
  const treatment: Results = { title: "Treatment build", notes: [], runs: [1, 2, 3].map((n) => run("total", n, [kept("fail")])) };

  it("changes a verdict when a fact changed: as the files were written the case is worse, checked with one checker it is the same", () => {
    // As written, 3 of 3 against 0 of 3.
    expect(compareRuns(control.runs, treatment.runs)[0]!.cases[0]).toMatchObject({ control: { passes: 3 }, treatment: { passes: 0 }, verdict: "worse" });
    const comparison = compareResults({ control, treatment, cases: [total], context, controlFile: "before.json", treatmentFile: "after.json" });
    expect(comparison.models[0]!.cases[0]).toMatchObject({ control: { passes: 3, runs: 3 }, treatment: { passes: 3, runs: 3 }, verdict: "same" });
    expect(comparison.control.changed).toEqual([]);
    expect(comparison.treatment.changed).toEqual([1, 2, 3].map((n) => ({ model: "m", case: "total", run: n, was: false, now: true })));
    // The answers do not lead with their number: reported, in both arms alike.
    expect(comparison.models[0]!.leads).toMatchObject({ control: { leads: 0, of: 3 }, treatment: { leads: 0, of: 3 } });
  });

  it("changes it the other way too: a fact that now asks for another number fails both arms", () => {
    const stricter: EvalCase = { ...total, turns: [{ ...total.turns[0]!, facts: [{ number: 501 }] }] };
    const comparison = compareResults({ control, treatment, cases: [stricter], context });
    expect(comparison.models[0]!.cases[0]).toMatchObject({ control: { passes: 0 }, treatment: { passes: 0 }, verdict: "same" });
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

  it("says in its first lines what was compared, the runs of each arm, and that one checker checked both", () => {
    const uneven: Results = { ...control, runs: [...control.runs, run("other", 1, [question(1, true)])] };
    const other: EvalCase = { id: "other", language: "en", kinds: ["lookup"], turns: [{ question: "?", documentIds: [], facts: [] }] };
    const report = compareMarkdown(compareResults({ control: uneven, treatment, cases: [total, other], context, title: "After against before", controlFile: "before.json", treatmentFile: "runs/after it.json" }));
    const lines = report.split("\n");
    expect(lines[0]).toBe("# After against before");
    expect(lines[2]).toBe("The treatment (`runs/after it.json`, \"Treatment build\") against the control (`before.json`, \"Control build\"): 1 case on m, with 1 to 3 runs of each case in the control and 3 runs in the treatment, and every run of both arms checked again with this build's facts.");
    expect(lines[4]).toBe("- The control: 4 runs. Checked again, no run changes its verdict. 1 question kept no answer and keeps the verdict it had.");
    expect(lines[5]).toBe("- The treatment: 3 runs. Checked again, 3 that failed now pass (m/total run 1, m/total run 2, m/total run 3).");
    expect(report).toContain("| m | 1 | 100% | 100% | 0.0 (0.0 to 0.0) | 100% (1 case) | 100% (1 case) | 0 | 0 | 0 | 0 | 1 | 0 | 1 |");
    expect(report).toContain("### No treatment on m");
    expect(report).toContain("- **other**: 1 of 1.");
    expect(compareResults({ control, treatment, cases: [total], context }).title).toBe("Evals compared: Treatment build against Control build");
  });
});

describe("the report of a comparison", () => {
  const control = [...arm("doubt", 3, 3), ...arm("other", 2, 3), ...arm("thin", 1, 1), ...arm("steady", 3, 3)];
  const treatment = [...arm("doubt", 2, 3), ...arm("other", 3, 3), ...arm("thin", 2, 3), ...arm("steady", 3, 3), ...arm("new", 0, 3)];
  const models = compareRuns(control, treatment, ["doubt", "other", "thin", "steady", "new"]);
  const report = compareMarkdown({ title: "T", control: about(10, "evals/results/before.json"), treatment: about(15, "/tmp/my runs/after.json"), models });

  it("lists the cases by verdict, then every case with its two arms, its p and its verdict", () => {
    expect(report).toContain("- **Rerun**: doubt, other, thin.");
    expect(report).toContain("| doubt | 3 of 3 | 2 of 3 | 1.000 | rerun |");
    expect(report).toContain("| steady | 3 of 3 | 3 of 3 | 1.000 | same |");
    expect(report).not.toContain("- **Worse**");
    const steady = compareMarkdown({ title: "T", control: about(3), treatment: about(3), models: compareRuns(arm("steady", 3, 3), arm("steady", 3, 3)) });
    expect(steady).toContain("Every case compared has the same rate in both arms.");
    expect(steady).not.toContain("### To rerun");
  });

  it("says how many more runs each arm needs, and prints the eval:live command of each arm for those cases", () => {
    expect(report).toContain("### To rerun on m");
    expect(report).toContain("- **doubt**: 3 of 3 against 2 of 3. The control needs 9 more runs, the treatment 9 more.");
    expect(report).toContain("- **thin**: 1 of 1 against 2 of 3. The control needs 11 more runs, the treatment 9 more.");
    // One command for each number of runs lacking; a path with a space is quoted.
    expect(rerunCommands("m", models[0]!.cases, "treatment", "/tmp/my runs/after.json")).toEqual(["npm run eval:live -- --cases doubt,other,thin --models m --k 9 --results \"/tmp/my runs/after.json\""]);
    expect(rerunCommands("m", models[0]!.cases, "control", "evals/results/before.json")).toEqual([
      "npm run eval:live -- --cases doubt,other --models m --k 9 --results evals/results/before.json",
      "npm run eval:live -- --cases thin --models m --k 11 --results evals/results/before.json",
    ]);
    for (const command of [...rerunCommands("m", models[0]!.cases, "treatment", "/tmp/my runs/after.json"), ...rerunCommands("m", models[0]!.cases, "control", "evals/results/before.json")]) expect(report).toContain(command);
    // An arm that has its 12 runs gets no command.
    expect(rerunCommands("m", compareRuns(arm("a", 5, 6), arm("a", 9, 14))[0]!.cases, "treatment", "after.json")).toEqual([]);
  });

  it("lists a case with no control apart, as one that cannot be called a regression", () => {
    expect(report).toContain("### No control on m");
    expect(report).toContain("a case with no control cannot be called a regression");
    expect(report).toContain("- **new**: 0 of 3.");
    expect(report).not.toContain("| new |");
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
