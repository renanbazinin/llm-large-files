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
//                    "size" (0.99.16): no key. Each cassette replayed leniently, its recorded model
//                    turns answered in order whatever the request, twice: with every unit off (the
//                    requests of 0.99.15) and with the units EVAL_UNITS_OFF leaves on (every unit by
//                    default). Each request body is measured; per model, the estimated input must be
//                    at most 3% above the control's (EVAL_SIZE_LIMIT), and recorded calls that now
//                    return an error are listed. Writes EVAL_RESULTS (evals/results/size.json by
//                    default) and its .md.
//                    "hybrids" (0.99.16): no key. The same lenient replay with each arm one unit away
//                    from every unit off or from every unit on; writes each request's hash, bytes and
//                    token estimate, and each arm's cassettes, to EVAL_RESULTS
//                    (evals/results/hybrids.json by default): the bodies the live run's attribution
//                    resends.
//                    "fingerprint": no key. The same lenient replay, once, with the build as it is:
//                    the hash and size of each request, and a digest of each question's events and
//                    result, compared with evals/baseline/fingerprint.json (evals/lib/fingerprint.ts).
//                    A refactor leaves it as it is; EVAL_FINGERPRINT_WRITE=1 (--write) writes it
//                    again, after a change that is meant to move it. EVAL_FINGERPRINT_DUMP=<folder>
//                    writes what each digest read, a file per cassette, to compare two builds.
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
//   EVAL_UNITS_OFF   The prompt units to turn off (src/units.ts, 0.99.16): "all", or units separated
//                    by commas ("u2,u6"); "none" turns none off. Written into each run's results
//                    (`unitsOff`). Without it, a replay or a recheck uses the units each cassette was
//                    recorded with: every unit off for one recorded before 0.99.16, so that the replay
//                    sends the bytes of 0.99.15, and 0.99.17's u8-u13 off for one of 0.99.16; record
//                    and live turn none off. A recording writes `unitsOff` and (since 0.99.17)
//                    `unitsOn` into its case.json.
//   EVAL_CLOSE_AFTER At most this many tool turns per question (0.99.16, the forced-closing variant,
//                    D33): the closing request (FINAL_ANSWER_*) is sent once they are used. Written
//                    into each run (`closeAfter`). Live only in practice: a replay of such a run needs
//                    its own recording.
//   EVAL_SIZE_LIMIT  The size mode's gate, in percent (3 by default).
//   EVAL_GUIDE_HISTORY  "on": every case's history is built the chatbot guide's way (0.99.17, E30),
//                    as the cases with `guideHistory` have it. To name the cassettes a unit changes.
//   GEMINI_API_KEY   For record and live. Never written: cassettes hold no key.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, it } from "vitest";
import { evalCases } from "./cases.js";
import { evalLibrary } from "./fixtures.js";
import { ABOUT, fingerprintDiff, fingerprintText, questionDigest, questionLines, type Fingerprint } from "./lib/fingerprint.js";
import { gateProblems, lostFacts, type LostFact } from "./lib/gate.js";
import { markdown, summarize, type Results } from "./lib/report.js";
import { recheckRun, runCase, type CaseRun, type RunMode } from "./lib/runner.js";
import { compareArms, hybridArms, hybridReport, sizeMarkdown, sizeOf, sizeProblems, type ArmRun, type SizedRequest } from "./lib/size.js";
import { ALL_UNITS_OFF, ALL_UNITS_ON, offUnits, unitsOff, type Units } from "../src/units.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CASSETTES = path.join(HERE, "cassettes");
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];

const BASELINE = path.join(HERE, "baseline", "0.99.15.json");

