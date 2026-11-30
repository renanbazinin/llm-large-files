// The report of the evals: for each model and case, the pass rate over its runs and pass^k (every
// run passed), for a chat of several questions the pass rate of each question too (a chat passes
// only when every question does, so one hard question hides the others), with requests (mean and
// median), reads and whole reads, input tokens, the cached share, latency, the ceiling reached and
// the citations checked per answer; the release gates of the plan, figured for each model; the
// facts lost against the baseline, each confirmed or not; and the cases of a live run to rerun
// before judging (0.99.17, the live gate of gate.ts). Written as JSON (every run with its
// answers, for the next gate to compare with) and as Markdown. The arms of an A/B in one results
// file (0.99.16: units off, forced closing) are reported apart, never pooled (F51).
import type { EvalCase } from "../cases.js";
import { armOf, isControl, judgeLive, phase2Gates, RUNS_TO_JUDGE, type LiveJudgement, type LostFact } from "./gate.js";
import type { CaseRun, QuestionRun } from "./runner.js";
import { countCitations } from "./score.js";

/** A results file: what the runs were, and every run. */
export type Results = { title: string; notes: string[]; runs: CaseRun[] };

/** One model's one case over its runs. */
export type CaseSummary = {
  case: string;
  model: string;
  /** The arm of its runs (`armOf`): "" for a run that names none. */
  arm: string;
  language: "he" | "en";
  kinds: string[];
  runs: number;
  passes: number;
  /** Every run passed (pass^k for k runs). */
  passAll: boolean;
  /** Each question of the case, in order: the runs that hold it, and those of them where it passed. */
  turns: TurnRate[];
  questions: number;
  requestsPerQuestion: number;
  /** The median requests of a question, and the share of questions answered in one request. */
  medianRequests: number;
  oneRequestShare: number;
  /** read_document calls per question. */
  readsPerQuestion: number;
  inputTokensPerQuestion: number;
  /** Cached input tokens over input tokens, over all its questions. */
  cachedShare: number;
  /** The median time of a question. */
  medianMs: number;
  /** Questions whose ceiling was reached. */
  ceilingReached: number;
  /** Citations matched to a file and line, per answer; null for runs of 0.9.0, which had no checkCitations. */
  citationsPerAnswer: number | null;
  /** Answers with no citation recognized, of the answers; null for runs of 0.9.0, which had no checkCitations. */
  noCitationShare: number | null;
  /** Citations inside what the tools showed, of those checked; null while none is checked. */
  supportedShare: number | null;
  wholeReads: number;
  /**
   * Each fact that failed in some run: how many runs, and, of the last of them (`run`), the fact's
   * detail and that question's answer (`answerEnds`).
   */
  failed: Array<{ question: number; fact: string; runs: number; run: number; detail?: string; excerpt?: string }>;
  errors: string[];
};

/** One question of a case over its runs: the runs that hold it, and those of them where it passed. */
export type TurnRate = { turn: number; passes: number; runs: number };

/** The pass rate of each question of one case over these runs, in the order of the questions. A question not asked did not pass. */
export function turnRates(runs: CaseRun[]): TurnRate[] {
  const rates = new Map<number, TurnRate>();
  for (const run of runs) {
    for (const question of run.questions) {
      const rate = rates.get(question.turn) ?? { turn: question.turn, passes: 0, runs: 0 };
      rate.runs++;
      if (question.passed) rate.passes++;
      rates.set(question.turn, rate);
    }
  }
  return [...rates.values()].sort((left, right) => left.turn - right.turn);
}

/** The questions' rates as a row shows them: "3/3, 3/3, 0/3". */
export const byQuestion = (turns: TurnRate[]) => turns.map((rate) => `${rate.passes}/${rate.runs}`).join(", ");

/** A case's passes as its row shows them: "2 of 3", and for a chat of several questions "0 of 3 (by question: 3/3, 0/3)". */
export const passesOf = (passes: number, runs: number, turns: TurnRate[], mark = "") => `${passes} of ${runs}${mark}${turns.length > 1 ? ` (by question: ${byQuestion(turns)})` : ""}`;

/** A file's path as a command takes it: in quotes when it holds more than letters, digits, dots, dashes and slashes. */
const quoted = (file: string) => (/^[\w./-]+$/.test(file) ? file : `"${file}"`);

