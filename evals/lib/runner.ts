// Runs one case of the evals once: live, recorded to its cassette, or replayed from it. The
// question goes through askWithFiles with a gemini() model over the Gemini API, as the chatbot asks
// it: the answer streamed, the chat's earlier questions with their tool rounds and answers.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { askWithFiles, assistantTurnOf, pruneToolTurns, type AskEvent, type AskOptions, type AskResult, type AssistantTurnOptions, type ChatMessage, type CitationCheck } from "../../src/index.js";
import { createOutputLimits, gemini, geminiApi } from "../../src/gemini/index.js";
import { SYSTEM, type CaseKind, type EvalCase } from "../cases.js";
import type { EvalLibrary } from "../fixtures.js";
import { checkFact, citationsOf, describeFact, type Fact, type FactContext, type FactResult } from "./facts.js";
import { lenientFetch, recordingFetch, replayFetch, runRecorder, type RequestRecord } from "./record.js";
import { scoreCitations, type AnchorRun, type CitationScore, type SourceRun } from "./score.js";
import { ALL_UNITS_OFF, ALL_UNITS_ON, offUnits, UNIT_NAMES, UNIT_NAMES_0_99_16, unitsOff, withUnits, type UnitName, type Units } from "../../src/units.js";

export type RunMode = "record" | "replay" | "live";

/** A tool call of a question as its tool round kept it: the arguments the model sent, and the error the tool returned (0.99.16, CIT-16). */
export type CallRun = { tool: string; args: Record<string, unknown>; outcome: "ok" | "error"; error?: string };

/** One question of a run, as the report counts it. */
export type QuestionRun = {
  turn: number;
  answered: boolean;
  /** The question ended with an error, or was not asked (the run's cap, an earlier error). */
  error?: string;
  facts: FactResult[];
  /** Every fact that could be checked holds, and no error. */
  passed: boolean;
  /** Requests answered (`usage.requests`), and the tokens the provider reported. */
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  /** From the question to its answer. In a replay: as recorded. */
  ms: number;
  /** A `budget_reached` notice: the question's input-token ceiling or request limit stopped its tools. */
  ceilingReached: boolean;
  /** `checkCitations` of the answer; null in runs of 0.9.0, which had no checkCitations. */
  citations: CitationCheck | null;
  /** The tools called, in order, and how many line reads (read_document) and whole-file reads. */
  tools: string[];
  reads?: number;
  wholeReads: number;
  /** The requests of the question as its events told them. */
  log: RequestRecord[];
  /** The start of the answer, kept when a fact failed: what the report says the answer was. */
  excerpt?: string;
  /**
   * The answer, so its facts can be checked again once a fact is fixed (the files are synthetic).
   * Since 0.99.16 (CIT-16) the text the user sees, its citations taken out (`citationMarkers:
   * "remove"`); before, the answer with its citations.
   */
  answer?: string;
  /** What the model wrote, with its citations (`AskResult.modelText`), when it is not `answer`. 0.99.16. */
  modelText?: string;
  /**
   * The facts checked on what the model wrote (`modelText`), apart from the gate (0.99.16, CIT-16):
   * the report of the facts on the answer kept with its citations, for one release, and, for `rows`
   * and `mustNotClaim`, what the model believed: a wrong row the hider took out of the text stays in
   * `modelText`, which goes back as history.
   */
  modelFacts?: FactResult[];
  /** Every `rows` and `mustNotClaim` fact holds on `modelText`. Absent when there is none. */
  modelPassed?: boolean;
  /** Each tool call with its arguments and error (0.99.16), from the question's tool rounds. */
  calls?: CallRun[];
  /** The answer's chips and sources (without quotes), and its `lineTalk` (0.99.16). */
  anchors?: AnchorRun[];
  sources?: SourceRun[];
  lineTalk?: AskResult["lineTalk"];
  /** Where its citations went, and its coverage (0.99.16, CIT-16). */
  score?: CitationScore;
};

