// The gates of a recorded run and of a live run of the evals: what fails each, and the facts lost
// against a baseline (evals/baseline/0.99.15.json). A recording is one run, and is recorded again
// when it fails: its gate (`gateProblems`) fails on any failed fact. A live run is a few runs of a
// model that answers a little differently each time: since 0.99.17 its gate (`judgeLive`) fails
// only what a few runs can show (an error, a case that passes no run, a regression against the
// baseline by the rule of the compare, a baseline fact lost in every run), and asks for a rerun
// only where more runs can help. Until then one miss in three failed it, and a case that had not
// changed could fail. A replay has its own checks (runner.ts): a request that changed, a fact that
// held when recorded, a `failsOn` entry that is stale.
import type { EvalCase } from "../cases.js";
import type { CaseRun } from "./runner.js";
import { countCitations } from "./score.js";

/** The runs of a case each arm needs before a drop of 50 points is called a regression: a doubtful case is rerun to them. */
export const RUNS_TO_JUDGE = 12;

/** The passes of one case over its runs. */
export type Counts = { passes: number; runs: number };

/** What a difference of pass rates is called. */
export type Label = "regression" | "improvement" | "differs";

/**
 * The one rule of the compare (compare.ts) and of the live gate (`judgeLive`): how a case's passes
 * in the treatment (or in a live run) stand against the control's (or the baseline's).
 * - "regression": both have at least 3 runs, the control passed every run and the treatment none;
 *   or both have at least 12 runs and the treatment's pass rate is lower by 50 percentage points
 *   or more (2 of 12 against 12 of 12).
 * - "improvement": the mirror of each.
 * - "differs": any other difference of pass rates. Nothing is judged.
 * Equal pass rates have no label.
 */
export function labelOf(control: Counts, treatment: Counts): Label | undefined {
  // The treatment's rate less the control's, times the runs of both: a whole number.
  const gap = treatment.passes * control.runs - control.passes * treatment.runs;
  if (gap === 0) return undefined;
  const [higher, lower] = gap < 0 ? [control, treatment] : [treatment, control];
  const least = Math.min(control.runs, treatment.runs);
  const plain = (least >= 3 && higher.passes === higher.runs && lower.passes === 0) || (least >= RUNS_TO_JUDGE && Math.abs(gap) * 2 >= control.runs * treatment.runs);
  return plain ? (gap < 0 ? "regression" : "improvement") : "differs";
}

/**
 * A fact that held in every baseline run of its model and case, and failed in a run now. `arm`: the
 * run's arm (`armOf`) when it has one.
 */
export type LostFact = { model: string; case: string; question: number; fact: string; runs: number; of: number; detail?: string; arm?: string };

const keyOf = (model: string, id: string, question: number, fact: string) => [model, id, question, fact].join("\u0000");

// A results file of the live A/B of 0.99.16 or 0.99.17 says in each run which prompt units that
// version had turned off (`CaseRun.unitsOff`). This build has no such switches and writes none: the
// names are kept here only to tell the arms of such a file apart.
const NAMED_BY_0_99_16 = ["u1", "u2", "u3", "u4", "u6", "u7"];
const ADDED_BY_0_99_17 = ["u8", "u9", "u10", "u11", "u12", "u13"];

/**
 * A run of the control arm of such a file: everything off. A run of 0.99.16 names only its own
 * six; one of 0.99.17 is the control when it has the six that version added off too.
 */
export const isControl = (run: CaseRun) => {
  if (run.unitsOff === undefined || !NAMED_BY_0_99_16.every((unit) => run.unitsOff!.includes(unit))) return false;
  const named = ADDED_BY_0_99_17.filter((unit) => run.unitsOff!.includes(unit));
  return named.length === 0 || named.length === ADDED_BY_0_99_17.length;
};

/**
 * The arm of a run in an A/B (0.99.16, F51), in words: what a results file of 0.99.16 or 0.99.17
 * says it turned off ("units off: all", "units off: u3") and its forced closing ("close after 1");
 * "" for a run that says neither (any run of this build without a forced closing). One results file
 * may hold several arms: they are never pooled.
 */
export function armOf(run: CaseRun): string {
  const parts: string[] = [];
  const off = run.unitsOff ?? [];
  if (off.length) parts.push(`units off: ${isControl(run) ? "all" : [...off].sort().join(", ")}`);
  if (run.closeAfter !== undefined) parts.push(`close after ${run.closeAfter}`);
  return parts.join("; ");
}

