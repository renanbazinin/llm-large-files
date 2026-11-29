// Two results files compared with one checker (0.99.17, `npm run eval:compare`): a control and a
// treatment, each a file as `eval:live` writes it. Every run of both is checked again with this
// build's facts first, so that the two arms are never judged by two versions of the fact checker
// (a case once read 6 of 6 against 3 of 6 that way, and 2 of 6 against 3 of 6 checked with one).
// Then, per model and case: the passes of each arm, those of each question of a chat, the Fisher p
// of the two counts, and a verdict in words (stats.ts): a difference that 3 or 6 runs cannot tell
// from chance is "rerun", with the command that brings each arm to 12 runs. No key, no run, no
// cassette.
import type { EvalCase } from "../cases.js";
import type { FactContext } from "./facts.js";
import { armOf } from "./gate.js";
import { passesOf, turnRates, type Results, type TurnRate } from "./report.js";
import { recheckRun, type CaseRun } from "./runner.js";
import { passHatK, pairedBootstrap, RUNS_TO_JUDGE, verdictOf, type Verdict } from "./stats.js";

/** One arm's runs of one case: its passes, and those of each of its questions. */
export type ArmCase = { passes: number; runs: number; turns: TurnRate[] };

/** One case of one model in both arms. */
export type CaseComparison = {
  case: string;
  control: ArmCase;
  treatment: ArmCase;
  /** The two-sided Fisher exact p of the two arms' passes and failures. */
  p: number;
  verdict: Verdict;
  /** For "rerun": the runs each arm lacks to reach 12. */
  more?: { control: number; treatment: number };
};

/** Of the number facts that passed, those the answer leads with (`FactResult.leads`). */
export type LeadCount = { leads: number; of: number };