/** One run of a case. */
export type CaseRun = {
  case: string;
  model: string;
  mode: RunMode;
  run: number;
  language: "he" | "en";
  kinds: CaseKind[];
  questions: QuestionRun[];
  /** Every question passed. */
  passed: boolean;
  /** Replay only: why the replay does not match its recording (a changed prompt, a fact lost), else nothing. */
  replayProblems?: string[];
  /**
   * The prompt units turned off for this run (src/units.ts, 0.99.16), in order: [] when every unit
   * was on. In a case.json, the units it was recorded with; absent from a cassette recorded before
   * 0.99.16, which replays with every unit off. Absent from runs of results files of earlier versions.
   */
  unitsOff?: UnitName[];
  /** The tool turns each question was given (`--close-after`, the forced-closing variant, D33): absent for the case's own limits. */
  closeAfter?: number;
  /**
   * The history was built the chatbot guide's way (0.99.17, E30; `guideHistory`): absent when it was
   * the plain one. In a case.json, a recording made so: its replay builds the history so too.
   */
  guideHistory?: true;
};

/** What a recording keeps of its run besides the requests: what the replay compares its facts with. */
/** A recording's case.json: the run, and since 0.99.17 the units it had on (`recordedUnits`). */
type CaseFile = Omit<CaseRun, "mode" | "run" | "replayProblems"> & { unitsOn?: UnitName[] };

export type RunCaseOptions = {
  mode: RunMode;
  evalCase: EvalCase;
  /** The Gemini model: "gemini-3.5-flash-lite". */
  model: string;
  library: EvalLibrary;
  /** The folder of the cassettes: a case's is `<cassettes>/<model>/<case>`. */
  cassettes: string;
  /** For record and live. A replay sends no key. */
  apiKey?: string;
  /**
   * Replay only: when every request matched, write the replay's facts and answers to the case's
   * case.json, in place of the recorded ones (`npm run eval:recheck`, after a fact changed). The
   * requests and the recorded times stay.
   */
  rewriteFacts?: boolean;
  /** The fetch that reaches the provider, for record and live. Defaults to the global one. */
  fetch?: typeof fetch;
  /** Which run of the case this is, from 1. */
  run?: number;
  /** A question that has used more input tokens than this is stopped. Defaults to 1,500,000. */
  questionInputTokens?: number;
  /** The input tokens the whole run may use: once `spent` reaches `max`, no more questions start. */
  cap?: { spent: number; max: number };
  /**
   * The prompt units of the run (src/units.ts, `--units-off`). Defaults, in a replay, to those the
   * cassette was recorded with (`recordedUnits`); in record and live, to every unit on.
   */
  units?: Units;
  /**
   * Replay only (0.99.16, `eval:size`): answer each request with the recorded response of its hash,
   * else with the next one not used, whatever the request is: the recorded model turns, sent with
   * requests this build makes. Nothing is compared with the recording.
   */
  lenient?: boolean;
  /** Each request body as it was sent (lenient replay and the size and hybrid modes). */
  onRequest?: (request: { body: unknown; hash: string; bytes: number }) => void;
  /** Each event of each question, and what the question gave back (the fingerprint mode). */
  onEvent?: (turn: number, event: AskEvent) => void;
  onQuestion?: (turn: number, outcome: { result?: AskResult; error?: string }) => void;
  /** At most this many tool turns per question, then the closing request: the forced-closing variant (D33, `--close-after`). */
  closeAfter?: number;
  /**
   * Builds the history the chatbot guide's way (0.99.17, E30) for every case, not only those that
   * ask for it (`EvalCase.guideHistory`): to measure which cassettes a unit of 0.99.17 changes. A
   * replay of a recording made so (its case.json's `guideHistory`) builds it so without this.
   */
  guideHistory?: boolean;
};

/** The history settings the chatbot guide passes (0.99.17, E1): the last 2 questions and the 2 newest whole reads whole. */
export const GUIDE_HISTORY = { fullQuestions: 2, wholeReads: 2 } as const;

/** What the guide way keeps of an earlier question: what it sends back for it. */
type Asked = { question: string; attachments?: string[]; result: AskResult };

/**
 * The messages of the chatbot guide (0.99.17, E30): each earlier question with the files that were
 * new with it (`attachments`, never on the first question), its stored rounds with the calls on
 * files no longer there made stand-ins (`pruneToolTurns`), and its answer as `assistantTurnOf` sends
 * it ("forget"), then the question. `live`: the IDs of the files still there.
 */