/**
 * The facts lost against a baseline: each fact, by its words, that held in every baseline run of
 * its model and case where it was checked, and fails in some run now. A fact the baseline does not
 * have (a new one, or one whose words changed) is not compared.
 */
export function lostFacts(baseline: CaseRun[], now: CaseRun[]): LostFact[] {
  const held = new Map<string, boolean>();
  for (const run of baseline) {
    for (const question of run.questions) {
      for (const fact of question.facts) {
        if (fact.status === "not checked yet") continue;
        const key = keyOf(run.model, run.case, question.turn, fact.fact);
        held.set(key, (held.get(key) ?? true) && fact.status === "pass");
      }
    }
  }
  // Each arm of the runs now is compared on its own (F51): its runs are the "of".
  const runKey = (run: CaseRun) => [run.model, armOf(run), run.case].join("\u0000");
  const runsOf = new Map<string, number>();
  for (const run of now) runsOf.set(runKey(run), (runsOf.get(runKey(run)) ?? 0) + 1);
  const lost = new Map<string, LostFact>();
  for (const run of now) {
    const arm = armOf(run);
    for (const question of run.questions) {
      for (const fact of question.facts) {
        const key = keyOf(run.model, run.case, question.turn, fact.fact);
        if (fact.status !== "fail" || held.get(key) !== true) continue;
        const armKey = `${arm}\u0000${key}`;
        const entry = lost.get(armKey) ?? { model: run.model, case: run.case, question: question.turn, fact: fact.fact, runs: 0, of: runsOf.get(runKey(run)) ?? 0, ...(arm ? { arm } : {}) };
        entry.runs++;
        if (fact.detail) entry.detail = fact.detail;
        lost.set(armKey, entry);
      }
    }
  }
  return [...lost.values()];
}

/** The questions of these runs that ended with an error or were not asked, as the gates list them. */
const errorsOf = (runs: CaseRun[]) => runs.flatMap((run) => run.questions.flatMap((question) => (question.error ? [`run ${run.run}, question ${question.turn}: ${question.error}`] : [])));

/** The facts that failed in some of these runs, each once: " (failed: question 1: number 18)", or nothing. */
function failedIn(runs: CaseRun[]): string {
  const failed = [...new Set(runs.flatMap((run) => run.questions.flatMap((question) => question.facts.filter((fact) => fact.status === "fail").map((fact) => `question ${question.turn}: ${fact.fact}`))))];
  return failed.length ? ` (failed: ${failed.join("; ")})` : "";
}

/**
 * A case known to fail on the model of every one of these runs (`failsOn`, 0.99.13). `failsOn090`
 * is not read here: it says why a case fails on 0.9.0, and excuses nothing of this build.
 */
const knownToFail = (evalCase: EvalCase, runs: CaseRun[]) => runs.length > 0 && runs.every((run) => evalCase.failsOn !== undefined && Object.hasOwn(evalCase.failsOn, run.model));

const lostWords = (fact: LostFact) => `question ${fact.question}, "${fact.fact}" held in every baseline run and failed in ${fact.runs} of ${fact.of}${fact.detail ? ` (${fact.detail})` : ""}.`;

/**
 * The gate of a recording. Why the runs of one case on one model fail it, or nothing: a question
 * that ended with an error or was not asked; pass^k missed by a case not known to fail on the
 * runs' model (`failsOn`, 0.99.13); a fact lost against the baseline. A recording is one run, so
 * any failed fact fails it, and it is recorded again. Until 0.99.17 this was the gate of a live
 * run too (`judgeLive` now).
 */
export function gateProblems(evalCase: EvalCase, runs: CaseRun[], baseline: CaseRun[] = []): string[] {
  const problems = errorsOf(runs);
  const passed = runs.filter((run) => run.passed).length;
  if (passed < runs.length && !knownToFail(evalCase, runs)) problems.push(`pass^${runs.length} missed: ${passed} of ${runs.length} runs passed${failedIn(runs)}.`);
  for (const fact of lostFacts(baseline, runs)) problems.push(`lost against the baseline: ${lostWords(fact)}`);
  return problems;
}

