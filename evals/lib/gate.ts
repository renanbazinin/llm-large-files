// The gate of a live or recorded run of the evals: what fails it, and the facts lost against a
// baseline (evals/baseline/0.9.0.json). A replay has its own checks (runner.ts): a request that
// changed, a fact that held when recorded.
import type { EvalCase } from "../cases.js";
import type { CaseRun } from "./runner.js";
import { countCitations } from "./score.js";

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

/**
 * Why the runs of one case on one model fail the gate, or nothing: a question that ended with an
 * error or was not asked; pass^k missed by a case not known to fail on 0.9.0 (`failsOn090`), nor on
 * the runs' model (`failsOn`, 0.99.13); a fact lost against the baseline.
 */
export function gateProblems(evalCase: EvalCase, runs: CaseRun[], baseline: CaseRun[] = []): string[] {
  const problems: string[] = [];
  for (const run of runs) {
    for (const question of run.questions) {
      if (question.error) problems.push(`run ${run.run}, question ${question.turn}: ${question.error}`);
    }
  }
  const passed = runs.filter((run) => run.passed).length;
  const knownToFail = evalCase.failsOn090 !== undefined || (runs.length > 0 && runs.every((run) => evalCase.failsOn !== undefined && Object.hasOwn(evalCase.failsOn, run.model)));
  if (passed < runs.length && !knownToFail) {
    const failed = [...new Set(runs.flatMap((run) => run.questions.flatMap((question) => question.facts.filter((fact) => fact.status === "fail").map((fact) => `question ${question.turn}: ${fact.fact}`))))];
    problems.push(`pass^${runs.length} missed: ${passed} of ${runs.length} runs passed${failed.length ? ` (failed: ${failed.join("; ")})` : ""}.`);
  }
  for (const fact of lostFacts(baseline, runs)) {
    problems.push(`lost against the baseline: question ${fact.question}, "${fact.fact}" held in every baseline run and failed in ${fact.runs} of ${fact.of}${fact.detail ? ` (${fact.detail})` : ""}.`);
  }
  return problems;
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