export function guideMessages(asked: readonly Asked[], question: { text: string; attachments?: string[] }, live: ReadonlySet<string>, names: Readonly<Record<string, string>> = {}, units: Units = ALL_UNITS_ON): ChatMessage[] {
  const turn = (text: string, attachments?: string[]): ChatMessage => ({ role: "user", text, ...(attachments?.length ? { attachments } : {}) });
  return [
    ...asked.flatMap((earlier): ChatMessage[] => {
      // The guide passes the names of every file of the chat; the run's units reach u12.
      const answer = earlier.result.answered ? assistantTurnOf(earlier.result, live, "forget", withUnits<AssistantTurnOptions>({ names }, units)) : undefined;
      return [turn(earlier.question, earlier.attachments), ...pruneToolTurns(earlier.result.toolTurns, live), ...(answer ? [answer] : [])];
    }),
    turn(question.text, question.attachments),
  ];
}

/** The files of question `index` that the question before it did not list: those uploaded with it. None for the first. */
export function newUploads(turns: ReadonlyArray<{ documentIds: string[] }>, index: number): string[] {
  if (index === 0) return [];
  const before = new Set(turns[index - 1]!.documentIds);
  return turns[index]!.documentIds.filter((id) => !before.has(id));
}

/** A tool round's calls, with their arguments and errors. */
export function callsOf(toolTurns: AskResult["toolTurns"]): CallRun[] {
  return toolTurns.flatMap((turn) => turn.calls.map((call): CallRun => {
    const error = typeof call.result.error === "string" ? call.result.error : undefined;
    return { tool: call.name, args: call.args, outcome: error === undefined ? "ok" : "error", ...(error === undefined ? {} : { error }) };
  }));
}

/** Facts that say what the model believed: `rows` and `mustNotClaim`, checked on `modelText` too. */
const believed = (fact: Fact) => "rows" in fact || "mustNotClaim" in fact;

/** What an answer gives its facts: the text shown, what the model wrote, and the citations' parts. */
type Answer = { text: string; modelText?: string; anchors?: AnchorRun[]; sources?: SourceRun[]; lineTalk?: AskResult["lineTalk"] };

/**
 * The facts of a question on its answer: on the text shown (the gate), and on `modelText` apart,
 * with the score of its citations when it has chips. `context` holds the evidence; a `mustCite`
 * fact reads the sources when the answer has them, else `kept` gives its status (a recheck of runs
 * that kept no evidence).
 */
export function checkAnswer(facts: Fact[], answer: Answer, context: FactContext, kept?: FactResult[]): Pick<QuestionRun, "facts" | "passed" | "modelFacts" | "modelPassed" | "score"> {
  const shown: FactContext = { ...context, ...(answer.sources ? { sources: answer.sources } : {}) };
  const keep = (fact: Fact) => kept?.find((one) => one.fact === describeFact(fact)) ?? { fact: describeFact(fact), status: "not checked yet" as const };
  const checked = facts.map((fact) => ("mustCite" in fact && !answer.sources && kept ? keep(fact) : checkFact(fact, answer.text, shown)));
  const modelText = answer.modelText ?? answer.text;
  const { sources: _sources, ...withoutSources } = context;
  const modelChecked = facts.map((fact) => checkFact(fact, modelText, withoutSources));
  const judged = facts.flatMap((fact, index) => (believed(fact) ? [modelChecked[index]!] : []));
  return {
    facts: checked,
    passed: checked.every((fact) => fact.status !== "fail"),
    modelFacts: modelChecked,
    ...(judged.length ? { modelPassed: judged.every((fact) => fact.status !== "fail") } : {}),
    ...(answer.anchors ? { score: scoreCitations({ text: answer.text, anchors: answer.anchors, sources: answer.sources ?? [], ...(answer.lineTalk ? { lineTalk: answer.lineTalk } : {}), facts, checked, modelChecked, context: shown }) } : {}),
  };
}

/**
 * The prompt units a cassette was recorded with, by its case.json: every unit off for a cassette
 * recorded before 0.99.16, which names none, so that the replay sends the bytes of 0.99.15. A
 * cassette of 0.99.16 has `unitsOff` only, of its own units: the units added since (0.99.17's u8-u13)
 * are off. Since 0.99.17 a recording also has `unitsOn`, which says it all: a unit it does not name
 * is off, so that units added later count as off too.
 */