/** The `eval:live` command that runs these cases of a model `k` more times, added to a results file. */
export function liveCommand(input: { cases: string[]; model: string; k: number; results?: string; closeAfter?: number }): string {
  return `npm run eval:live -- --cases ${input.cases.join(",")} --models ${input.model} --k ${input.k}${input.closeAfter !== undefined ? ` --close-after ${input.closeAfter}` : ""} --results ${input.results ? quoted(input.results) : "<its results file>"}`;
}

/**
 * The two ends of an answer, for the report of a failed fact: the answer whole when it has at most
 * 400 characters, else its first 200 and its last 200, where a total given after its rows stands.
 * A run of an earlier version kept only the start of the answer (`excerpt`): its first 200.
 */
export function answerEnds(question: Pick<QuestionRun, "answer" | "excerpt">): string | undefined {
  const answer = question.answer?.trim();
  if (!answer) return question.excerpt ? `began: “${question.excerpt.slice(0, 200)}”` : undefined;
  return answer.length <= 400 ? `was: “${answer}”` : `began: “${answer.slice(0, 200)}” and ended: “${answer.slice(-200)}”`;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const mean = (values: number[]) => (values.length ? sum(values) / values.length : 0);
function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** read_document calls of a question (older results count them from its tools). */
const readsOf = (question: QuestionRun) => question.reads ?? question.tools.filter((tool) => tool === "read_document").length;

/** Citations inside what the tools showed, of those checked, over these questions; null while none is checked. */
function supportedOf(questions: QuestionRun[]): number | null {
  const checked = sum(questions.map((question) => question.citations?.checked ?? 0));
  return checked ? sum(questions.map((question) => question.citations?.supported ?? 0)) / checked : null;
}

/** The arms of these runs (`armOf`), in the order they first appear. */
const armsIn = (runs: CaseRun[]) => [...new Set(runs.map(armOf))];

/** The summaries of the runs, by model, then by arm in the order they appear, then in the order of the cases. */
export function summarize(runs: CaseRun[], order: string[] = []): CaseSummary[] {
  const groups = new Map<string, CaseRun[]>();
  for (const run of runs) {
    const key = `${run.model}\u0000${armOf(run)}\u0000${run.case}`;
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const position = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const arms = armsIn(runs);
  return [...groups.values()]
    .map((group): CaseSummary => {
      const first = group[0]!;
      const questions: QuestionRun[] = group.flatMap((run) => run.questions);
      const asked = questions.filter((question) => !question.error?.startsWith("not asked"));
      const checked = asked.filter((question) => question.citations !== null);
      const failed = new Map<string, CaseSummary["failed"][number]>();
      for (const run of group) {
        for (const question of run.questions) {
          for (const fact of question.facts) {
            if (fact.status !== "fail") continue;
            // The detail and the answer are those of this question in this run: the last one that failed.
            const ends = answerEnds(question);
            failed.set(`${question.turn}\u0000${fact.fact}`, {
              question: question.turn, fact: fact.fact, runs: (failed.get(`${question.turn}\u0000${fact.fact}`)?.runs ?? 0) + 1, run: run.run,
              ...(fact.detail ? { detail: fact.detail } : {}), ...(ends ? { excerpt: ends } : {}),
            });
          }
        }
      }
      const input = sum(asked.map((question) => question.inputTokens));
      return {
        case: first.case,
        model: first.model,
        arm: armOf(first),
        language: first.language,
        kinds: first.kinds,
        runs: group.length,
        passes: group.filter((run) => run.passed).length,
        passAll: group.every((run) => run.passed),
        turns: turnRates(group),
        questions: asked.length,
        requestsPerQuestion: mean(asked.map((question) => question.requests)),
        medianRequests: median(asked.map((question) => question.requests)),
        oneRequestShare: asked.length ? asked.filter((question) => question.requests === 1).length / asked.length : 0,
        readsPerQuestion: mean(asked.map(readsOf)),
        inputTokensPerQuestion: mean(asked.map((question) => question.inputTokens)),
        cachedShare: input ? sum(asked.map((question) => question.cachedInputTokens)) / input : 0,
        medianMs: median(asked.map((question) => question.ms)),
        ceilingReached: asked.filter((question) => question.ceilingReached).length,
        citationsPerAnswer: checked.length ? mean(checked.map((question) => question.citations!.checked)) : null,
        noCitationShare: checked.length ? checked.filter((question) => question.citations!.checked + question.citations!.unchecked === 0).length / checked.length : null,
        supportedShare: supportedOf(checked),
        wholeReads: sum(asked.map((question) => question.wholeReads)),
        failed: [...failed.values()].sort((left, right) => left.question - right.question),
        errors: [...new Set(questions.flatMap((question) => (question.error ? [question.error] : [])))],
      };
    })
    .sort((left, right) => left.model.localeCompare(right.model) || arms.indexOf(left.arm) - arms.indexOf(right.arm) || position(left.case) - position(right.case));
}

const count = (value: number) => Math.round(value).toLocaleString("en-US");
const percent = (value: number) => `${Math.round(value * 100)}%`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/** One gate of the plan: its figure for a model, the bar, and whether it is met. */
export type Gate = { name: string; figure: string; bar: string; met: boolean | null };

/**
 * What the report counts apart: a model's runs of one arm. `name` is the model, with the arm when
 * the results hold more than one ("gemini-x (units off: all)").
 */
type Group = { model: string; arm: string; name: string; runs: CaseRun[] };

/** The groups of these runs: by model, then by arm in the order they first appear (F51). */
function groupsOf(runs: CaseRun[]): Group[] {
  const arms = armsIn(runs);
  const several = arms.length > 1;
  const models = [...new Set(runs.map((run) => run.model))].sort((left, right) => left.localeCompare(right));
  return models.flatMap((model) =>
    arms.flatMap((arm) => {
      const own = runs.filter((run) => run.model === model && armOf(run) === arm);
      return own.length ? [{ model, arm, name: several && arm ? `${model} (${arm})` : model, runs: own }] : [];
    }),
  );
}

/** The questions of these runs that were asked. */
const askedIn = (runs: CaseRun[]) => runs.flatMap((run) => run.questions.filter((question) => !question.error?.startsWith("not asked")).map((question) => ({ run, question })));

/**
 * The release gates of the plan, figured over one model's runs: counts 100%; Hebrew lookups at
 * least 90%; Hebrew answers in Hebrew in every run; citations at least 90% supported and at most 10%
 * of answers with none; P1's inline tables (no-count questions in one request in at least 90% of
 * runs, count questions at most 3 requests at the median); no fact confirmed lost against the
 * baseline (a fact with no `confirmed` is confirmed when it is lost in every run: one lost in some
 * runs is counted, and fails nothing). A gate with nothing to figure yet (no citation checked) is
 * null. One line is reported and is no gate: of the number facts that passed, how many the answer
 * leads with (the number is in its first 3 non-empty lines).
 */
export function gatesOf(runs: CaseRun[], lost: Array<LostFact & { confirmed?: boolean }> = []): Gate[] {
  const share = (part: number, whole: number) => (whole ? part / whole : 0);
  const kinds = (run: CaseRun, ...wanted: string[]) => wanted.every((kind) => run.kinds.includes(kind as never));
  const counts = askedIn(runs.filter((run) => kinds(run, "count")));
  const hebrewLookups = askedIn(runs.filter((run) => run.language === "he" && kinds(run, "lookup")));
  const language = runs.flatMap((run) => run.questions.flatMap((question) => question.facts.filter((fact) => fact.fact === "answers in Hebrew")));
  const asked = askedIn(runs).map(({ question }) => question);
  const checked = asked.filter((question) => question.citations !== null);
  const supported = supportedOf(checked);
  const noCitation = checked.length ? share(checked.filter((question) => question.citations!.checked + question.citations!.unchecked === 0).length, checked.length) : null;
  const inlineNoCount = askedIn(runs.filter((run) => kinds(run, "inline-table") && !kinds(run, "count")));
  const inlineCount = askedIn(runs.filter((run) => kinds(run, "inline-table", "count")));
  const oneRequest = share(inlineNoCount.filter(({ question }) => question.requests === 1).length, inlineNoCount.length);
  const countMedian = median(inlineCount.map(({ question }) => question.requests));
  const passedShare = (list: Array<{ question: QuestionRun }>) => share(list.filter(({ question }) => question.passed).length, list.length);
  const confirmedLost = lost.filter((fact) => fact.confirmed ?? fact.runs === fact.of).length;
  // The number facts that passed say whether the answer leads with the number (`FactResult.leads`).
  const numbers = runs.flatMap((run) => run.questions.flatMap((question) => question.facts.filter((fact) => fact.status === "pass" && fact.leads !== undefined)));
  /** A share and its counts, or "none" when nothing is counted. */
  const shareOf = (part: number, whole: number) => (whole ? `${percent(share(part, whole))} (${part} of ${whole})` : "none");
  return [
    { name: "Count questions answered right", figure: shareOf(counts.filter(({ question }) => question.passed).length, counts.length), bar: "100%", met: counts.length ? passedShare(counts) === 1 : null },
    { name: "Hebrew lookups answered right", figure: shareOf(hebrewLookups.filter(({ question }) => question.passed).length, hebrewLookups.length), bar: "at least 90%", met: hebrewLookups.length ? passedShare(hebrewLookups) >= 0.9 : null },
    { name: "Hebrew questions answered in Hebrew", figure: language.length ? `${language.filter((fact) => fact.status === "pass").length} of ${language.length}` : "none", bar: "every run", met: language.length ? language.every((fact) => fact.status === "pass") : null },
    { name: "Citations inside what the tools showed", figure: supported === null ? "not checked yet" : percent(supported), bar: "at least 90%", met: supported === null ? null : supported >= 0.9 },
    { name: "Answers with no citation recognized", figure: noCitation === null ? "not checked yet" : percent(noCitation), bar: "at most 10%", met: noCitation === null ? null : noCitation <= 0.1 },
    { name: "Inline-table questions with no count, in one request", figure: shareOf(inlineNoCount.filter(({ question }) => question.requests === 1).length, inlineNoCount.length), bar: "at least 90%", met: inlineNoCount.length ? oneRequest >= 0.9 : null },
    { name: "Inline-table count questions, requests at the median", figure: inlineCount.length ? String(countMedian) : "none", bar: "at most 3", met: inlineCount.length ? countMedian <= 3 : null },
    { name: "Answers that lead with their number", figure: numbers.length ? `${numbers.filter((fact) => fact.leads).length} of ${numbers.length}` : "none", bar: "reported", met: null },
    { name: "Facts lost against the baseline", figure: lost.length ? `${lost.length} (${confirmedLost} confirmed)` : "0", bar: "none confirmed", met: confirmedLost === 0 },
  ];
}

/**
 * The report as Markdown. `cases` gives each case's place and the reason it fails on 0.9.0, when
 * known. `lost`: the facts lost against the baseline, when the runs were compared with one.
 * `against`: the baseline's runs, checked again, and the path of the results file for the commands
 * the report prints. With them each case is judged as the live gate judges it (`judgeLive`): a lost
 * fact is confirmed or not, and the cases to rerun before judging are listed with the command
 * that runs them. Without them a lost fact is confirmed when it is lost in every run.
 */
export function markdown(results: Results, cases: EvalCase[], lost?: LostFact[], against?: { baseline: CaseRun[]; resultsFile?: string }): string {
  const summaries = summarize(results.runs, cases.map((one) => one.id));
  const groups = groupsOf(results.runs);
  const summariesOf = (group: Group) => summaries.filter((one) => one.model === group.model && one.arm === group.arm);
  // Each case of each model and arm as the live gate judges it against the baseline.
  const judged = new Map<string, LiveJudgement>();
  const judgedKey = (model: string, arm: string, id: string) => [model, arm, id].join("\u0000");
  for (const group of against ? groups : []) {
    for (const id of new Set(group.runs.map((run) => run.case))) {
      const evalCase = cases.find((one) => one.id === id) ?? { id, language: "en" as const, kinds: [], turns: [] };
      judged.set(judgedKey(group.model, group.arm, id), judgeLive(evalCase, group.runs.filter((run) => run.case === id), against!.baseline.filter((run) => run.model === group.model && run.case === id)));
    }
  }
  const regression = (fact: LostFact) => judged.get(judgedKey(fact.model, fact.arm ?? "", fact.case))?.label === "regression";
  const lostOf = (group: Group) => (lost ?? []).filter((fact) => fact.model === group.model && (fact.arm ?? "") === group.arm).map((fact) => ({ ...fact, confirmed: fact.runs === fact.of || regression(fact) }));
  const nameOf = (model: string, arm = "") => groups.find((group) => group.model === model && group.arm === arm)?.name ?? model;
  const lines: string[] = [`# ${results.title}`, "", ...results.notes.map((note) => `${note}`), ""];
  // The prompt units a results file of 0.99.16 or 0.99.17 says a run had turned off: one line per set, so that arms do not mix unseen.
  const arms = new Map<string, number>();
  for (const run of results.runs) if (run.unitsOff) arms.set(run.unitsOff.join(", ") || "none", (arms.get(run.unitsOff.join(", ") || "none") ?? 0) + 1);
  if ([...arms.keys()].some((key) => key !== "none")) lines.push(`Prompt units off: ${[...arms].map(([key, runs]) => `${key} (${runs} ${runs === 1 ? "run" : "runs"})`).join("; ")}.`, "");
  lines.push("## Totals", "");
  lines.push("| Model | Runs of each case | Cases passed in every run | Questions | Requests | Requests per question (median) | Input tokens | Cached share | Median latency of a question | Ceiling reached | Citations checked per answer |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const group of groups) {
    const own = summariesOf(group);
    const runs = group.runs;
    const questions = askedIn(runs).map(({ question }) => question);
    const input = sum(questions.map((question) => question.inputTokens));
    const checked = questions.filter((question) => question.citations !== null);
    const k = [...new Set(own.map((one) => one.runs))].join(", ");
    lines.push(`| ${group.name} | ${k} | ${own.filter((one) => one.passAll).length} of ${own.length} | ${questions.length} | ${count(sum(questions.map((question) => question.requests)))} | ${median(questions.map((question) => question.requests))} | ${count(input)} | ${percent(input ? sum(questions.map((question) => question.cachedInputTokens)) / input : 0)} | ${seconds(median(questions.map((question) => question.ms)))} | ${questions.filter((question) => question.ceilingReached).length} | ${checked.length ? mean(checked.map((question) => question.citations!.checked)).toFixed(1) : "not checked yet"} |`);
  }
  lines.push("", "## Gates", "", "The gates of the plan, figured for each model (and each arm, when the results hold several). A gate with nothing to figure yet says so.", "");
  lines.push(`| Gate | Bar | ${groups.map((group) => group.name).join(" | ")} |`);
  lines.push(`| --- | --- | ${groups.map(() => "---").join(" | ")} |`);
  const gates = groups.map((group) => gatesOf(group.runs, lostOf(group)));
  for (const [index, gate] of (gates[0] ?? []).entries()) {
    if (gate.name === "Facts lost against the baseline" && !lost) continue;
    lines.push(`| ${gate.name} | ${gate.bar} | ${gates.map((own) => `${own[index]!.figure}${own[index]!.met === false ? " ✗" : ""}`).join(" | ")} |`);
  }
  if (lost?.length) {
    lines.push("", "### Facts lost against the baseline", "", "Each fact that held in every run of the baseline and failed in a run now. A fact is confirmed lost when it failed in every run, or when its case is a regression against the baseline; one lost in some runs and not all fails nothing.", "");
    for (const fact of lost) {
      const state = fact.runs === fact.of ? "Confirmed: lost in every run." : regression(fact) ? "Confirmed: the case is a regression against the baseline." : "Not confirmed: lost in some runs, not all.";
      lines.push(`- **${nameOf(fact.model, fact.arm)}/${fact.case}**, question ${fact.question}: ${cell(fact.fact)}, in ${fact.runs} of ${fact.of} runs${fact.detail ? ` (${cell(fact.detail)})` : ""}. ${state}`);
    }
  }
  // The cases the live gate does not fail, where more runs can help: a question, with the command that answers it.
  const doubtful = groups.flatMap((group) => summariesOf(group).flatMap((one) => {
    const own = judged.get(judgedKey(group.model, group.arm, one.case));
    return own?.rerun ? [{ group, one, own }] : [];
  }));
  if (doubtful.length) {
    lines.push("", "### To rerun before judging", "", `No failure of the gate: a case with fewer than ${RUNS_TO_JUDGE} runs whose pass rate is lower than the baseline's (or that failed some runs, when the baseline has no run of it), and that is no regression by the rule of the compare; and a case that has its ${RUNS_TO_JUDGE} runs and a pass rate lower by 50 points or more than a baseline of fewer than ${RUNS_TO_JUDGE} runs. A few runs can only raise the question. Run each to ${RUNS_TO_JUDGE} runs, and the baseline's build to ${RUNS_TO_JUDGE} runs of the same cases, before calling one a regression:`, "");
    for (const { group, one, own } of doubtful) lines.push(`- **${group.name}/${one.case}**: ${passesOf(one.passes, one.runs, one.turns)} runs passed, ${own.baseline ? `against ${own.baseline.passes} of ${own.baseline.runs} in the baseline` : "and the baseline has no run of the case"}${own.baselineLacks ? `. This build has its ${RUNS_TO_JUDGE} runs: the baseline's build lacks ${own.baselineLacks}` : ""}.`);
    const commands: string[] = [];
    for (const group of groups) {
      const lacking = new Map<number, string[]>();
      // A case that has its runs gets no command here: its question is the baseline's build's to answer.
      for (const entry of doubtful) if (entry.group === group && entry.one.runs < RUNS_TO_JUDGE) lacking.set(RUNS_TO_JUDGE - entry.one.runs, [...(lacking.get(RUNS_TO_JUDGE - entry.one.runs) ?? []), entry.one.case]);
      const closeAfter = group.runs[0]!.closeAfter;
      for (const [more, ids] of [...lacking].sort(([left], [right]) => left - right)) commands.push(liveCommand({ cases: ids, model: group.model, k: more, ...(against?.resultsFile ? { results: against.resultsFile } : {}), ...(closeAfter !== undefined ? { closeAfter } : {}) }));
    }
    if (commands.length) lines.push("", "```bash", ...commands, "```");
    lines.push("", `${commands.length ? "Each command adds its runs to the results file. " : ""}The baseline's runs come from a checkout of its build, into a results file of its own; then \`npm run eval:compare -- --control <the baseline's runs> --treatment <these runs>\` checks both with one checker and labels each difference.`);
  }
  for (const group of groups) {
    lines.push("", `## ${group.name}`, "");
    lines.push("| Case | Language | Kinds | Passed | Requests per question (mean, median) | Answered in one request | Reads per question | Whole reads | Input tokens per question | Cached share | Median latency | Ceiling reached | Citations per answer | Answers with no citation |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const one of summariesOf(group)) {
      lines.push(`| ${one.case} | ${one.language} | ${one.kinds.join(", ")} | ${passesOf(one.passes, one.runs, one.turns, one.passAll ? "" : " ✗")} | ${one.requestsPerQuestion.toFixed(1)}, ${one.medianRequests} | ${percent(one.oneRequestShare)} | ${one.readsPerQuestion.toFixed(1)} | ${one.wholeReads} | ${count(one.inputTokensPerQuestion)} | ${percent(one.cachedShare)} | ${seconds(one.medianMs)} | ${one.ceilingReached} | ${one.citationsPerAnswer === null ? "not checked yet" : one.citationsPerAnswer.toFixed(1)} | ${one.noCitationShare === null ? "not checked yet" : percent(one.noCitationShare)} |`);
    }
    const failing = summariesOf(group).filter((summary) => summary.failed.length || summary.errors.length);
    if (failing.length) {
      lines.push("", `### What failed on ${group.name}`, "");
      for (const one of failing) {
        for (const fact of one.failed) {
          lines.push(`- **${one.case}**, question ${fact.question}: ${cell(fact.fact)}, in ${fact.runs} of ${one.runs} runs${fact.detail ? ` (${one.runs > 1 ? `run ${fact.run}: ` : ""}${cell(fact.detail)})` : ""}.${fact.excerpt ? ` The answer to question ${fact.question} in run ${fact.run} ${cell(fact.excerpt)}` : ""}`);
        }
        for (const error of one.errors) lines.push(`- **${one.case}**: ${cell(error)}`);
      }
    }
  }
  lines.push(...citationSections(results.runs, groups));
  const known = cases.filter((one) => one.failsOn090);
  if (known.length) {
    lines.push("", "## Why cases fail on 0.9.0", "");
    for (const one of known) lines.push(`- **${one.id}**: ${one.failsOn090}`);
  }
  const knownOnModel = cases.filter((one) => one.failsOn && Object.keys(one.failsOn).length);
  if (knownOnModel.length) {
    lines.push("", "## Known to fail on a model", "");
    for (const one of knownOnModel) for (const [model, why] of Object.entries(one.failsOn!)) lines.push(`- **${one.id}** on ${model}: ${why}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The sections of 0.99.16's citation scoring (CIT-16), when some run has it: per model, where the
 * citations went and the coverage; the facts on what the model wrote that fail (rows and claims,
 * reported apart from the gate); the facts whose verdict differs on the answer kept with its
 * citations (one release); and the phase-2 gates against the control arm when the results hold one:
 * each other arm against the control of its own forced-closing setting, every unit on first (F51).
 */
function citationSections(runs: CaseRun[], groups: Group[]): string[] {
  const lines: string[] = [];
  const scored = runs.some((run) => run.questions.some((question) => question.score));
  if (scored) {
    lines.push("", "## Citations", "", "Every citation the model wrote: each chip by its status, and each left in the text. A right chip covers a place a fact names; a wrong one opens a row a `rows` fact does not allow. Counted over every run.", "");
    lines.push("| Model | Answers | Citing | With a valid chip | Harmful line talk | Wrong workbook rows | Chips | Right | Wrong | Ambiguous | Unresolved | Left in text | Removed but needed | Coverage |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const group of groups) {
      const counts = countCitations(askedIn(group.runs).map(({ question }) => question.score));
      lines.push(`| ${group.name} | ${counts.answers} | ${counts.citing} | ${counts.validChip} | ${counts.harmful} | ${counts.wrongWorkbookRows} | ${counts.chips} | ${counts.right} | ${counts.wrong} | ${counts.ambiguous} | ${counts.unresolved} | ${counts.leftInText} | ${counts.removedButNeeded} | ${counts.coverage.withChip} of ${counts.coverage.sentences} |`);
    }
  }
  const believed = askedIn(runs).filter(({ question }) => question.modelPassed === false);
  if (believed.length) {
    lines.push("", "## Facts on what the model wrote", "", "Rows and claims checked on `modelText`, which goes back as history: apart from the gate.", "");
    for (const { run, question } of believed) {
      const failed = (question.modelFacts ?? []).filter((fact) => fact.status === "fail" && /^(names only|does not claim)/.test(fact.fact));
      for (const fact of failed) lines.push(`- **${run.model}/${run.case}** run ${run.run}, question ${question.turn}: ${cell(fact.fact)}${fact.detail ? ` (${cell(fact.detail)})` : ""}.`);
    }
  }
  const differ = askedIn(runs).flatMap(({ run, question }) => (question.modelFacts ?? []).flatMap((fact, index) => (question.facts[index] && question.facts[index]!.status !== fact.status ? [{ run, question, fact, shown: question.facts[index]! }] : [])));
  if (differ.length) {
    lines.push("", "## Facts kept with citations", "", "Facts whose verdict on the answer with its citations (`modelText`, the keep mode) differs from the one on the text shown. Reported for one release (decision 84).", "");
    for (const { run, question, fact, shown } of differ) lines.push(`- **${run.model}/${run.case}** run ${run.run}, question ${question.turn}: ${cell(fact.fact)}: ${shown.status} shown, ${fact.status} kept.`);
  }
  // Each arm with units on, against the control (every unit off) of its model and forced closing.
  const closingOf = (group: Group) => group.runs[0]!.closeAfter;
  const pairs = groups.flatMap((group) => {
    if (group.runs[0]!.unitsOff === undefined || isControl(group.runs[0]!)) return [];
    const control = groups.find((other) => other.model === group.model && isControl(other.runs[0]!) && closingOf(other) === closingOf(group));
    return control ? [{ control, treatment: group }] : [];
  });
  const allOn = (group: Group) => (group.runs[0]!.unitsOff!.length === 0 ? 0 : 1);
  pairs.sort((left, right) => groups.indexOf(left.control) - groups.indexOf(right.control) || allOn(left.treatment) - allOn(right.treatment) || groups.indexOf(left.treatment) - groups.indexOf(right.treatment));
  if (pairs.length) {
    lines.push("", "## Phase 2 gates against the control arm", "", "Counts per model and arm over every run of the arm (decision 86): the control arm has every unit off, and each arm is compared with the control of its own forced-closing setting.", "");
    lines.push("| Model | Gate | Control | Treatment | Bar | Met |", "| --- | --- | --- | --- | --- | --- |");
    for (const { control, treatment } of pairs) {
      for (const gate of phase2Gates(control.runs, treatment.runs)) {
        lines.push(`| ${treatment.name} | ${gate.name} | ${cell(gate.control)} | ${cell(gate.treatment)} | ${gate.bar} | ${gate.met === null ? "—" : gate.met ? "yes" : "no ✗"} |`);
      }
    }
  }
  return lines;
}
