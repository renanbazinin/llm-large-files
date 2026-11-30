// Two results files compared (0.99.17, `npm run eval:compare`): a control and a treatment, each a
// file as `eval:live` writes it. Every run of both is checked again with this build's facts first,
// so that the two arms are never judged by two versions of the fact checker (a case once read 6 of
// 6 against 3 of 6 that way). Then it is a plain diff, per model: the passes of each arm, and the
// cases whose pass rates differ, each with the label of the one rule the live gate shares
// (`labelOf`, gate.ts). No key, no run, no cassette.
import type { EvalCase } from "../cases.js";
import type { FactContext } from "./facts.js";
import { armOf, labelOf, RUNS_TO_JUDGE, type Counts, type Label } from "./gate.js";
import { liveCommand, passesOf, turnRates, type Results, type TurnRate } from "./report.js";
import { recheckRun, type CaseRun } from "./runner.js";

/** One arm's runs of one case: its passes, and those of each of its questions. */
export type ArmCase = Counts & { turns: TurnRate[] };

/** A case of one model whose pass rates differ in the two arms. */
export type Difference = {
  case: string;
  control: ArmCase;
  treatment: ArmCase;
  /** The treatment's pass rate less the control's, in percentage points. */
  points: number;
  label: Label;
  /** For "differs", when an arm has fewer than 12 runs: the runs each arm lacks to reach 12. */
  more?: { control: number; treatment: number };
};

/** One model's cases in both arms. */
export type ModelComparison = {
  model: string;
  /** The cases both files hold. Those with equal pass rates are only counted: `compared` less the differences. */
  compared: number;
  /** The passes of all the runs of the cases compared, in each arm. */
  control: Counts;
  treatment: Counts;
  /** The cases whose pass rates differ, in the order of the cases. */
  differences: Difference[];
  /** The cases only one file holds: they are not compared. */
  noControl: Array<{ case: string } & ArmCase>;
  noTreatment: Array<{ case: string } & ArmCase>;
};

/** One arm's results file as it was read and checked again. */
export type ArmFile = {
  /** The path of the file, as it was given. */
  file?: string;
  title: string;
  runs: number;
  /** The fewest and the most runs a case of a model has in it. */
  runsPerCase: [number, number];
  /** The runs whose verdict the check with this build's facts changed. */
  changed: Array<{ model: string; case: string; run: number; was: boolean; now: boolean }>;
  /** The cases of the file that no longer exist: their runs are left out. */
  leftOut: string[];
  /** Questions that kept no answer: they keep the verdict they had. */
  unchecked: number;
};

export type Comparison = { title: string; control: ArmFile; treatment: ArmFile; models: ModelComparison[] };

/**
 * The runs of a results file checked again with the facts of `cases` as they are now (`recheckRun`,
 * as the baseline of a live run is checked). A case that no longer exists is left out and listed.
 * One file is one arm: a file that holds several (`armOf`) is refused, since arms are never pooled.
 */
export function recheckResults(results: Results, cases: EvalCase[], context: Omit<FactContext, "evidence">, file?: string): { runs: CaseRun[]; about: ArmFile } {
  const arms = [...new Set(results.runs.map(armOf))];
  if (arms.length > 1) throw new Error(`${file ?? "A results file"} holds ${arms.length} arms (${arms.map((arm) => arm || "no unit off").join("; ")}): the compare mode takes one arm in each file.`);
  const runs: CaseRun[] = [];
  const about: ArmFile = { ...(file ? { file } : {}), title: results.title, runs: 0, runsPerCase: [0, 0], changed: [], leftOut: [], unchecked: 0 };
  for (const run of results.runs) {
    const evalCase = cases.find((one) => one.id === run.case);
    if (!evalCase) {
      if (!about.leftOut.includes(run.case)) about.leftOut.push(run.case);
      continue;
    }
    const checked = recheckRun(run, evalCase, context);
    if (checked.passed !== run.passed) about.changed.push({ model: run.model, case: run.case, run: run.run, was: run.passed, now: checked.passed });
    about.unchecked += run.questions.filter((question) => question.answer === undefined && !question.error).length;
    runs.push(checked);
  }
  const perCase = new Map<string, number>();
  for (const run of runs) perCase.set(`${run.model}\u0000${run.case}`, (perCase.get(`${run.model}\u0000${run.case}`) ?? 0) + 1);
  about.runs = runs.length;
  about.runsPerCase = perCase.size ? [Math.min(...perCase.values()), Math.max(...perCase.values())] : [0, 0];
  return { runs, about };
}

