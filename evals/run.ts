// The evals, run by Vitest with vitest.evals.config.ts (npm run eval:replay, eval:record, eval:live,
// eval:recheck; evals/cli.mjs sets these variables from its options):
//
//   EVAL_MODE        "replay" (the default): every case from evals/cassettes, without the network
//                    or a key. A request that changed fails with "prompt changed: re-record", a
//                    fact that held when recorded must hold again, and a case of kind "whole-read"
//                    must have made a whole read when recorded.
//                    "record": each case once against the Gemini API, written to its cassette.
//                    "live": each case EVAL_K times (3 by default) against the Gemini API. The
//                    report says of each case whether every run passed (pass^k).
//                    Record fails a case when a question ends with an error or is not asked, when a
//                    case not known to fail on that model (`failsOn`) fails a fact, or when a fact
//                    that held in every run of the baseline fails now.
//                    Live (0.99.17) fails a case when a question ends with an error or is not asked,
//                    when no run passes and the case is not known to fail on the model, when it is a
//                    regression against the baseline by the rule of the compare mode, or when a
//                    baseline fact is lost in every run. A case with fewer than 12 runs whose pass
//                    rate is lower than the baseline's, and that is no regression, is no failure: the
//                    report lists it under "To rerun before judging" with the command to run
//                    (evals/lib/gate.ts). With EVAL_RESULTS on a file that holds runs already, the
//                    gate judges those runs of the model and case with the new ones, as the report.
//                    "recheck": a replay that writes each case's facts, checked again on the
//                    recorded answers, to its case.json: after a fact changed, with no request
//                    changed. It needs no key.
//                    "report": no run; the report of EVAL_RESULTS written again (with EVAL_TITLE and
//                    EVAL_NOTES_FILE, a Markdown file put under the title, when given).
//                    "compare" (0.99.17): no key, no run, no cassette. Two results files, EVAL_CONTROL
//                    and EVAL_TREATMENT, each as the live mode writes it: every run of both is checked
//                    again with this build's facts, and the cases whose pass rates differ are listed
//                    as a regression, an improvement, or a difference that nothing is said of
//                    (evals/lib/compare.ts). Writes EVAL_RESULTS and its .md when given, else the
//                    Markdown to the output.
//                    "size" (0.99.16): no key. Each cassette replayed leniently, its recorded model
//                    turns answered in order whatever the request, with the requests this build
//                    makes (the treatment), against the requests the cassette recorded (the control).
//                    Per model, the bytes of the requests must be at most 3% above the recorded ones
//                    (EVAL_SIZE_LIMIT), and recorded calls that now return an error are listed.
//                    Writes EVAL_RESULTS (evals/results/size.json by default) and its .md.
//                    "fingerprint": no key. The same lenient replay, with the build as it is:
//                    the hash and size of each request, and a digest of each question's events and
//                    result, compared with evals/results/fingerprint.json (evals/lib/fingerprint.ts),
//                    a file of the checkout that git does not keep. A tool for a refactor, run by
//                    hand: EVAL_FINGERPRINT_WRITE=1 (--write) writes the file before it, and a run
//                    after it names the cassettes that moved. EVAL_FINGERPRINT_DUMP=<folder> writes
//                    what each digest read, a file per cassette, to compare two builds.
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
//                    evals/baseline/0.99.15.json (0.99.16; before, 0.9.0.json); "none" compares with
//                    nothing. Its answers are checked again with the facts as they are now, so a fact
//                    fixed later applies to it too.
//   EVAL_MAX_INPUT_TOKENS       The input tokens this run may use: no question starts past them.
//   EVAL_QUESTION_INPUT_TOKENS  A question that uses more is stopped. Defaults to 1,500,000.
//   EVAL_CLOSE_AFTER At most this many tool turns per question (0.99.16, the forced-closing variant,
//                    D33): the closing request (FINAL_ANSWER_*) is sent once they are used. Written
//                    into each run (`closeAfter`). Live only in practice: a replay of such a run needs
//                    its own recording.
//   EVAL_SIZE_LIMIT  The size mode's gate, in percent (3 by default).
//   EVAL_CONTROL, EVAL_TREATMENT  The two results files of the compare mode.
//   EVAL_GUIDE_HISTORY  "on": every case's history is built the chatbot guide's way (0.99.17, E30),
//                    as the cases with `guideHistory` have it. To name the cassettes it changes.
//   GEMINI_API_KEY   For record and live. Never written: cassettes hold no key.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, it } from "vitest";
import { evalCases } from "./cases.js";
import { evalLibrary } from "./fixtures.js";
import { compareMarkdown, compareResults } from "./lib/compare.js";
import { ABOUT, fingerprintDiff, fingerprintText, questionDigest, questionLines, type Fingerprint } from "./lib/fingerprint.js";
import { gateProblems, judgeLive, lostFacts, withEarlier, type LostFact } from "./lib/gate.js";
import { readCassette } from "../src/testing/record.js";
import { markdown, summarize, type Results } from "./lib/report.js";
import { recheckRun, runCase, type CallRun, type CaseRun, type RunMode } from "./lib/runner.js";
import { compareArms, sizeMarkdown, sizeOf, sizeProblems, type ArmRun, type SizedRequest } from "./lib/size.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CASSETTES = path.join(HERE, "cassettes");
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];

