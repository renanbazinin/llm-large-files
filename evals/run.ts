// The evals, run by Vitest with vitest.evals.config.ts (npm run eval:replay, eval:record, eval:live,
// eval:recheck; evals/cli.mjs sets these variables from its options):
//
//   EVAL_MODE        "replay" (the default): every case from evals/cassettes, without the network
//                    or a key. A request that changed fails with "prompt changed: re-record", a
//                    fact that held when recorded must hold again, and a case of kind "whole-read"
//                    must have made a whole read when recorded.
//                    "record": each case once against the Gemini API, written to its cassette.
//                    "live": each case EVAL_K times (3 by default) against the Gemini API: a case
//                    passes only when every run passes (pass^k).
//                    Record and live fail a case when a question ends with an error or is not
//                    asked, when a case not known to fail on 0.9.0 (`failsOn090`) misses pass^k, or
//                    when a fact that held in every run of the baseline fails now.
//                    "recheck": a replay that writes each case's facts, checked again on the
//                    recorded answers, to its case.json: after a fact changed, with no request
//                    changed. It needs no key.
//                    "report": no run; the report of EVAL_RESULTS written again (with EVAL_TITLE and
//                    EVAL_NOTES_FILE, a Markdown file put under the title, when given).
//   EVAL_K           Runs of each case in live mode.
//   EVAL_MODELS      Comma-separated Gemini models. Defaults to gemini-3.5-flash-lite and
//                    gemini-3.8-flash; in a replay or a recheck, to every model with cassettes.
//   EVAL_CASES       Comma-separated case IDs: only those.
//   EVAL_ORDER       "reverse": the cases in reverse order. Each case has its own memory of output
//                    limits (0.99.15), so no case depends on another run before it; this checks it.
//   EVAL_RESULTS     A JSON file the runs are added to, with its report next to it (.md). Defaults to
//                    evals/results/<mode>.json for record and live, started afresh; a replay or a
//                    recheck writes none unless given one.
//   EVAL_TITLE       The title of the report.
//   EVAL_BASELINE    The results file whose facts record, live and report compare with. Defaults to
//                    evals/baseline/0.9.0.json; "none" compares with nothing. Its answers are checked
//                    again with the facts as they are now, so a fact fixed later applies to it too.
//   EVAL_MAX_INPUT_TOKENS       The input tokens this run may use: no question starts past them.
//   EVAL_QUESTION_INPUT_TOKENS  A question that uses more is stopped. Defaults to 1,500,000.
//   EVAL_UNITS_OFF   The prompt units to turn off (src/units.ts, 0.99.16): "all", or units separated
//                    by commas ("u2,u6"); "none" turns none off. Written into each run's results
//                    (`unitsOff`). Without it, a replay or a recheck uses the units each cassette was
//                    recorded with: every unit off for one recorded before 0.99.16, so that the replay
//                    sends the bytes of 0.99.15; record and live turn none off.
//   GEMINI_API_KEY   For record and live. Never written: cassettes hold no key.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, it } from "vitest";
import { evalCases } from "./cases.js";
import { evalLibrary } from "./fixtures.js";
import { gateProblems, lostFacts, type LostFact } from "./lib/gate.js";
import { markdown, summarize, type Results } from "./lib/report.js";
import { recheckRun, runCase, type CaseRun, type RunMode } from "./lib/runner.js";
import { unitsOff } from "../src/units.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CASSETTES = path.join(HERE, "cassettes");
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];

const BASELINE = path.join(HERE, "baseline", "0.9.0.json");