/** What the live gate says of the runs of one case on one model (and one arm). */
export type LiveJudgement = {
  /** The passes of the runs, and of the baseline's runs of the case on the model when it has some. */
  now: Counts;
  baseline?: Counts;
  /** The runs against the baseline's by the rule of the compare (`labelOf`), when the baseline has runs and the pass rates differ. */
  label?: Label;
  /** The case is known to fail on the model (`failsOn`). */
  known: boolean;
  /** Why the runs fail the gate, or nothing. */
  failures: string[];
  /** Set when more runs can help: the passes that raise the question, in words. */
  rerun?: string;
  /** With `rerun`, when the case has its 12 runs: the runs the baseline's build lacks to have 12 too. */
  baselineLacks?: number;
};

/**
 * The gate of a live run (0.99.17), for the runs of one case on one model against the baseline's
 * runs of the same case and model. A failure:
 * - a question that ended with an error or was not asked;
 * - no run passed, and the case is not known to fail on the model (`failsOn`);
 * - a regression against the baseline by the rule of the compare (`labelOf`);
 * - a baseline fact lost in every run, or in a case that is a regression.
 * A rerun is asked for only when one can help: the gate does not fail the case, the case is not
 * known to fail on the model, it has fewer than 12 runs, and its pass rate is lower than the
 * baseline's (or it failed some runs and the baseline has no run of it). A case that has its 12
 * runs is still listed when its pass rate is lower than the baseline's by 50 points or more and
 * the baseline has fewer than 12 runs (6 of 12 against 3 of 3): the rule of the compare cannot
 * call that a regression, and it is the baseline's build that lacks runs (`baselineLacks`). Any
 * other case that has its 12 runs, and one whose runs equal the baseline's or are better, is not
 * listed. 3 runs can only raise a question. A `failsOn` entry that is stale is found by the replay
 * and the recheck, on the recorded answer, as before.
 */
export function judgeLive(evalCase: EvalCase, runs: CaseRun[], baseline: CaseRun[] = []): LiveJudgement {
  const counts = (list: CaseRun[]): Counts => ({ passes: list.filter((run) => run.passed).length, runs: list.length });
  const now = counts(runs);
  const before = baseline.length ? counts(baseline) : undefined;
  const label = before && runs.length ? labelOf(before, now) : undefined;
  const regression = label === "regression";
  const known = knownToFail(evalCase, runs);
  const beside = before ? `against ${before.passes} of ${before.runs} in the baseline` : "and the baseline has no run of the case";
  const failures = errorsOf(runs);
  if (runs.length > 0 && now.passes === 0 && !known) failures.push(`no run passed: 0 of ${now.runs}${failedIn(runs)}.`);
  if (regression) failures.push(`a regression: ${now.passes} of ${now.runs} runs passed, ${beside}.`);
  for (const fact of lostFacts(baseline, runs)) if (regression || fact.runs === fact.of) failures.push(`lost against the baseline: ${lostWords(fact)}`);
  const lower = before ? now.passes * before.runs < before.passes * now.runs : now.passes < now.runs;
  // The case has its 12 runs and a drop of 50 points, and the baseline too few runs to confirm it.
  const lacks = before && now.runs >= RUNS_TO_JUDGE && before.runs < RUNS_TO_JUDGE && (before.passes * now.runs - now.passes * before.runs) * 2 >= before.runs * now.runs ? RUNS_TO_JUDGE - before.runs : 0;
  const rerun = failures.length === 0 && !known && lower && (now.runs < RUNS_TO_JUDGE || lacks > 0);
  const words = `${now.passes} of ${now.runs} runs passed${failedIn(runs)}, ${beside}`;
  return {
    now,
    ...(before ? { baseline: before } : {}),
    ...(label ? { label } : {}),
    known,
    failures,
    ...(rerun ? { rerun: lacks ? `${words}: lower by 50 points or more, and the baseline's build lacks ${lacks} runs to confirm it.` : `${words}.` } : {}),
    ...(rerun && lacks ? { baselineLacks: lacks } : {}),
  };
}

/**
 * The runs the live gate judges for one case of one model: the new ones, after those the results
 * file already held of the same model, case and arm (`--results` adds runs to a file). The report
 * is written from the same runs, so the run's exit status and its report say the same thing.
 */
export function withEarlier(earlier: CaseRun[], now: CaseRun[]): CaseRun[] {
  const first = now[0];
  return first ? [...earlier.filter((run) => run.model === first.model && run.case === first.case && armOf(run) === armOf(first)), ...now] : [];
}

/** One gate of phase 2 against the control arm, for one model (decision 86, D30): counts over every run, never a percentage. */
export type Phase2Gate = { name: string; control: string; treatment: string; bar: string; met: boolean | null };