const BASELINE = path.join(HERE, "baseline", "0.99.15.json");

const env = process.env;
const mode = (env.EVAL_MODE || "replay") as RunMode | "report" | "recheck" | "size" | "fingerprint" | "compare";
if (!["replay", "record", "live", "report", "recheck", "size", "fingerprint", "compare"].includes(mode)) throw new Error(`EVAL_MODE must be replay, record, live, recheck, report, size, fingerprint or compare, and is "${mode}".`);
/** A recheck is a replay that writes the facts it checked; the size and fingerprint modes replay leniently. */
const runMode: RunMode = mode === "recheck" || mode === "size" || mode === "fingerprint" ? "replay" : (mode as RunMode);
const lenient = mode === "size" || mode === "fingerprint";
const FINGERPRINT = path.join(HERE, "results", "fingerprint.json");
const apiKey = env.GEMINI_API_KEY;
if ((mode === "record" || mode === "live") && !apiKey) throw new Error(`The ${mode} mode calls the Gemini API: set GEMINI_API_KEY.`);
const k = mode === "live" ? Math.max(1, Number(env.EVAL_K) || 3) : 1;
const list = (value: string | undefined) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
const recordedModels = existsSync(CASSETTES) ? readdirSync(CASSETTES, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : [];
const models = mode === "report" || mode === "compare" ? [] : list(env.EVAL_MODELS).length ? list(env.EVAL_MODELS) : runMode === "replay" ? recordedModels : MODELS;
// A comparison is written only where EVAL_RESULTS says: without it, its Markdown goes to the output.
const resultsFile = env.EVAL_RESULTS ? path.resolve(env.EVAL_RESULTS) : mode === "compare" ? undefined : mode === "fingerprint" ? FINGERPRINT : lenient || runMode !== "replay" ? path.join(HERE, "results", `${mode}.json`) : undefined;
const cap = env.EVAL_MAX_INPUT_TOKENS ? { spent: 0, max: Number(env.EVAL_MAX_INPUT_TOKENS) } : undefined;
const questionInputTokens = env.EVAL_QUESTION_INPUT_TOKENS ? Number(env.EVAL_QUESTION_INPUT_TOKENS) : undefined;
const closeAfter = env.EVAL_CLOSE_AFTER ? Number(env.EVAL_CLOSE_AFTER) : undefined;
if (env.EVAL_GUIDE_HISTORY !== undefined && !["on", "off", ""].includes(env.EVAL_GUIDE_HISTORY)) throw new Error(`EVAL_GUIDE_HISTORY must be "on" or "off", and is "${env.EVAL_GUIDE_HISTORY}".`);
const guideHistory = env.EVAL_GUIDE_HISTORY === "on";
if (closeAfter !== undefined && !(Number.isInteger(closeAfter) && closeAfter >= 1)) throw new Error(`EVAL_CLOSE_AFTER must be a whole number from 1, and is "${env.EVAL_CLOSE_AFTER}".`);
const sizeLimit = env.EVAL_SIZE_LIMIT ? Number(env.EVAL_SIZE_LIMIT) : 3;

// The files are ingested once, before the cases are collected: they name the facts.
const library = await evalLibrary();
const allCases = evalCases(library.facts);
const only = list(env.EVAL_CASES);
const unknown = only.filter((id) => !allCases.some((one) => one.id === id));
if (unknown.length) throw new Error(`No case ${unknown.join(", ")}. The cases are: ${allCases.map((one) => one.id).join(", ")}.`);
const recordedOn = (id: string) => models.some((model) => existsSync(path.join(CASSETTES, model, id, "case.json")));
// A case that awaits its first recording is not replayed while it has no cassette (0.99.16).
const replayable = (one: (typeof allCases)[number]) => runMode !== "replay" || !one.awaitsRecording || recordedOn(one.id);
const picked = (only.length ? allCases.filter((one) => only.includes(one.id)) : allCases).filter(replayable);
if (env.EVAL_ORDER && env.EVAL_ORDER !== "reverse") throw new Error(`EVAL_ORDER must be "reverse" or unset, and is "${env.EVAL_ORDER}".`);
const cases = env.EVAL_ORDER === "reverse" ? [...picked].reverse() : picked;

/** The runs kept before this one, when the results file is added to (EVAL_RESULTS given). */
const earlier: Results | undefined = mode !== "compare" && env.EVAL_RESULTS && resultsFile && existsSync(resultsFile) ? (JSON.parse(readFileSync(resultsFile, "utf8")) as Results) : undefined;
const runs: CaseRun[] = [];

/** The baseline's runs, their facts checked again as the cases say now; none for a replay, or for the baseline's own report. */
const baselineFile = env.EVAL_BASELINE === "none" ? undefined : path.resolve(env.EVAL_BASELINE || BASELINE);
const compared = runMode !== "replay" && mode !== "compare" && baselineFile && baselineFile !== resultsFile && existsSync(baselineFile);
const context = { names: library.names, formats: library.formats, linesWith: library.linesWith, ...(library.locatorOf ? { locatorOf: library.locatorOf } : {}) };
const baseline: CaseRun[] = compared
  ? (JSON.parse(readFileSync(baselineFile!, "utf8")) as Results).runs.flatMap((run) => {
    const evalCase = allCases.find((one) => one.id === run.case);
    return evalCase ? [recheckRun(run, evalCase, context)] : [];
  })
  : [];

/** A file's path for the output and for a command: from the working directory when it is under it, else whole. */
const shown = (file: string) => (path.relative(process.cwd(), file).startsWith("..") ? file : path.relative(process.cwd(), file));

const line = (run: CaseRun) => {
  const asked = run.questions.filter((question) => !question.error?.startsWith("not asked"));
  const sum = (pick: (question: (typeof asked)[number]) => number) => asked.reduce((total, question) => total + pick(question), 0);
  return `${run.passed ? "PASS" : "FAIL"} ${run.model} ${run.case} run ${run.run}: ${sum((question) => question.requests)} requests, ${sum((question) => question.inputTokens).toLocaleString("en-US")} input tokens, ${(sum((question) => question.ms) / 1000).toFixed(1)} s`;
};

/** One lenient replay of a case with this build: its requests sized, its calls and errors. */
async function armRun(model: string, evalCase: (typeof allCases)[number]): Promise<ArmRun> {
  const requests: SizedRequest[] = [];
  // A request's hash is the cassette's (`requestHash` of the normalized request), so it is compared with the recorded one.
  const run = await runCase({ mode: "replay", lenient: true, evalCase, model, library, cassettes: CASSETTES, ...(guideHistory ? { guideHistory } : {}), onRequest: ({ body, bytes, hash }) => requests.push({ ...sizeOf(body, bytes), hash }) });
  return { model, case: evalCase.id, requests, calls: run.questions.flatMap((question) => question.calls ?? []), errors: [...(run.replayProblems ?? []), ...run.questions.flatMap((question) => (question.error ? [question.error] : []))] };
}

/** A case as its cassette recorded it, the control of the size mode: the hash and bytes of each request, and the calls its case.json kept. */
function recordedRun(model: string, evalCase: (typeof allCases)[number]): ArmRun {
  const folder = path.join(CASSETTES, model, evalCase.id);
  const file = path.join(folder, "case.json");
  const kept = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { questions: Array<{ calls?: CallRun[] }> }) : undefined;
  return { model, case: evalCase.id, requests: readCassette(folder).map((entry) => ({ hash: entry.request.hash, bytes: entry.request.bytes })), calls: kept?.questions.flatMap((question) => question.calls ?? []) ?? [], errors: [] };
}