export function recordedUnits(recorded: { unitsOff?: unknown; unitsOn?: unknown } | undefined): Units {
  if (recorded && Array.isArray(recorded.unitsOn)) {
    const on = recorded.unitsOn.map((name) => String(name).trim().toLowerCase());
    for (const name of on) if (!(UNIT_NAMES as readonly string[]).includes(name)) throw new TypeError(`case.json's unitsOn names ${JSON.stringify(name)}, which is not a unit.`);
    return unitsOff(UNIT_NAMES.filter((name) => !on.includes(name)));
  }
  if (recorded && Array.isArray(recorded.unitsOff)) {
    const later = UNIT_NAMES.filter((name) => !(UNIT_NAMES_0_99_16 as readonly string[]).includes(name));
    return unitsOff([...recorded.unitsOff.map(String), ...later]);
  }
  return ALL_UNITS_OFF;
}

/** `recordedUnits` of the cassette in `folder`: every unit off when it has no case.json. */
export function cassetteUnits(folder: string): Units {
  const file = path.join(folder, "case.json");
  return recordedUnits(existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { unitsOff?: unknown; unitsOn?: unknown }) : undefined);
}

export const cassetteFolder = (cassettes: string, model: string, id: string) => path.join(cassettes, model, id);

const empty = (turn: number, error: string): QuestionRun => ({
  turn, answered: false, error, facts: [], passed: false, requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, thoughtTokens: 0,
  ms: 0, ceilingReached: false, citations: null, tools: [], reads: 0, wholeReads: 0, log: [],
});