const env = process.env;
const mode = (env.EVAL_MODE || "replay") as RunMode | "report" | "recheck";
if (!["replay", "record", "live", "report", "recheck"].includes(mode)) throw new Error(`EVAL_MODE must be replay, record, live, recheck or report, and is "${mode}".`);
/** A recheck is a replay that writes the facts it checked. */
const runMode: RunMode = mode === "recheck" ? "replay" : (mode as RunMode);
const apiKey = env.GEMINI_API_KEY;
if ((mode === "record" || mode === "live") && !apiKey) throw new Error(`The ${mode} mode calls the Gemini API: set GEMINI_API_KEY.`);
const k = mode === "live" ? Math.max(1, Number(env.EVAL_K) || 3) : 1;
const list = (value: string | undefined) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
const recordedModels = existsSync(CASSETTES) ? readdirSync(CASSETTES, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : [];
const models = mode === "report" ? [] : list(env.EVAL_MODELS).length ? list(env.EVAL_MODELS) : runMode === "replay" ? recordedModels : MODELS;
const resultsFile = env.EVAL_RESULTS ? path.resolve(env.EVAL_RESULTS) : runMode === "replay" ? undefined : path.join(HERE, "results", `${mode}.json`);
const cap = env.EVAL_MAX_INPUT_TOKENS ? { spent: 0, max: Number(env.EVAL_MAX_INPUT_TOKENS) } : undefined;
const questionInputTokens = env.EVAL_QUESTION_INPUT_TOKENS ? Number(env.EVAL_QUESTION_INPUT_TOKENS) : undefined;
/** The units every case runs with, when EVAL_UNITS_OFF names them; else each case's default (`RunCaseOptions.units`). */
const units = env.EVAL_UNITS_OFF !== undefined && env.EVAL_UNITS_OFF !== "" ? unitsOff(env.EVAL_UNITS_OFF) : undefined;

// The files are ingested once, before the cases are collected: they name the facts.
const library = await evalLibrary();
const allCases = evalCases(library.facts);
const only = list(env.EVAL_CASES);
const unknown = only.filter((id) => !allCases.some((one) => one.id === id));
if (unknown.length) throw new Error(`No case ${unknown.join(", ")}. The cases are: ${allCases.map((one) => one.id).join(", ")}.`);
const picked = only.length ? allCases.filter((one) => only.includes(one.id)) : allCases;
if (env.EVAL_ORDER && env.EVAL_ORDER !== "reverse") throw new Error(`EVAL_ORDER must be "reverse" or unset, and is "${env.EVAL_ORDER}".`);
const cases = env.EVAL_ORDER === "reverse" ? [...picked].reverse() : picked;

/** The runs kept before this one, when the results file is added to (EVAL_RESULTS given). */
const earlier: Results | undefined = env.EVAL_RESULTS && resultsFile && existsSync(resultsFile) ? (JSON.parse(readFileSync(resultsFile, "utf8")) as Results) : undefined;
const runs: CaseRun[] = [];

/** The baseline's runs, their facts checked again as the cases say now; none for a replay, or for the baseline's own report. */
const baselineFile = env.EVAL_BASELINE === "none" ? undefined : path.resolve(env.EVAL_BASELINE || BASELINE);
const compared = runMode !== "replay" && baselineFile && baselineFile !== resultsFile && existsSync(baselineFile);
const context = { names: library.names, formats: library.formats, linesWith: library.linesWith };
const baseline: CaseRun[] = compared
  ? (JSON.parse(readFileSync(baselineFile!, "utf8")) as Results).runs.flatMap((run) => {
    const evalCase = allCases.find((one) => one.id === run.case);
    return evalCase ? [recheckRun(run, evalCase, context)] : [];
  })
  : [];

const line = (run: CaseRun) => {
  const asked = run.questions.filter((question) => !question.error?.startsWith("not asked"));
  const sum = (pick: (question: (typeof asked)[number]) => number) => asked.reduce((total, question) => total + pick(question), 0);
  return `${run.passed ? "PASS" : "FAIL"} ${run.model} ${run.case} run ${run.run}: ${sum((question) => question.requests)} requests, ${sum((question) => question.inputTokens).toLocaleString("en-US")} input tokens, ${(sum((question) => question.ms) / 1000).toFixed(1)} s`;
};

if (mode === "report") {
  it("writes the report of EVAL_RESULTS", () => {
    if (!earlier) throw new Error("The report mode needs EVAL_RESULTS, a results file that exists.");
  });
} else if (models.length === 0) {
  it("has cassettes to replay", () => {
    throw new Error("evals/cassettes holds no recording: record them with npm run eval:record.");
  });
}

for (const model of models) {
  describe(model, () => {
    for (const evalCase of cases) {
      it.concurrent(evalCase.id, async () => {
        const before = earlier?.runs.filter((run) => run.model === model && run.case === evalCase.id).length ?? 0;
        for (let index = 1; index <= k; index++) {
          const run = await runCase({
            mode: runMode, evalCase, model, library, cassettes: CASSETTES, run: before + index,
            ...(apiKey ? { apiKey } : {}), ...(cap ? { cap } : {}), ...(questionInputTokens ? { questionInputTokens } : {}),
            ...(mode === "recheck" ? { rewriteFacts: true } : {}),
            ...(units ? { units } : {}),
          });
          runs.push(run);
          // Written straight to the output: Vitest keeps a passing test's console to itself.
          if (runMode !== "replay") process.stdout.write(`${line(run)}\n`);
          if (run.replayProblems?.length) throw new Error(run.replayProblems.join("\n"));
        }
        if (runMode === "replay") return;
        // The gate of a live or recorded run: errors, pass^k, facts lost against the baseline.
        const own = runs.filter((run) => run.model === model && run.case === evalCase.id);
        const problems = gateProblems(evalCase, own, baseline.filter((run) => run.model === model && run.case === evalCase.id));
        if (problems.length) throw new Error(`${model}/${evalCase.id}:\n${problems.join("\n")}`);
      });
    }
  });
}

afterAll(() => {
  const order = allCases.map((one) => one.id);
  if (runMode === "replay") {
    const summaries = summarize(runs, order);
    const failing = runs.filter((run) => run.replayProblems?.length);
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `### Evals replayed\n\n${summaries.length} recordings of ${cases.length} cases on ${models.join(", ")}: ${failing.length ? `${failing.length} do not match` : "every one matches"}.\n\n${failing.map((run) => `- ${run.model}/${run.case}: ${run.replayProblems!.join(" ")}`).join("\n")}\n`);
    }
    if (!resultsFile) return;
  }
  if (!resultsFile) return;
  const notes = env.EVAL_NOTES_FILE ? readFileSync(env.EVAL_NOTES_FILE, "utf8").trimEnd().split("\n") : earlier?.notes ?? [];
  const results: Results = { title: env.EVAL_TITLE || earlier?.title || `Evals: ${mode}`, notes, runs: [...(earlier?.runs ?? []), ...runs.sort((left, right) => left.model.localeCompare(right.model) || order.indexOf(left.case) - order.indexOf(right.case) || left.run - right.run)] };
  mkdirSync(path.dirname(resultsFile), { recursive: true });
  writeFileSync(resultsFile, `${JSON.stringify(results, null, 1)}\n`);
  const lost: LostFact[] | undefined = compared ? lostFacts(baseline, results.runs) : undefined;
  writeFileSync(resultsFile.replace(/\.json$/, "") + ".md", markdown(results, allCases, lost));
  process.stdout.write(`Results: ${path.relative(process.cwd(), resultsFile)} and its .md\n`);
});