if (mode === "fingerprint") {
  const found: Fingerprint = { about: ABOUT, cases: {} };
  for (const model of models) {
    describe(model, () => {
      for (const evalCase of cases) {
        it.concurrent(evalCase.id, async () => {
          const requests: string[] = [];
          const events = new Map<number, unknown[]>();
          const outcomes = new Map<number, unknown>();
          const run = await runCase({
            mode: "replay", lenient: true, evalCase, model, library, cassettes: CASSETTES, ...(guideHistory ? { guideHistory } : {}),
            onRequest: ({ hash, bytes }) => requests.push(`${hash}:${bytes}`),
            onEvent: (turn, event) => events.set(turn, [...(events.get(turn) ?? []), event]),
            onQuestion: (turn, outcome) => outcomes.set(turn, outcome),
          });
          const read = (turn: number, error: string | undefined): [unknown[], unknown] => [events.get(turn) ?? [], outcomes.get(turn) ?? { error }];
          found.cases[`${model}/${evalCase.id}`] = { requests, questions: run.questions.map((question) => questionDigest(...read(question.turn, question.error))) };
          // What each digest read, to compare two builds by hand when one moved.
          if (env.EVAL_FINGERPRINT_DUMP) {
            const folder = path.join(path.resolve(env.EVAL_FINGERPRINT_DUMP), model);
            mkdirSync(folder, { recursive: true });
            writeFileSync(path.join(folder, `${evalCase.id}.jsonl`), `${run.questions.flatMap((question) => questionLines(...read(question.turn, question.error))).join("\n")}\n`);
          }
        });
      }
    });
  }
  afterAll(() => {
    const kept: Fingerprint | undefined = existsSync(resultsFile!) ? (JSON.parse(readFileSync(resultsFile!, "utf8")) as Fingerprint) : undefined;
    const requests = Object.values(found.cases).reduce((sum, one) => sum + one.requests.length, 0);
    if (env.EVAL_FINGERPRINT_WRITE === "1") {
      // A run of some cases only (--cases, --models) keeps the others as they were.
      mkdirSync(path.dirname(resultsFile!), { recursive: true });
      writeFileSync(resultsFile!, fingerprintText({ about: ABOUT, cases: { ...kept?.cases, ...found.cases } }));
      process.stdout.write(`Fingerprint written: ${Object.keys(found.cases).length} cassettes, ${requests} requests, to ${path.relative(process.cwd(), resultsFile!)}\n`);
      return;
    }
    if (!kept) throw new Error(`${path.relative(process.cwd(), resultsFile!)} is not there: write it with npm run eval:fingerprint -- --write.`);
    const replayed = new Set(Object.keys(found.cases));
    const whole = !only.length && !list(env.EVAL_MODELS).length;
    const diff = fingerprintDiff(whole ? kept : { about: kept.about, cases: Object.fromEntries(Object.entries(kept.cases).filter(([name]) => replayed.has(name))) }, found);
    if (diff.length) throw new Error(`The fingerprint moved in ${diff.length} of ${replayed.size} cassettes:\n${diff.join("\n")}\nA change meant to move it: npm run eval:fingerprint -- --write, and say in the commit which cassettes moved and why.`);
    process.stdout.write(`Fingerprint unchanged: ${replayed.size} cassettes, ${requests} requests.\n`);
  });
} else if (lenient) {
  const control: ArmRun[] = [];
  const treatment: ArmRun[] = [];
  for (const model of models) {
    describe(model, () => {
      for (const evalCase of cases) {
        it.concurrent(evalCase.id, async () => {
          control.push(recordedRun(model, evalCase));
          treatment.push(await armRun(model, evalCase));
        });
      }
    });
  }
  afterAll(() => {
    const order = (run: ArmRun) => `${run.model}\u0000${String(allCases.findIndex((one) => one.id === run.case)).padStart(4, "0")}`;
    for (const runs of [control, treatment]) runs.sort((left, right) => order(left).localeCompare(order(right)));
    mkdirSync(path.dirname(resultsFile!), { recursive: true });
    const report = compareArms(control, treatment, sizeLimit);
    writeFileSync(resultsFile!, `${JSON.stringify(report, null, 1)}\n`);
    const text = sizeMarkdown(report);
    writeFileSync(resultsFile!.replace(/\.json$/, "") + ".md", text);
    process.stdout.write(`${text.split("\n## Cases over")[0]}\nResults: ${path.relative(process.cwd(), resultsFile!)} and its .md\n`);
    const problems = sizeProblems(report);
    if (problems.length) throw new Error(`The size check fails:\n${problems.join("\n")}`);
  });
} else if (mode === "report") {
  it("writes the report of EVAL_RESULTS", () => {
    if (!earlier) throw new Error("The report mode needs EVAL_RESULTS, a results file that exists.");
  });
} else if (mode === "compare") {
  it("compares EVAL_CONTROL with EVAL_TREATMENT", () => {
    const read = (name: "EVAL_CONTROL" | "EVAL_TREATMENT") => {
      const file = env[name];
      if (!file || !existsSync(path.resolve(file))) throw new Error(`The compare mode needs ${name}, a results file that exists${file ? `, and ${file} does not` : ""}.`);
      const results = JSON.parse(readFileSync(path.resolve(file), "utf8")) as Results;
      if (!Array.isArray(results.runs)) throw new Error(`${file} is not a results file: it has no runs.`);
      return { file, results };
    };
    const [control, treatment] = [read("EVAL_CONTROL"), read("EVAL_TREATMENT")];
    const comparison = compareResults({ control: control.results, treatment: treatment.results, cases: allCases, context, controlFile: control.file, treatmentFile: treatment.file, ...(env.EVAL_TITLE ? { title: env.EVAL_TITLE } : {}) });
    const text = compareMarkdown(comparison);
    if (!resultsFile) {
      process.stdout.write(`\n${text}`);
      return;
    }
    mkdirSync(path.dirname(resultsFile), { recursive: true });
    writeFileSync(resultsFile, `${JSON.stringify(comparison, null, 1)}\n`);
    writeFileSync(resultsFile.replace(/\.json$/, "") + ".md", text);
    // The first lines and the table of the models: the rest is in the file.
    process.stdout.write(`\n${text.split("\n## ").slice(0, 2).join("\n## ")}\nResults: ${shown(resultsFile)} and its .md\n`);
  });
} else if (models.length === 0) {
  it("has cassettes to replay", () => {
    throw new Error("evals/cassettes holds no recording: record them with npm run eval:record.");
  });
}