const env = process.env;
const mode = (env.EVAL_MODE || "replay") as RunMode | "report" | "recheck" | "size" | "hybrids" | "fingerprint";
if (!["replay", "record", "live", "report", "recheck", "size", "hybrids", "fingerprint"].includes(mode)) throw new Error(`EVAL_MODE must be replay, record, live, recheck, report, size, hybrids or fingerprint, and is "${mode}".`);
/** A recheck is a replay that writes the facts it checked; the size, hybrid and fingerprint modes replay leniently. */
const runMode: RunMode = mode === "recheck" || mode === "size" || mode === "hybrids" || mode === "fingerprint" ? "replay" : (mode as RunMode);
const lenient = mode === "size" || mode === "hybrids" || mode === "fingerprint";
const FINGERPRINT = path.join(HERE, "baseline", "fingerprint.json");
const apiKey = env.GEMINI_API_KEY;
if ((mode === "record" || mode === "live") && !apiKey) throw new Error(`The ${mode} mode calls the Gemini API: set GEMINI_API_KEY.`);
const k = mode === "live" ? Math.max(1, Number(env.EVAL_K) || 3) : 1;
const list = (value: string | undefined) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
const recordedModels = existsSync(CASSETTES) ? readdirSync(CASSETTES, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : [];
const models = mode === "report" ? [] : list(env.EVAL_MODELS).length ? list(env.EVAL_MODELS) : runMode === "replay" ? recordedModels : MODELS;
const resultsFile = env.EVAL_RESULTS ? path.resolve(env.EVAL_RESULTS) : mode === "fingerprint" ? FINGERPRINT : lenient || runMode !== "replay" ? path.join(HERE, "results", `${mode}.json`) : undefined;
const cap = env.EVAL_MAX_INPUT_TOKENS ? { spent: 0, max: Number(env.EVAL_MAX_INPUT_TOKENS) } : undefined;
const questionInputTokens = env.EVAL_QUESTION_INPUT_TOKENS ? Number(env.EVAL_QUESTION_INPUT_TOKENS) : undefined;
/** The units every case runs with, when EVAL_UNITS_OFF names them; else each case's default (`RunCaseOptions.units`). */
const units = env.EVAL_UNITS_OFF !== undefined && env.EVAL_UNITS_OFF !== "" ? unitsOff(env.EVAL_UNITS_OFF) : undefined;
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
const earlier: Results | undefined = env.EVAL_RESULTS && resultsFile && existsSync(resultsFile) ? (JSON.parse(readFileSync(resultsFile, "utf8")) as Results) : undefined;
const runs: CaseRun[] = [];

/** The baseline's runs, their facts checked again as the cases say now; none for a replay, or for the baseline's own report. */
const baselineFile = env.EVAL_BASELINE === "none" ? undefined : path.resolve(env.EVAL_BASELINE || BASELINE);
const compared = runMode !== "replay" && baselineFile && baselineFile !== resultsFile && existsSync(baselineFile);
const context = { names: library.names, formats: library.formats, linesWith: library.linesWith, ...(library.locatorOf ? { locatorOf: library.locatorOf } : {}) };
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

/** One lenient replay of a case with these units: its requests sized, its calls and errors. */
async function armRun(model: string, evalCase: (typeof allCases)[number], given: Units): Promise<ArmRun> {
  const requests: SizedRequest[] = [];
  const run = await runCase({ mode: "replay", lenient: true, evalCase, model, library, cassettes: CASSETTES, units: given, ...(guideHistory ? { guideHistory } : {}), onRequest: ({ body, bytes, hash }) => requests.push({ ...sizeOf(body, bytes), hash }) });
  const recorded = readdirSync(path.join(CASSETTES, model, evalCase.id)).flatMap((name) => /^\d+-([0-9a-f]+)\.json$/.exec(name)?.[1] ?? []);
  // A request's hash is the cassette's (`requestHash` of the normalized request), so the control's are compared with the recorded ones.
  return { model, case: evalCase.id, requests, calls: run.questions.flatMap((question) => question.calls ?? []), errors: [...(run.replayProblems ?? []), ...run.questions.flatMap((question) => (question.error ? [question.error] : []))], recorded };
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
            mode: "replay", lenient: true, evalCase, model, library, cassettes: CASSETTES, units: units ?? ALL_UNITS_ON, ...(guideHistory ? { guideHistory } : {}),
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
  const arms = mode === "size" ? [{ name: "control", units: ALL_UNITS_OFF }, { name: "treatment", units: units ?? ALL_UNITS_ON }] : hybridArms();
  const byArm = new Map<string, ArmRun[]>(arms.map((arm) => [arm.name, []]));
  for (const model of models) {
    describe(model, () => {
      for (const evalCase of cases) {
        it.concurrent(evalCase.id, async () => {
          for (const arm of arms) byArm.get(arm.name)!.push(await armRun(model, evalCase, arm.units));
        });
      }
    });
  }
  afterAll(() => {
    const order = (run: ArmRun) => `${run.model}\u0000${String(allCases.findIndex((one) => one.id === run.case)).padStart(4, "0")}`;
    for (const runs of byArm.values()) runs.sort((left, right) => order(left).localeCompare(order(right)));
    mkdirSync(path.dirname(resultsFile!), { recursive: true });
    if (mode === "size") {
      const report = compareArms(byArm.get("control")!, byArm.get("treatment")!, { control: offUnits(ALL_UNITS_OFF), treatment: offUnits(units ?? ALL_UNITS_ON) }, sizeLimit);
      writeFileSync(resultsFile!, `${JSON.stringify(report, null, 1)}\n`);
      const text = sizeMarkdown(report);
      writeFileSync(resultsFile!.replace(/\.json$/, "") + ".md", text);
      process.stdout.write(`${text.split("\n## Cases over")[0]}\nResults: ${path.relative(process.cwd(), resultsFile!)} and its .md\n`);
      const problems = sizeProblems(report);
      if (problems.length) throw new Error(`The size check fails:\n${problems.join("\n")}`);
      return;
    }
    const report = hybridReport(arms, byArm);
    writeFileSync(resultsFile!, `${JSON.stringify(report)}\n`);
    process.stdout.write(`Hybrid bodies of ${report.cases.length} cassettes, ${arms.length} arms. Cassettes whose requests differ from the control:\n${Object.entries(report.scope).map(([name, list]) => `  ${name}: ${list.length}`).join("\n")}\nResults: ${path.relative(process.cwd(), resultsFile!)}\n`);
  });
} else if (mode === "report") {
  it("writes the report of EVAL_RESULTS", () => {
    if (!earlier) throw new Error("The report mode needs EVAL_RESULTS, a results file that exists.");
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
            ...(units ? { units } : {}),
            ...(closeAfter !== undefined ? { closeAfter } : {}),
            ...(guideHistory ? { guideHistory } : {}),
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
  if (lenient) return;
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