/**
 * The runs of two arms compared, per model, over the cases both hold (`order`: the IDs of the
 * cases, for their order). The runs are taken as they are: check them again first
 * (`recheckResults`).
 */
export function compareRuns(control: CaseRun[], treatment: CaseRun[], order: string[] = []): ModelComparison[] {
  const position = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const armCase = (runs: CaseRun[]): ArmCase => ({ passes: runs.filter((run) => run.passed).length, runs: runs.length, turns: turnRates(runs) });
  const total = (arms: ArmCase[]): Counts => ({ passes: arms.reduce((sum, arm) => sum + arm.passes, 0), runs: arms.reduce((sum, arm) => sum + arm.runs, 0) });
  const lacks = (arm: ArmCase) => Math.max(0, RUNS_TO_JUDGE - arm.runs);
  const models = [...new Set([...control, ...treatment].map((run) => run.model))].sort((left, right) => left.localeCompare(right));
  return models.map((model): ModelComparison => {
    const before = control.filter((run) => run.model === model);
    const after = treatment.filter((run) => run.model === model);
    const ids = [...new Set([...before, ...after].map((run) => run.case))].sort((left, right) => position(left) - position(right) || left.localeCompare(right));
    const cases = ids.map((id) => ({ case: id, control: armCase(before.filter((run) => run.case === id)), treatment: armCase(after.filter((run) => run.case === id)) }));
    const both = cases.filter((one) => one.control.runs && one.treatment.runs);
    const differences = both.flatMap((one): Difference[] => {
      const label = labelOf(one.control, one.treatment);
      if (!label) return [];
      const short = label === "differs" && (lacks(one.control) > 0 || lacks(one.treatment) > 0);
      return [{ ...one, points: (one.treatment.passes / one.treatment.runs - one.control.passes / one.control.runs) * 100, label, ...(short ? { more: { control: lacks(one.control), treatment: lacks(one.treatment) } } : {}) }];
    });
    return {
      model,
      compared: both.length,
      control: total(both.map((one) => one.control)),
      treatment: total(both.map((one) => one.treatment)),
      differences,
      noControl: cases.filter((one) => !one.control.runs).map((one) => ({ case: one.case, ...one.treatment })),
      noTreatment: cases.filter((one) => !one.treatment.runs).map((one) => ({ case: one.case, ...one.control })),
    };
  });
}

/** Two results files compared: both checked again with the facts of `cases` as they are now, then `compareRuns`. */
export function compareResults(input: { control: Results; treatment: Results; cases: EvalCase[]; context: Omit<FactContext, "evidence">; title?: string; controlFile?: string; treatmentFile?: string }): Comparison {
  const control = recheckResults(input.control, input.cases, input.context, input.controlFile);
  const treatment = recheckResults(input.treatment, input.cases, input.context, input.treatmentFile);
  return {
    title: input.title ?? `Evals compared: ${input.treatment.title} against ${input.control.title}`,
    control: control.about,
    treatment: treatment.about,
    models: compareRuns(control.runs, treatment.runs, input.cases.map((one) => one.id)),
  };
}

/** The `eval:live` commands that bring one arm's "differs" cases of a model to 12 runs: one for each number of runs lacking. */
export function rerunCommands(model: ModelComparison, arm: "control" | "treatment", file?: string): string[] {
  const lacking = new Map<number, string[]>();
  for (const one of model.differences) {
    const more = one.more?.[arm] ?? 0;
    if (more > 0) lacking.set(more, [...(lacking.get(more) ?? []), one.case]);
  }
  return [...lacking].sort(([left], [right]) => left - right).map(([more, ids]) => liveCommand({ cases: ids, model: model.model, k: more, ...(file ? { results: file } : {}) }));
}

const runsWords = (runs: number) => `${runs} ${runs === 1 ? "run" : "runs"}`;
/** A difference of pass rates in whole points, with its sign: "+33", "-58". */
const pointsOf = (points: number) => `${points > 0 ? "+" : ""}${Math.round(points)}`;