for (const model of lenient ? [] : models) {
  describe(model, () => {
    for (const evalCase of cases) {
      it.concurrent(evalCase.id, async () => {
        const before = earlier?.runs.filter((run) => run.model === model && run.case === evalCase.id).length ?? 0;
        for (let index = 1; index <= k; index++) {
          const run = await runCase({
            mode: runMode, evalCase, model, library, cassettes: CASSETTES, run: before + index,
            ...(apiKey ? { apiKey } : {}), ...(cap ? { cap } : {}), ...(questionInputTokens ? { questionInputTokens } : {}),
            ...(mode === "recheck" ? { rewriteFacts: true } : {}),
            ...(closeAfter !== undefined ? { closeAfter } : {}),
            ...(guideHistory ? { guideHistory } : {}),
          });
          runs.push(run);
          // Written straight to the output: Vitest keeps a passing test's console to itself.
          if (runMode !== "replay") process.stdout.write(`${line(run)}\n`);
          if (run.replayProblems?.length) throw new Error(run.replayProblems.join("\n"));
        }
        if (runMode === "replay") return;
        const own = runs.filter((run) => run.model === model && run.case === evalCase.id);
        const baselineRuns = baseline.filter((run) => run.model === model && run.case === evalCase.id);
        // The gate of a live run: errors, no run passed, a regression against the baseline, a fact
        // lost in every run. It judges the runs the report is written from: those the results file
        // held of the model and case, and the new ones. Where more runs can help, it says so.
        const judged = mode === "live" ? judgeLive(evalCase, withEarlier(earlier?.runs ?? [], own), baselineRuns) : undefined;
        if (judged?.rerun) process.stdout.write(`TO RERUN ${model}/${evalCase.id}: ${judged.rerun}\n`);
        // The gate of a recording: errors, any failed fact, facts lost against the baseline.
        const problems = judged ? judged.failures : gateProblems(evalCase, own, baselineRuns);
        if (problems.length) throw new Error(`${model}/${evalCase.id}:\n${problems.join("\n")}`);
      });
    }
  });
}

afterAll(() => {
  if (lenient || mode === "compare") return;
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
  writeFileSync(resultsFile.replace(/\.json$/, "") + ".md", markdown(results, allCases, lost, compared ? { baseline, resultsFile: shown(resultsFile) } : undefined));
  process.stdout.write(`Results: ${path.relative(process.cwd(), resultsFile)} and its .md\n`);
});