/**
 * The phase-2 gates of one model's runs against the control arm's (decision 86, D30), counted over
 * every run of every case: at most 2 fewer answers with a valid chip than the control; answers with
 * harmful line talk at most half of the control's, rounded up (3 allows 2); no wrong workbook row;
 * unresolved chips at most 2% of the chips, ambiguous ones and citations left in the text reported
 * apart; pass^k kept by every case the control passed in every run, and the other cases' passes
 * summed at least the control's minus 1. A run with no citation score (before 0.99.16) is not
 * counted in the citation gates.
 */
export function phase2Gates(control: CaseRun[], treatment: CaseRun[]): Phase2Gate[] {
  const scores = (runs: CaseRun[]) => countCitations(runs.flatMap((run) => run.questions.filter((question) => !question.error).map((question) => question.score)));
  const before = scores(control);
  const after = scores(treatment);
  const scored = before.answers > 0 && after.answers > 0;
  const harmfulBar = Math.ceil(before.harmful / 2);
  const byCase = (runs: CaseRun[]) => {
    const out = new Map<string, { runs: number; passes: number }>();
    for (const run of runs) {
      const entry = out.get(run.case) ?? { runs: 0, passes: 0 };
      entry.runs++;
      if (run.passed) entry.passes++;
      out.set(run.case, entry);
    }
    return out;
  };
  const controlCases = byCase(control);
  const treatmentCases = byCase(treatment);
  const shared = [...controlCases.keys()].filter((id) => treatmentCases.has(id));
  const stable = shared.filter((id) => controlCases.get(id)!.passes === controlCases.get(id)!.runs);
  const stableLost = stable.filter((id) => treatmentCases.get(id)!.passes < treatmentCases.get(id)!.runs);
  const others = shared.filter((id) => !stable.includes(id));
  const sumOf = (cases: Map<string, { passes: number }>) => others.reduce((sum, id) => sum + cases.get(id)!.passes, 0);
  const share = (part: number, whole: number) => (whole ? `${part} of ${whole} (${((part / whole) * 100).toFixed(1)}%)` : "none");
  return [
    { name: "Answers with a valid chip, of the answers that cite", control: `${before.validChip} of ${before.citing}`, treatment: `${after.validChip} of ${after.citing}`, bar: `at least ${Math.max(0, before.validChip - 2)} (the control's less 2)`, met: scored ? after.validChip >= before.validChip - 2 : null },
    { name: "Answers with harmful line talk", control: String(before.harmful), treatment: String(after.harmful), bar: `at most ${harmfulBar} (half the control's, rounded up)`, met: scored ? after.harmful <= harmfulBar : null },
    { name: "Wrong workbook rows (text and chips)", control: String(before.wrongWorkbookRows), treatment: String(after.wrongWorkbookRows), bar: "0", met: scored ? after.wrongWorkbookRows === 0 : null },
    { name: "Unresolved chips", control: share(before.unresolved, before.chips), treatment: share(after.unresolved, after.chips), bar: "at most 2% of the chips", met: scored ? after.unresolved <= after.chips * 0.02 : null },
    { name: "Ambiguous chips (reported)", control: String(before.ambiguous), treatment: String(after.ambiguous), bar: "reported", met: null },
    { name: "Citations left in the text (reported)", control: String(before.leftInText), treatment: String(after.leftInText), bar: "reported", met: null },
    { name: "Facts the hider took out of the text (reported)", control: String(before.removedButNeeded), treatment: String(after.removedButNeeded), bar: "reported", met: null },
    { name: "Fact sentences with a chip (coverage)", control: share(before.coverage.withChip, before.coverage.sentences), treatment: share(after.coverage.withChip, after.coverage.sentences), bar: "at least the control's less 5 points", met: scored && before.coverage.sentences && after.coverage.sentences ? after.coverage.withChip / after.coverage.sentences >= before.coverage.withChip / before.coverage.sentences - 0.05 : null },
    { name: "Stable cases that lose pass^k", control: `${stable.length} stable`, treatment: stableLost.length ? stableLost.join(", ") : "none", bar: "none", met: shared.length ? stableLost.length === 0 : null },
    { name: "Passes of the other cases, summed", control: String(sumOf(controlCases)), treatment: String(sumOf(treatmentCases)), bar: `at least ${Math.max(0, sumOf(controlCases) - 1)} (the control's less 1)`, met: others.length ? sumOf(treatmentCases) >= sumOf(controlCases) - 1 : null },
  ];
}