/** Runs the questions of a case in order, once. */
export async function runCase(options: RunCaseOptions): Promise<CaseRun> {
  const { mode, evalCase, model, library } = options;
  const folder = cassetteFolder(options.cassettes, model, evalCase.id);
  const caseFile = path.join(folder, "case.json");
  let fetchImpl: typeof fetch;
  let replay: ReturnType<typeof replayFetch> | undefined;
  let recorded: CaseFile | undefined;
  if (mode === "replay" && options.lenient) {
    if (!existsSync(caseFile)) {
      return { case: evalCase.id, model, mode, run: options.run ?? 1, language: evalCase.language, kinds: evalCase.kinds, questions: [], passed: false, replayProblems: [`not recorded: ${path.relative(process.cwd(), folder)} has no case.json.`] };
    }
    recorded = JSON.parse(readFileSync(caseFile, "utf8")) as CaseFile;
    fetchImpl = lenientFetch(folder, options.onRequest ? { onRequest: options.onRequest } : {});
  } else if (mode === "replay") {
    if (!existsSync(caseFile)) {
      return { case: evalCase.id, model, mode, run: options.run ?? 1, language: evalCase.language, kinds: evalCase.kinds, questions: [], passed: false, replayProblems: [`not recorded: ${path.relative(process.cwd(), folder)} has no case.json. Record it with npm run eval:record.`] };
    }
    recorded = JSON.parse(readFileSync(caseFile, "utf8")) as CaseFile;
    fetchImpl = replay = replayFetch(folder, { label: `${model}/${evalCase.id}`, ...(options.onRequest ? { onRequest: options.onRequest } : {}) });
  } else if (mode === "record") {
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    fetchImpl = recordingFetch(folder, { fetch: options.fetch ?? globalThis.fetch });
  } else {
    fetchImpl = options.fetch ?? globalThis.fetch;
  }
  const units = options.units ?? (mode === "replay" ? recordedUnits(recorded) : ALL_UNITS_ON);
  // `limits.toolTurns` counts the answer's request: N tool turns, then the closing.
  const limits = options.closeAfter !== undefined ? { ...evalCase.limits, toolTurns: options.closeAfter + 1 } : evalCase.limits;
  // Each case run has its own memory of output limits (0.99.15): cases record, replay and run live
  // alone, in any order, or at once, starting with nothing learned. Every cassette was recorded so.
  const endpoint = geminiApi({ apiKey: options.apiKey ?? "replay", model });
  const outputLimits = createOutputLimits();
  const adapter = gemini(endpoint, { fetch: fetchImpl, outputLimits });
  const context: Omit<FactContext, "evidence"> = { names: library.names, formats: library.formats, linesWith: library.linesWith, ...(library.locatorOf ? { locatorOf: library.locatorOf } : {}) };

  const messages: ChatMessage[] = [];
  // A replay builds the history the way its recording did: case.json says when that was the guide's.
  const guide = options.guideHistory === true || evalCase.guideHistory === true || (mode === "replay" && recorded?.guideHistory === true);
  const asked: Asked[] = [];
  const questions: QuestionRun[] = [];
  let stopped: string | undefined;
  for (const [index, turn] of evalCase.turns.entries()) {
    const number = index + 1;
    if (stopped) {
      questions.push(empty(number, stopped));
      continue;
    }
    if (options.cap && options.cap.spent >= options.cap.max) {
      stopped = `not asked: the run reached its cap of ${options.cap.max.toLocaleString("en-US")} input tokens`;
      questions.push(empty(number, stopped));
      continue;
    }
    messages.push({ role: "user", text: turn.question });
    // The guide's way (E30): the files still there are those of the library the question lists.
    const attachments = newUploads(evalCase.turns, index);
    const live = new Set<string>();
    if (guide) for (const id of new Set(evalCase.turns.flatMap((one) => one.documentIds))) if (await library.files.getMeta(id)) live.add(id);
    const chatNames = Object.fromEntries([...new Set(evalCase.turns.flatMap((one) => one.documentIds))].flatMap((id) => (library.names[id] ? [[id, library.names[id]!]] : [])));
    const sent = guide ? guideMessages(asked, { text: turn.question, attachments }, live, chatNames, units) : [...messages];
    const recorder = runRecorder();
    const guard = new AbortController();
    const most = options.questionInputTokens ?? 1_500_000;
    let spent = 0;
    const listener: typeof recorder.listener = (event) => {
      recorder.listener(event);
      options.onEvent?.(number, event);
      if (event.type !== "request.end") return;
      const used = event.usage?.inputTokens ?? 0;
      spent += used;
      if (options.cap) options.cap.spent += used;
      if (spent > most && !guard.signal.aborted) guard.abort(new Error(`The eval stopped the question: it used ${spent.toLocaleString("en-US")} input tokens, over its ${most.toLocaleString("en-US")}.`));
    };
    const began = Date.now();
    let result: AskResult | undefined;
    let error: string | undefined;
    try {
      result = await askWithFiles(withUnits<AskOptions>({
        files: library.files,
        model: adapter,
        documentIds: turn.documentIds,
        messages: sent,
        ...(guide ? { history: { ...GUIDE_HISTORY } } : {}),
        system: SYSTEM,
        ...(evalCase.budget ? { budget: evalCase.budget } : {}),
        ...(limits ? { limits } : {}),
        // The case's history policy (0.99.17, E1): absent, every stored round goes back full.
        ...(evalCase.history ? { history: evalCase.history } : {}),
        ...(evalCase.onMissingDocuments ? { onMissingDocuments: evalCase.onMissingDocuments } : {}),
        // Streamed, as the chatbot shows answers.
        streamText: true,
        // The facts read what the user sees: citations taken out, with chips (0.99.16, CIT-16). The
        // requests are those of "keep": the model's own text goes back as history.
        citationMarkers: "remove",
        onEvent: listener,
        signal: guard.signal,
        // A replay waits for no retry: the recorded failures come back at once.
        ...(mode === "replay" ? { retry: { sleep: async () => {} } } : {}),
      }, units));
    } catch (thrown) {
      error = replay?.misses[0]?.message ?? (guard.signal.aborted ? String((guard.signal.reason as Error).message) : thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : String(thrown));
    }
    const ms = Date.now() - began;
    const log = recorder.requests();
    options.onQuestion?.(number, { ...(result ? { result } : {}), ...(error !== undefined ? { error } : {}) });
    if (!result) {
      questions.push({ ...empty(number, error ?? "no result"), log, ms, tools: recorder.tools().map((call) => call.tool), calls: recorder.calls() });
      stopped = `not asked: question ${number} ended with an error`;
      continue;
    }
    asked.push({ question: turn.question, ...(attachments.length ? { attachments } : {}), result });
    messages.push(...result.toolTurns);
    // The model's own text goes back as the assistant turn, as the chatbot guide sends it (0.99.13):
    // with citations shown it is `text`, and with them hidden the requests stay those recorded.
    if (result.answered) messages.push({ role: "assistant", text: result.modelText });
    const factContext: FactContext = { ...context, evidence: result.evidence, documentIds: turn.documentIds, ...(result.citations ? { citations: result.citations } : {}) };
    const answer: Answer = {
      text: result.text,
      ...(result.modelText !== result.text ? { modelText: result.modelText } : {}),
      ...(result.anchors ? { anchors: result.anchors.map(({ at, status, kind, sources }) => ({ at, status, kind, sources })) } : {}),
      ...(result.sources ? { sources: result.sources.map(({ key, documentId, from, to, form, locators, seen, reason }): SourceRun => ({ key, ...(documentId !== undefined ? { documentId } : {}), from, to, form, locators, seen, ...(reason !== undefined ? { reason } : {}) })) } : {}),
      ...(result.lineTalk ? { lineTalk: result.lineTalk } : {}),
    };
    const checked = checkAnswer(turn.facts, answer, factContext);
    const passed = checked.passed;
    const tools = recorder.tools().map((call) => call.tool);
    questions.push({
      turn: number,
      answered: result.answered,
      ...checked,
      requests: result.usage.requests,
      inputTokens: result.usage.inputTokens,
      cachedInputTokens: result.usage.cachedInputTokens,
      outputTokens: result.usage.outputTokens,
      thoughtTokens: result.usage.thoughtTokens,
      ms,
      ceilingReached: recorder.notices().includes("budget_reached"),
      citations: citationsOf(result.text, factContext) ?? null,
      tools,
      reads: tools.filter((tool) => tool === "read_document").length,
      wholeReads: tools.filter((tool) => tool === "analyze_whole_document").length,
      log,
      ...(passed ? {} : { excerpt: result.text.trim().slice(0, 400) }),
      answer: result.text,
      ...(answer.modelText !== undefined ? { modelText: answer.modelText } : {}),
      calls: callsOf(result.toolTurns),
      ...(answer.anchors ? { anchors: answer.anchors } : {}),
      ...(answer.sources ? { sources: answer.sources } : {}),
      ...(answer.lineTalk ? { lineTalk: answer.lineTalk } : {}),
    });
  }

  const run: CaseRun = {
    case: evalCase.id, model, mode, run: options.run ?? 1, language: evalCase.language, kinds: evalCase.kinds,
    questions, passed: questions.length > 0 && questions.every((question) => question.passed),
    unitsOff: offUnits(units),
    ...(options.closeAfter !== undefined ? { closeAfter: options.closeAfter } : {}),
    ...(guide ? { guideHistory: true as const } : {}),
  };
  if (mode === "record") {
    const kept: CaseFile = { case: run.case, model, language: run.language, kinds: run.kinds, questions: run.questions, passed: run.passed, unitsOff: run.unitsOff, unitsOn: UNIT_NAMES.filter((name) => units[name]), ...(guide ? { guideHistory: true as const } : {}) };
    writeFileSync(caseFile, `${JSON.stringify(kept, null, 1)}\n`);
  }
  if (mode === "replay" && options.lenient && recorded) {
    for (const question of run.questions) question.ms = recorded.questions[question.turn - 1]?.ms ?? 0;
  }
  if (mode === "replay" && recorded && replay) {
    // Latency is the recording's: a replay takes no time.
    for (const question of run.questions) {
      const before = recorded.questions[question.turn - 1];
      question.ms = before?.ms ?? 0;
      if (before) question.log = before.log;
    }
    if (options.rewriteFacts && !replay.misses.length && !replay.unused().length) {
      const kept: CaseFile = { ...recorded, questions: run.questions, passed: run.passed };
      writeFileSync(caseFile, `${JSON.stringify(kept, null, 1)}\n`);
      recorded = kept;
    }
    run.replayProblems = compare(recorded, run, replay, evalCase);
  }
  return run;
}