/** One model's cases in both arms. */
export type ModelComparison = {
  model: string;
  /** The cases both files hold, in the order of the cases. */
  cases: CaseComparison[];
  /** The mean pass rate of each arm over those cases. */
  rate: { control: number; treatment: number };
  /** The mean of the per-case differences (the treatment's rate less the control's) and its 95% interval. */
  difference: { mean: number; low: number; high: number };
  /** pass^3 as `passHatK` estimates it, averaged over the cases of each arm that have 3 runs or more (`of` of them); null when none has. */
  passHat3: { control: { mean: number | null; of: number }; treatment: { mean: number | null; of: number } };
  verdicts: Record<Verdict, number>;
  /** The cases only one file holds: they are not compared. */
  noControl: Array<{ case: string } & ArmCase>;
  noTreatment: Array<{ case: string } & ArmCase>;
  /** "Answers that lead with their number" of each arm: in all, and for each question that has such a fact. */
  leads: { control: LeadCount; treatment: LeadCount; questions: Array<{ case: string; turn: number; control: LeadCount; treatment: LeadCount }> };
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

const mean = (values: number[]) => (values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0);

/** The number facts that passed in these runs, by question, with those the answer leads with. */
function leadsOf(runs: CaseRun[]): Map<number, LeadCount> {
  const out = new Map<number, LeadCount>();
  for (const run of runs) {
    for (const question of run.questions) {
      for (const fact of question.facts) {
        if (fact.status !== "pass" || fact.leads === undefined) continue;
        const entry = out.get(question.turn) ?? { leads: 0, of: 0 };
        entry.of++;
        if (fact.leads) entry.leads++;
        out.set(question.turn, entry);
      }
    }
  }
  return out;
}

/**
 * The runs of two arms compared, per model, over the cases both hold (`order`: the IDs of the
 * cases, for their order). The runs are taken as they are: check them again first
 * (`recheckResults`). `seed` is that of the interval's resampling.
 */
export function compareRuns(control: CaseRun[], treatment: CaseRun[], order: string[] = [], seed = 1): ModelComparison[] {
  const position = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const sorted = (ids: Iterable<string>) => [...new Set(ids)].sort((left, right) => position(left) - position(right) || left.localeCompare(right));
  const armCase = (runs: CaseRun[]): ArmCase => ({ passes: runs.filter((run) => run.passed).length, runs: runs.length, turns: turnRates(runs) });
  const models = [...new Set([...control, ...treatment].map((run) => run.model))].sort((left, right) => left.localeCompare(right));
  return models.map((model): ModelComparison => {
    const before = control.filter((run) => run.model === model);
    const after = treatment.filter((run) => run.model === model);
    const of = (runs: CaseRun[], id: string) => runs.filter((run) => run.case === id);
    const ids = sorted([...before, ...after].map((run) => run.case));
    const shared = ids.filter((id) => of(before, id).length && of(after, id).length);
    const cases = shared.map((id): CaseComparison => {
      const one = { case: id, control: armCase(of(before, id)), treatment: armCase(of(after, id)) };
      const { verdict, p } = verdictOf(one.control, one.treatment);
      const lacks = (arm: ArmCase) => Math.max(0, RUNS_TO_JUDGE - arm.runs);
      return { ...one, p, verdict, ...(verdict === "rerun" ? { more: { control: lacks(one.control), treatment: lacks(one.treatment) } } : {}) };
    });
    const rateOf = (arm: ArmCase) => arm.passes / arm.runs;
    const hat = (pick: (one: CaseComparison) => ArmCase) => {
      const values = cases.flatMap((one) => passHatK(pick(one).passes, pick(one).runs, 3) ?? []);
      return { mean: values.length ? mean(values) : null, of: values.length };
    };
    const verdicts: Record<Verdict, number> = { worse: 0, better: 0, rerun: 0, varies: 0, same: 0 };
    for (const one of cases) verdicts[one.verdict]++;
    const total = (counts: LeadCount[]): LeadCount => ({ leads: counts.reduce((sum, count) => sum + count.leads, 0), of: counts.reduce((sum, count) => sum + count.of, 0) });
    const questions = shared.flatMap((id) => {
      const [left, right] = [leadsOf(of(before, id)), leadsOf(of(after, id))];
      const none: LeadCount = { leads: 0, of: 0 };
      return [...new Set([...left.keys(), ...right.keys()])].sort((a, b) => a - b).map((turn) => ({ case: id, turn, control: left.get(turn) ?? none, treatment: right.get(turn) ?? none }));
    });
    return {
      model,
      cases,
      rate: { control: mean(cases.map((one) => rateOf(one.control))), treatment: mean(cases.map((one) => rateOf(one.treatment))) },
      difference: pairedBootstrap(cases.map((one) => rateOf(one.treatment) - rateOf(one.control)), { seed }),
      passHat3: { control: hat((one) => one.control), treatment: hat((one) => one.treatment) },
      verdicts,
      noControl: ids.filter((id) => !of(before, id).length).map((id) => ({ case: id, ...armCase(of(after, id)) })),
      noTreatment: ids.filter((id) => !of(after, id).length).map((id) => ({ case: id, ...armCase(of(before, id)) })),
      leads: { control: total(questions.map((one) => one.control)), treatment: total(questions.map((one) => one.treatment)), questions },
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

const percent = (value: number) => `${Math.round(value * 100)}%`;
/** A difference of rates in points, with its sign: "+4.2", "-12.5", "0.0". */
const points = (value: number) => `${value > 0 ? "+" : ""}${(Math.round(value * 1000) / 10).toFixed(1)}`;
const pOf = (p: number) => (p < 0.001 ? "<0.001" : p.toFixed(3));
const runsOf = ([least, most]: [number, number]) => (least === most ? `${least} ${least === 1 ? "run" : "runs"}` : `${least} to ${most} runs`);
const leadsWords = (count: LeadCount) => (count.of ? `${count.leads} of ${count.of}` : "none");
const armWords = (arm: ArmCase) => passesOf(arm.passes, arm.runs, arm.turns);
const quoted = (file: string) => (/^[\w./-]+$/.test(file) ? file : `"${file}"`);

/** The `eval:live` commands that bring one arm's "rerun" cases of a model to 12 runs: one for each number of runs lacking. */
export function rerunCommands(model: string, cases: CaseComparison[], arm: "control" | "treatment", file?: string): string[] {
  const lacking = new Map<number, string[]>();
  for (const one of cases) {
    const more = one.more?.[arm] ?? 0;
    if (more > 0) lacking.set(more, [...(lacking.get(more) ?? []), one.case]);
  }
  return [...lacking].sort(([left], [right]) => left - right).map(([more, ids]) => `npm run eval:live -- --cases ${ids.join(",")} --models ${model} --k ${more} --results ${file ? quoted(file) : "<its results file>"}`);
}

/** The comparison as Markdown. */
export function compareMarkdown(comparison: Comparison): string {
  const { control, treatment, models } = comparison;
  const named = (arm: ArmFile) => `${arm.file ? `\`${arm.file}\`, ` : ""}"${arm.title}"`;
  const compared = models.reduce((sum, model) => sum + model.cases.length, 0);
  const lines: string[] = [`# ${comparison.title}`, ""];
  lines.push(`The treatment (${named(treatment)}) against the control (${named(control)}): ${compared} ${compared === 1 ? "case" : "cases"} on ${models.map((model) => model.model).join(" and ") || "no model"}, with ${runsOf(control.runsPerCase)} of each case in the control and ${runsOf(treatment.runsPerCase)} in the treatment, and every run of both arms checked again with this build's facts.`, "");
  for (const [name, arm] of [["control", control], ["treatment", treatment]] as const) {
    const turned = (was: boolean) => arm.changed.filter((one) => one.was === was);
    const list = (was: boolean) => turned(was).map((one) => `${one.model}/${one.case} run ${one.run}`).join(", ");
    lines.push(`- The ${name}: ${arm.runs} runs. Checked again, ${arm.changed.length === 0 ? "no run changes its verdict" : [turned(false).length ? `${turned(false).length} that failed now pass (${list(false)})` : "", turned(true).length ? `${turned(true).length} that passed now fail (${list(true)})` : ""].filter(Boolean).join(", and ")}.${arm.unchecked ? ` ${arm.unchecked === 1 ? "1 question kept no answer and keeps the verdict it had" : `${arm.unchecked} questions kept no answer and keep the verdict they had`}.` : ""}${arm.leftOut.length ? ` Left out, cases that no longer exist: ${arm.leftOut.join(", ")}.` : ""}`);
  }
  lines.push("", "A verdict in words, from the passes of the two arms and their Fisher exact p (two-sided): **worse** or **better** when the rates differ and p is under 0.05, or when one arm passes no run of at least 3 and the other two thirds or more of at least 3; **rerun** when the rates differ, neither holds, and an arm has fewer than 12 runs; **varies** when they differ with 12 runs or more in both arms; **same** for equal rates. 3 runs can only raise a question.", "");
  lines.push("## Models", "");
  lines.push("| Model | Cases compared | Mean pass rate, control | Mean pass rate, treatment | Mean difference per case, in points (95% interval) | pass^3 estimated, control | pass^3 estimated, treatment | Worse | Better | Rerun | Varies | Same | No control | No treatment |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const hatWords = (hat: { mean: number | null; of: number }) => (hat.mean === null ? "none" : `${percent(hat.mean)} (${hat.of} ${hat.of === 1 ? "case" : "cases"})`);
  for (const model of models) {
    const { verdicts, difference } = model;
    lines.push(`| ${model.model} | ${model.cases.length} | ${model.cases.length ? percent(model.rate.control) : "none"} | ${model.cases.length ? percent(model.rate.treatment) : "none"} | ${model.cases.length ? `${points(difference.mean)} (${points(difference.low)} to ${points(difference.high)})` : "none"} | ${hatWords(model.passHat3.control)} | ${hatWords(model.passHat3.treatment)} | ${verdicts.worse} | ${verdicts.better} | ${verdicts.rerun} | ${verdicts.varies} | ${verdicts.same} | ${model.noControl.length} | ${model.noTreatment.length} |`);
  }
  lines.push("", "The mean difference is the treatment's pass rate less the control's, case by case, and its interval comes from resampling the cases 2,000 times. pass^3 is the chance that 3 runs in a row pass, estimated for each case of 3 runs or more from all its runs, so that arms of 3 and of 12 runs are read on one horizon.");
  for (const model of models) {
    lines.push("", `## ${model.model}`, "");
    const of = (verdict: Verdict) => model.cases.filter((one) => one.verdict === verdict);
    for (const verdict of ["worse", "better", "rerun", "varies"] as const) {
      if (of(verdict).length) lines.push(`- **${verdict[0]!.toUpperCase()}${verdict.slice(1)}**: ${of(verdict).map((one) => one.case).join(", ")}.`);
    }
    if (!model.cases.some((one) => one.verdict !== "same")) lines.push(model.cases.length ? "Every case compared has the same rate in both arms." : "No case is in both files.");
    if (model.cases.length) {
      lines.push("", "| Case | Control | Treatment | p | Verdict |", "| --- | --- | --- | --- | --- |");
      for (const one of model.cases) lines.push(`| ${one.case} | ${armWords(one.control)} | ${armWords(one.treatment)} | ${pOf(one.p)} | ${one.verdict} |`);
    }
    const rerun = of("rerun");
    if (rerun.length) {
      lines.push("", `### To rerun on ${model.model}`, "", `A case is rerun to ${RUNS_TO_JUDGE} runs in each arm before it is called worse or better:`, "");
      for (const one of rerun) lines.push(`- **${one.case}**: ${one.control.passes} of ${one.control.runs} against ${one.treatment.passes} of ${one.treatment.runs}. The control needs ${one.more!.control} more ${one.more!.control === 1 ? "run" : "runs"}, the treatment ${one.more!.treatment} more.`);
      const commands = [["The treatment, with its build", rerunCommands(model.model, rerun, "treatment", treatment.file)], ["The control, in a checkout of its build", rerunCommands(model.model, rerun, "control", control.file)]] as const;
      for (const [who, own] of commands) if (own.length) lines.push("", `${who}:`, "", "```bash", ...own, "```");
      lines.push("", "Each command adds its runs to the arm's results file (copy a file first to keep it as it is). Then compare the two files again.");
    }
    for (const [title, why, list] of [["No control", "only the treatment's file holds them, so nothing says whether they changed: a case with no control cannot be called a regression", model.noControl], ["No treatment", "only the control's file holds them", model.noTreatment]] as const) {
      if (!list.length) continue;
      lines.push("", `### ${title} on ${model.model}`, "", `Cases that are not compared: ${why}.`, "");
      for (const one of list) lines.push(`- **${one.case}**: ${armWords(one)}.`);
    }
    const { leads } = model;
    if (leads.control.of || leads.treatment.of) {
      const uneven = leads.questions.filter((one) => one.control.leads < one.control.of || one.treatment.leads < one.treatment.of);
      lines.push("", `### Answers that lead with their number on ${model.model}`, "", `Reported, and no gate: of the number facts that passed, those whose number is in the answer's first 3 non-empty lines. The control: ${leadsWords(leads.control)}. The treatment: ${leadsWords(leads.treatment)}.`);
      if (uneven.length) {
        lines.push("", "| Case | Question | Control | Treatment |", "| --- | --- | --- | --- |");
        for (const one of uneven) lines.push(`| ${one.case} | ${one.turn} | ${leadsWords(one.control)} | ${leadsWords(one.treatment)} |`);
      }
      const even = leads.questions.length - uneven.length;
      if (even) lines.push("", `${uneven.length ? `In the other ${even} ${even === 1 ? "question" : "questions"} with a number fact` : `In every question with a number fact (${even})`}, every answer of both arms leads with it.`);
    }
  }
  return `${lines.join("\n")}\n`;
}