/** The comparison as Markdown. */
export function compareMarkdown(comparison: Comparison): string {
  const { control, treatment, models } = comparison;
  const named = (arm: ArmFile) => `${arm.file ? `\`${arm.file}\`, ` : ""}"${arm.title}"`;
  const rangeOf = ([least, most]: [number, number]) => (least === most ? runsWords(least) : `${least} to ${most} runs`);
  const compared = models.reduce((sum, model) => sum + model.compared, 0);
  const lines: string[] = [`# ${comparison.title}`, ""];
  lines.push(`The treatment (${named(treatment)}) against the control (${named(control)}): ${compared} ${compared === 1 ? "case" : "cases"} on ${models.map((model) => model.model).join(" and ") || "no model"}, with ${rangeOf(control.runsPerCase)} of each case in the control and ${rangeOf(treatment.runsPerCase)} in the treatment, and every run of both arms checked again with this build's facts.`, "");
  for (const [name, arm] of [["control", control], ["treatment", treatment]] as const) {
    const turned = (was: boolean) => arm.changed.filter((one) => one.was === was).length;
    const changes = [turned(false) ? `${runsWords(turned(false))} that failed now ${turned(false) === 1 ? "passes" : "pass"}` : "", turned(true) ? `${runsWords(turned(true))} that passed now ${turned(true) === 1 ? "fails" : "fail"}` : ""].filter(Boolean).join(" and ");
    lines.push(`- The ${name}: ${runsWords(arm.runs)}. Checked again, ${changes || "no run changes its verdict"}.${arm.unchecked ? ` ${arm.unchecked === 1 ? "1 question kept no answer and keeps the verdict it had" : `${arm.unchecked} questions kept no answer and keep the verdict they had`}.` : ""}${arm.leftOut.length ? ` Left out, cases that no longer exist: ${arm.leftOut.join(", ")}.` : ""}`);
  }
  lines.push("", `A case is a **regression** when both arms have at least 3 runs, the control passed every run and the treatment none, or when both have at least ${RUNS_TO_JUDGE} runs and the treatment's pass rate is lower by 50 percentage points or more. An **improvement** is the mirror. Any other difference of pass rates **differs**: nothing is judged, and 3 runs can only raise a question.`, "");
  lines.push("## Models", "");
  lines.push("| Model | Cases compared | Control, passed of runs | Treatment, passed of runs | Regressions | Improvements | Differs | Equal |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const model of models) {
    const labelled = (label: Label) => model.differences.filter((one) => one.label === label).length;
    lines.push(`| ${model.model} | ${model.compared} | ${model.control.passes} of ${model.control.runs} | ${model.treatment.passes} of ${model.treatment.runs} | ${labelled("regression")} | ${labelled("improvement")} | ${labelled("differs")} | ${model.compared - model.differences.length} |`);
  }
  for (const model of models) {
    lines.push("", `## ${model.model}`, "");
    if (model.differences.length) {
      lines.push(`| Case | Control | Treatment | Difference, in points | Label | More runs to reach ${RUNS_TO_JUDGE} |`, "| --- | --- | --- | --- | --- | --- |");
      for (const one of model.differences) lines.push(`| ${one.case} | ${passesOf(one.control.passes, one.control.runs, one.control.turns)} | ${passesOf(one.treatment.passes, one.treatment.runs, one.treatment.turns)} | ${pointsOf(one.points)} | ${one.label} | ${one.more ? `control ${one.more.control}, treatment ${one.more.treatment}` : ""} |`);
    } else lines.push(model.compared ? "Every case compared has the same pass rate in both arms." : "No case is in both files.");
    for (const [title, why, list] of [["No control", "only the treatment's file holds them, so nothing says whether they changed: a case with no control cannot be called a regression", model.noControl], ["No treatment", "only the control's file holds them", model.noTreatment]] as const) {
      if (!list.length) continue;
      lines.push("", `### ${title} on ${model.model}`, "", `Cases that are not compared: ${why}.`, "");
      for (const one of list) lines.push(`- **${one.case}**: ${passesOf(one.passes, one.runs, one.turns)}.`);
    }
  }
  const commands = (["treatment", "control"] as const).map((arm) => ({ arm, own: models.flatMap((model) => rerunCommands(model, arm, comparison[arm].file)) })).filter((one) => one.own.length);
  if (commands.length) {
    lines.push("", `## To reach ${RUNS_TO_JUDGE} runs`, "", `The cases that differ and have fewer than ${RUNS_TO_JUDGE} runs in an arm are run to ${RUNS_TO_JUDGE} in each arm before one is called a regression or an improvement.`);
    for (const { arm, own } of commands) lines.push("", arm === "treatment" ? "The treatment, with its build:" : "The control, in a checkout of its build:", "", "```bash", ...own, "```");
    lines.push("", "Each command adds its runs to that arm's results file. When the control's file is the committed baseline, copy it first and name the copy: the baseline stays as it is. Then compare the two files again.");
  }
  return `${lines.join("\n")}\n`;
}