/**
 * Checks the facts of a run again on its answers, with the facts of `evalCase` as they are now. A
 * cited-line fact is checked on the answer's sources when the run kept them (0.99.16), else keeps
 * its status: the evidence is not kept. An answer of an earlier version holds its citations: its
 * facts then read it as the citations' numbers taken out, close to the text the user sees.
 */
export function recheckRun(run: CaseRun, evalCase: EvalCase, context: Omit<FactContext, "evidence">): CaseRun {
  const questions = run.questions.map((question) => {
    const turn = evalCase.turns[question.turn - 1];
    if (!turn || question.answer === undefined || question.error) return question;
    const answer: Answer = {
      text: question.answer,
      ...(question.modelText !== undefined ? { modelText: question.modelText } : {}),
      ...(question.anchors ? { anchors: question.anchors } : {}),
      ...(question.sources ? { sources: question.sources } : {}),
      ...(question.lineTalk ? { lineTalk: question.lineTalk } : {}),
    };
    const checked = checkAnswer(turn.facts, answer, { ...context, evidence: [], documentIds: turn.documentIds }, question.facts);
    const { excerpt: _excerpt, ...rest } = question;
    return { ...rest, ...checked, ...(checked.passed ? {} : { excerpt: question.answer.trim().slice(0, 400) }) };
  });
  return { ...run, questions, passed: questions.length > 0 && questions.every((question) => question.passed) };
}

/**
 * What differs between a replay and its recording: a request that missed, recordings left over, a
 * fact that held and no longer does, facts that changed since the recording, a case of kind
 * "whole-read" whose recording made no whole read, and (0.99.13) a case listed in `failsOn` for the
 * model whose recorded answer passes every fact.
 */
function compare(recorded: CaseFile, run: CaseRun, replay: ReturnType<typeof replayFetch>, evalCase: EvalCase): string[] {
  const problems: string[] = [];
  if (evalCase.kinds.includes("whole-read") && (evalCase.wholeReadOn ?? [run.model]).includes(run.model)) {
    const parts = recorded.questions.reduce((total, question) => total + question.log.filter((request) => request.purpose === "part").length, 0);
    const wholeReads = recorded.questions.reduce((total, question) => total + question.wholeReads, 0);
    if (!wholeReads || !parts) problems.push(`no whole read: case "${run.model}/${run.case}" is of kind "whole-read", and its recording holds ${wholeReads} whole reads and ${parts} part reads. Record it again, or change the case so that it needs a whole read.`);
  }
  if (replay.misses[0]) problems.push(replay.misses[0].message);
  const unused = replay.unused();
  if (!replay.misses.length && unused.length) problems.push(`requests changed: re-record. Case "${run.model}/${run.case}": the replay made fewer requests than were recorded (recordings ${unused.join(", ")} were not asked for).`);
  for (const [index, before] of recorded.questions.entries()) {
    const now = run.questions[index];
    if (!now) {
      problems.push(`question ${index + 1} was not asked`);
      continue;
    }
    if (before.error === undefined && now.error !== undefined && !replay.misses.length) problems.push(`question ${index + 1} ended with an error it did not have when recorded: ${now.error}`);
    const words = (facts: FactResult[]) => facts.map((fact) => fact.fact).join("\n");
    if (now.error === undefined && before.error === undefined && words(before.facts) !== words(now.facts)) {
      problems.push(`facts changed: question ${index + 1} of case "${run.model}/${run.case}" has other facts than when it was recorded. Check them on the recorded answers with npm run eval:recheck (see CONTRIBUTING.md).`);
      continue;
    }
    for (const [at, fact] of before.facts.entries()) {
      if (fact.status === "pass" && now.facts[at]?.status === "fail") problems.push(`question ${index + 1}: the fact "${fact.fact}" held when recorded and does not now (${now.facts[at]!.detail ?? ""})`);
    }
  }
  // Stale only when what the model wrote holds too (0.99.16, CIT-16): a wrong row the hider took out
  // of the text is still in modelText, which goes back as history.
  if (evalCase.failsOn && Object.hasOwn(evalCase.failsOn, run.model) && run.passed && run.questions.every((question) => question.modelPassed !== false) && !replay.misses.length) {
    problems.push(`known to fail, and passes: case "${run.model}/${run.case}" is in failsOn for ${run.model}, and its recorded answer passes every fact, on the text shown and on what the model wrote. Take it out of failsOn in evals/cases.ts.`);
  }
  return problems;
}
