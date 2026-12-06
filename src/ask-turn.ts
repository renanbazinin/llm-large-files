// One tool turn of a question (`askWithFiles`), and the tool set its turns call: the calls of a
// reply are planned (which run, which are refused, which are already shown), given their share of
// the room, run together, put to `onToolResult`, fitted to the room, and answered in call order,
// with their events and their evidence. One of the units `ask()` was split into in 0.99.17
// (src/ask.ts): the code is the one that stood there.
import type { AskOptions, ToolResultContext, ToolResultVerdict } from "./ask.js";
import { scaleOf, shownValue, type QuestionPlan, type RunState } from "./ask-plan.js";
import type { AnswerText } from "./ask-text.js";
import { CHARACTERS_PER_TOKEN, type Conversation } from "./ask-conversation.js";
import { retryMessage, type LoopCounts, type ModelRequests } from "./ask-requests.js";
import type { QuestionBudget } from "./ask-budget.js";
import { describedVerdict } from "./card-hook.js";
import { deadlineOption } from "./deadline.js";
import { eventErrorOf, noteModelFailure, type ToolOutcome } from "./events.js";
import { evidenceOf, type Evidence, type RefusedRead } from "./evidence.js";
import { until } from "./http.js";
import { GIVEN_BUDGET } from "./library.js";
import { inTurn, Limiter, TURN_TAKEN, WAITS_FOR_TURN } from "./limiter.js";
import { locatorTextOf, readLinesOf } from "./locator-text.js";
import { reportsInput, type ModelReply, type ModelRequest, type ModelToolRound, type ToolAnswer, type ToolCall } from "./model.js";
import { canBeReadWhole, questionTools } from "./plan.js";
import { MOST_READ_CHARACTERS, READ_CAP } from "./read-tool.js";
import { pagesShown } from "./request-meter.js";
import { estimateTokens , sliceWhole } from "./text.js";
import { eventErrorTextOf, failureKind, fitAnswer, LEAST_RESULT_CHARACTERS, MAX_WHOLE_DOCUMENT_READS, labelText, repeatedFailureHint, stepLine, TOOL_NAMES, toolCallKey, unknownToolName } from "./tools.js";
import { toolSummaryOf } from "./tool-summary.js";
import { inSpan } from "./spans.js";
import { englishTexts } from "./ui-texts.js";
import type { Budget, CallLabel, DocumentMeta, GenerateText, PartReadContext, ToolCallHooks, ToolCallLimits, ToolOutput, ToolRequestEnd, ToolRequestHandle, ToolRequestStart, ToolResult, ToolSummary } from "./types.js";
import { showsRows } from "./workbook-view.js";

/** The tools whose results show a workbook's lines without "N|" (decision 61). */
const ROWS_TOOLS = new Set<string>([TOOL_NAMES.read, TOOL_NAMES.search, TOOL_NAMES.overview]);

/**
 * What `onToolResult` returned, checked: undefined, `{ result }` with a result that is an object
 * (and `keepFiles`, when it is there, a boolean), or `{ reject }` with a string. A verdict with a
 * `result` is a result, whatever else it holds. Anything else ends the question: the hook is there
 * to keep something from the model, and a mistake in it must not let the result through.
 */
function checkedVerdict(verdict: unknown): ToolResultVerdict | undefined {
  if (verdict === undefined) return undefined;
  if (verdict !== null && typeof verdict === "object") {
    if (Object.hasOwn(verdict, "result")) {
      const { result, keepFiles } = verdict as { result: unknown; keepFiles?: unknown };
      if (keepFiles !== undefined && typeof keepFiles !== "boolean") {
        throw new TypeError(`onToolResult returned keepFiles ${shownValue(keepFiles)}: it must be true or false.`);
      }
      if (result !== null && typeof result === "object" && !Array.isArray(result)) return { result: result as ToolResult, ...(keepFiles === true ? { keepFiles } : {}) };
    } else if (Object.hasOwn(verdict, "reject")) {
      const { reject } = verdict as { reject: unknown };
      if (typeof reject === "string") return { reject };
    }
  }
  // Never quoted: a verdict is often text of the document, and the error reaches run.error (principle 9).
  throw new TypeError(`onToolResult returned ${describedVerdict(verdict)}: it must return { result }, { reject: "why" } or undefined.`);
}

/** Tool calls of one turn that run at the same time. */
const CALLS_AT_ONCE = 4;
/** With less room than this for its result, a call is not run. */
const LEAST_ROOM_CHARACTERS = 1_500;

/**
 * The characters of a document's text for each token of the estimate, as its ingest counted them,
 * from 0.8 to 4: about 0.9 for a table of numbers, 1.4 for a service log, 1.9 for Hebrew prose.
 * The JSON of a tool result that quotes the text comes to about the same. `CHARACTERS_PER_TOKEN`
 * when the metadata does not say. New in 0.10.0.
 */
function charactersPerToken(meta: Pick<DocumentMeta, "characters" | "estimatedTokens"> | undefined): number {
  const ratio = meta && meta.estimatedTokens > 0 ? meta.characters / meta.estimatedTokens : Number.NaN;
  return Number.isFinite(ratio) ? Math.min(4, Math.max(0.8, ratio)) : CHARACTERS_PER_TOKEN;
}

/** The tokens of room a tool result takes in a request, as the request meter counts an answer. */
const resultTokens = (result: ToolResult): number => estimateTokens(JSON.stringify(result)) + 8;

/**
 * `result` cut to `tokens` of room (`resultTokens`): by `fitAnswer`, to the characters its own
 * characters per token give, and a little less again while it is still over. Never below
 * `LEAST_RESULT_CHARACTERS`.
 */
function cutToTokens(result: ToolResult, tokens: number): ToolResult {
  const json = JSON.stringify(result);
  const perToken = json.length / Math.max(1, resultTokens(result));
  let characters = Math.max(LEAST_RESULT_CHARACTERS, Math.floor(tokens * perToken));
  let cut = fitAnswer(result, characters);
  for (let tries = 0; tries < 4 && resultTokens(cut) > tokens && characters > LEAST_RESULT_CHARACTERS; tries++) {
    characters = Math.max(LEAST_RESULT_CHARACTERS, Math.floor(characters * 0.85));
    cut = fitAnswer(result, characters);
  }
  return cut;
}

const NO_ROOM = "Not run: there is no room left in this conversation for another tool result. Answer now, from what the tools returned so far.";
/** The answer to a call of a tool the question does not have: it is not run, and takes no room. New in 0.10.0. */
const unknownTool = (name: string, tools: string[]) => `Unknown tool ${unknownToolName(name)}. The tools are: ${tools.join(", ")}.`;
/** Why a request of a whole-file read that its read left behind ended with its call. */
const CALL_ENDED = "The tool call ended before this request did.";

/**
 * Shares `room` among tool calls whose results may be up to `caps` characters. A character of the
 * result of call i takes `rates[i]` of the room (1 when `rates` is left out: the room is in
 * characters; since 0.10.0 the loop gives it in tokens, and each call the tokens a character of its
 * document takes). A call gets no more than its cap, and the others split what it leaves. Calls
 * that cannot each get `LEAST_ROOM_CHARACTERS` (or their cap, when it is smaller) are not run, the
 * last ones first: their share is undefined. The shares are in characters.
 */
export function shareRoom(caps: number[], room: number, rates?: number[]): Array<number | undefined> {
  const rate = (index: number) => rates?.[index] ?? 1;
  const least = (cap: number, index: number) => Math.min(cap, LEAST_ROOM_CHARACTERS) * rate(index);
  let count = caps.length;
  let needed = caps.reduce((sum, cap, index) => sum + least(cap, index), 0);
  while (count > 0 && needed > room) {
    count--;
    needed -= least(caps[count]!, count);
  }
  const shares: Array<number | undefined> = caps.map(() => undefined);
  // The smallest caps first: each call takes its cap or an even share of what is left, whichever is less.
  const order = caps.slice(0, count).map((cap, index) => ({ cap: cap * rate(index), index })).sort((left, right) => left.cap - right.cap);
  let left = Math.max(0, Math.floor(room));
  order.forEach(({ cap, index }, position) => {
    const share = Math.min(cap, Math.floor(left / (order.length - position)));
    // A call given its whole cap gets the cap as it is, not as it comes back from the rate.
    shares[index] = share === cap ? caps[index]! : Math.floor(share / rate(index));
    left -= share;
  });
  return shares;
}

/**
 * The tool set of one question, and what its turns ask of it. The whole-file reads are the work
 * of the model that explores: each of their requests is counted in the question's usage, and
 * takes a turn of the library's model requests when it limits them. `halt` stops its calls.
 */
export function openTools(options: AskOptions, state: RunState, plan: QuestionPlan, out: AnswerText, halt: AbortController) {
  const { texts } = plan;
  const { files } = options;
  const { limits, usage, modelSlot, deadline, budget, access, pageImages, prepared, searchable, viewable, toolable, toolModel } = plan;
  const { tracker } = out;
  // Reading a whole file in parts is exploring too: the explorer model's work, when there is one.
  // Bound to its adapter: a class with a `generateText` method that uses `this` keeps it.
  const partReader = options.wholeDocumentAnalysis === false ? undefined : toolModel.generateText?.bind(toolModel);
  const generate: GenerateText | undefined = partReader && Object.assign(async (whole: Parameters<GenerateText>[0]) => {
    // The read's hook for an attempt that has its turn (with the library's limit): not the part reader's.
    const { [TURN_TAKEN]: taken, ...part } = whole as Parameters<GenerateText>[0] & { [TURN_TAKEN]?: () => void };
    let reported = false;
    // What the request sends, in the reader's tokens: counted for a request whose usage does not
    // give its input, so that `limits.inputTokens` sees it. Worked out only then.
    const estimate = () => (estimateTokens(part.system) + estimateTokens(part.prompt)) * scaleOf(toolModel);
    // A turn of the library's model requests for each attempt; one still waited for at the cut-off gives up (E23).
    const reading = () => {
      taken?.();
      return partReader({
        ...part,
        onUsage: (used) => {
          reported = true;
          usage.add(toolModel.id, used, reportsInput(used) ? undefined : estimate());
          part.onUsage?.(used);
        },
      });
    };
    // In a turn, the attempt ends when the read's signal aborts, whether the part reader stops or
    // not (the signal is optional to it): the turn is given back then, as a chat request's is.
    // Inside the application's span, when it traces (`withSpan`, 0.99.18), as a request of the chat is.
    const text = await inSpan(options.withSpan, () => ({ kind: "request", model: toolModel.id, role: "reader" }), () => inTurn(modelSlot, state, part.signal, modelSlot ? () => until(reading(), part.signal) : reading, modelSlot && deadline ? deadline.signal : undefined));
    // A part reader that does not report its usage (`onUsage` is optional) still made a request,
    // and `limits.requests` counts it.
    if (!reported) usage.add(toolModel.id, undefined, estimate());
    return text;
  }, modelSlot ? { [WAITS_FOR_TURN]: true } : {});
  // The tables sent whole are read by the tools too. Their question declares exactly the tools it
  // needs (`questionTools`): search_document, read_document and aggregate_table for them, never
  // get_document_overview or analyze_whole_document, which refuses a file sent whole if it is
  // called. With no such table, the tool set of 0.9.
  const declare = toolable.length > 0
    ? { declare: questionTools({ searchable, toolable, viewable }, generate !== undefined && searchable.some((meta) => canBeReadWhole(meta, budget))), inline: prepared.plan.inline.map((meta) => meta.id) }
    : {};
  const tools = files.tools([...searchable, ...toolable], {
    // The owner and scope the store holds are checked against the question's own, not against
    // the metadata handed in.
    access,
    ...(generate ? { generate } : {}),
    onProgress: (event) => options.onActivity?.(texts.activity(event.detail ? texts.progress(event.detail) : event.message)),
    signal: halt.signal,
    ...(viewable.length > 0 ? { viewPages: viewable, ...(pageImages ? { pageImages } : {}) } : {}),
    maxWholeDocumentReads: limits.wholeDocumentReads ?? MAX_WHOLE_DOCUMENT_READS,
    ...(options.retry ? { retry: options.retry } : {}),
    // The deadline the whole-file reads keep to (E23, 0.99.17).
    ...deadlineOption(deadline),
    budget,
    ...declare,
  });
  tracker?.read(locatorTextOf(tools));
  const declarations = tools.declarations;
  // E7 (since 0.99.17): a read's cap grows with the room left, when neither the question nor
  // the library (`GIVEN_BUDGET`; one of your own is taken to have given it) gave toolResultCharacters.
  const givenOfLibrary = (files as { [GIVEN_BUDGET]?: () => Partial<Budget> })[GIVEN_BUDGET];
  const readsGrow = options.budget?.toolResultCharacters === undefined && typeof givenOfLibrary === "function" && givenOfLibrary().toolResultCharacters === undefined;
  /** The documents a tool call found gone, told once each ("document_gone"). */
  const gone = new Set<string>();
  /** The file name of a document of the question, as the plan has it. */
  const metaOf = (id: unknown): DocumentMeta | undefined => (typeof id === "string" ? [...searchable, ...toolable, ...viewable].find((meta) => meta.id === id) : undefined);
  const showsRowsOf = (meta: DocumentMeta | undefined) => meta !== undefined && showsRows(meta);
  const nameOf = (id: string): string | undefined => metaOf(id)?.name;
  /**
   * A call as one line of plain text, in English. An unknown tool's name is quoted and cut: no
   * step starts with what the model chose, at any length. A read's summary is told from this one,
   * whatever the question's pack: whether it got the range its label names.
   */
  const englishLabelOf = (call: ToolCall): string => stepLine(tools.has(call.name) ? tools.describe(call.name, call.args) : `Call ${unknownToolName(call.name)}`);
  /**
   * The same in the words of the question's pack (`AskOptions.texts`, since 0.99.18): the label of
   * the call's events, of its step and of `onActivity`. A tool set of your own that gives no
   * `label` keeps its English one.
   */
  const labelOf = (call: ToolCall): string => {
    if (texts === englishTexts) return englishLabelOf(call);
    const data: CallLabel | undefined = tools.has(call.name) ? tools.label?.(call.name, call.args) : { tool: "unknown", name: sliceWhole(call.name, 64) };
    return data ? stepLine(labelText(texts, data)) : englishLabelOf(call);
  };

  return { tools, declarations, readsGrow, gone, metaOf, showsRowsOf, nameOf, labelOf, englishLabelOf };
}

/** The tool set of a question, as its turns use it. */
export type QuestionTools = ReturnType<typeof openTools>;

/** What the tool loop of a question keeps from one turn to the next. */
export type LoopState = LoopCounts & {
  /** True once a call of a turn found no room for its result: the tool turns end. */
  outOfRoom: boolean;
  /** The tool and mode of the calls that failed last, and how many failed in a row. */
  failing: { kind: string; count: number } | undefined;
};

/** The units of one question, as its tool turns and its closing request use them. */
export type Question = {
  options: AskOptions;
  state: RunState;
  plan: QuestionPlan;
  out: AnswerText;
  talk: Conversation;
  requests: ModelRequests;
  cost: QuestionBudget;
  toolset: QuestionTools;
  /** The system instruction of the requests that use the tools. */
  toolSystem: string;
  /** Stops the tool calls of the question: its own signal does, and a turn that fails. */
  halt: AbortController;
  loop: LoopState;
};

/**
 * `late`: a whole-file read, whose answer is fitted to the room once the other results of the
 * turn are in. `pointer`: the result of a call whose result is already in the conversation;
 * `earlier` when that is the result of an earlier turn, which room may still be made from.
 */
type Planned = { call: ToolCall; label: string; refusal?: string; pointer?: ToolResult; earlier?: boolean; twinOf?: number; own?: number; limits?: ToolCallLimits; late?: boolean };

/**
 * The application's say on what the model gets (`onToolResult`): each call's verdict, asked
 * for as soon as its result is in, so that the hooks of a turn run at the same time. They are
 * applied in `runToolTurn`, in call order, before the result is fitted to the room in the request, and
 * before the evidence, the step and the events, which all tell what the model was sent.
 * `raw` is what the tool returned; `output`, what the hook let through. A call made twice in
 * the turn is given the verdict of its first (`copied`): no pointer to a result the hook
 * replaced or rejected. A hook that fails ends the turn at once.
 */
type Judged = { raw: ToolOutput; output: ToolOutput; judged?: ToolOutcome; copied?: boolean };

/**
 * Plans the calls of a turn: which are run, refused, or answered with a pointer to a result
 * already shown, and the room each result may take. Older results are shortened for it.
 * `left` is the room of the turn's results, in tokens; `given`, the share of each call that runs.
 */
function planCalls(q: Question, reply: ModelReply, pending: ModelToolRound): { planned: Planned[]; left: number; given: Map<number, number> } {
  const { plan, out, talk, cost, toolset, loop } = q;
  const { limits, usage, canPoint, canShrink, texts } = plan;
  const { step, notice } = out;
  const { room, shortenInOrder, shownBefore } = talk;
  const { maxCalls, tooCostly, wholeReadRequests } = cost;
  const { tools, declarations, readsGrow, metaOf, labelOf } = toolset;
  // Every call must be answered, but not every call is run: a turn of sixty reads would build
  // a request that no model accepts, and a file can ask a model for exactly that.
  const run = reply.calls.slice(0, maxCalls);
  // E7: a read may take an eighth of the room left, in its document's characters, up to
  // MOST_READ_CHARACTERS, when that is more than the tool set's cap. At most eight calls a
  // turn by default, so the caps of a turn stay within the room, as before.
  const readRoom = readsGrow ? Math.max(0, room(pending, [])) : 0;
  const most = (call: ToolCall): number => {
    const own = tools.resultCharacters(call.name);
    if (!readsGrow || call.name !== TOOL_NAMES.read) return own;
    return Math.max(own, Math.min(MOST_READ_CHARACTERS, Math.floor((readRoom / 8) * charactersPerToken(metaOf(call.args.document_id)))));
  };

  const reserved = { inputTokens: 0, requests: 0, reads: new Map<string, number>() };
  /** The first call of this turn with each key: the same call made again in the turn is not run twice. */
  const seen = new Map<string, number>();
  const planned = run.map((call, index): Planned => {
    const label = labelOf(call);
    // A call that did not arrive whole is not run: the model is told, and can send it again.
    if (call.problem) return { call, label, refusal: call.problem };
    // Nor a call of a tool the question does not have: it is told which there are, and its
    // answer takes no room (a turn of unknown calls made room for each of them, at the cap of
    // a result, and shortened the results of earlier turns for nothing).
    if (!tools.has(call.name)) return { call, label, refusal: unknownTool(call.name, declarations.map((declaration) => declaration.name)) };
    // A look at pages returns a file and a few words: the file has its own room, worked out when it runs.
    if (call.name === TOOL_NAMES.view) return { call, label };
    // A read that counts from the end is keyed by the lines it reads (since 0.99.17).
    const key = toolCallKey(call.name, call.args, metaOf(call.args.document_id)?.lines);
    if (key !== undefined && canPoint) {
      const twin = seen.get(key);
      if (twin !== undefined) return { call, label, twinOf: twin, pointer: { already_shown: true, note: `Not run: call ${twin + 1} of this turn is the same call, and its result is next to this one. Use it.` } };
      seen.set(key, index);
    }
    const pointer = shownBefore(call);
    if (pointer) return { call, label, pointer, earlier: true };
    const cost = tooCostly(call, reserved);
    if (cost.refusal) return { call, label, refusal: cost.refusal };
    return { call, label, ...(cost.own !== undefined ? { own: cost.own } : {}) };
  });
  // The requests each whole-file read of the turn may make, once all of them are reserved: its
  // own, and an even share of what the question has left over them (a part read as two halves
  // takes one more). Together they never pass limits.requests.
  const reads = planned.filter((plan) => plan.own !== undefined);
  if (limits.requests !== undefined && reads.length > 0) {
    const slack = Math.max(0, limits.requests - usage.totals.requests - 1 - reserved.requests);
    for (const plan of reads) plan.limits = { ...plan.limits, maxRequests: plan.own! + Math.floor(slack / reads.length) };
  }
  // A read of lines points at a whole read of its file only when the question would start one
  // on the next turn, past the whole reads of this turn: each is told the requests one may make.
  for (const plan of planned) {
    if (plan.refusal || plan.call.name !== TOOL_NAMES.read) continue;
    const most = wholeReadRequests(plan.call, reserved, pending);
    if (most !== undefined) plan.limits = { ...plan.limits, maxRequests: most };
  }
  // The calls that return text, and the most they may return: a call that is refused, or
  // answered with a pointer to what is already shown, needs no room.
  const returnsText = (plan: Planned) => !plan.refusal && !plan.pointer && plan.call.name !== TOOL_NAMES.view;
  // The room is in tokens, and each result takes those of its document's characters.
  const rateOf = (call: ToolCall) => 1 / charactersPerToken(metaOf(call.args.document_id));
  let left = 0;
  let dropped = false;
  // Older results are shortened, in the order of `shortenInOrder`, until the calls have the room
  // they need. A result that was shortened is no longer shown in full: a call that pointed to it
  // is run after all, and needs room of its own, so the room is counted again with it, and the
  // shortening goes on from where it stopped. Until 0.99.10 it was not counted: such a call
  // shared the room made for the others, and was cut, or not run, while older rounds could
  // still be shortened.
  for (;;) {
    const sized = planned.filter(returnsText);
    const sizedRates = sized.map((plan) => rateOf(plan.call));
    const needed = sized.reduce((sum, plan, index) => sum + most(plan.call) * sizedRates[index]!, 0);
    left = room(pending, sizedRates);
    let shortened = false;
    // E5: in the order of `shortenInOrder`, the last round and, until the end, the kept whole reads left.
    const enough = () => room(pending, sizedRates) >= needed;
    if (canShrink && left < needed && shortenInOrder(enough, enough, true)) {
      shortened = true;
      left = room(pending, sizedRates);
    }
    if (!shortened) break;
    dropped = true;
    let unpointed = false;
    for (const plan of planned) {
      if (!plan.earlier) continue;
      const pointer = shownBefore(plan.call);
      if (pointer) {
        plan.pointer = pointer;
      } else {
        delete plan.pointer;
        delete plan.earlier;
        unpointed = true;
      }
    }
    if (!unpointed) break;
  }
  if (dropped) step(texts.notice({ code: "results_shortened" }), "results_shortened");
  const runsNow = planned.filter(returnsText);

  // The room is shared by those calls. A result is most often far smaller than its cap, so a call
  // that was given its whole cap first could leave none for the next ones, and a turn of small
  // searches ended the question.
  const runRates = runsNow.map((plan) => rateOf(plan.call));
  const shares = shareRoom(runsNow.map((plan) => most(plan.call)), left, runRates);
  /** The tokens of room each call that runs was given, by its index in the turn. */
  const given = new Map<number, number>();
  runsNow.forEach((plan, index) => {
    const share = shares[index];
    const cap = most(plan.call);
    if (share !== undefined) given.set(planned.indexOf(plan), share * runRates[index]!);
    if (share === undefined) {
      if (!loop.outOfRoom) notice("no_room", texts.notice({ code: "no_room" }));
      loop.outOfRoom = true;
      plan.refusal = NO_ROOM;
    } else if (plan.call.name === TOOL_NAMES.analyze) {
      // The answer of a whole-file read cannot be asked for again. It is not cut to an even share
      // up front: it gets all the room the other results of the turn leave, once they are in.
      plan.late = true;
    } else if (share < cap) {
      plan.limits = { ...plan.limits, maxResultCharacters: share };
    }
    // The cap of a read grown with the room, told to the tool set.
    if (share !== undefined && cap > tools.resultCharacters(plan.call.name)) plan.limits = { ...plan.limits, [READ_CAP]: cap } as ToolCallLimits;
  });
  // A call made twice in the turn whose first was refused (no room, or not whole) is refused the
  // same way: there is no result next to it to use.
  for (const plan of planned) {
    const source = plan.twinOf === undefined ? undefined : planned[plan.twinOf];
    if (source?.refusal) {
      plan.refusal = source.refusal;
      delete plan.pointer;
    }
  }
  return { planned, left, given };
}

/**
 * The events of a turn's calls: each call's start and end, the model requests of a whole-file
 * read, and what its listeners are told while it runs. `listenerError` is the first throw of a
 * listener told while a read ran; `pagesBusy`, whether a look of this turn was told the server is busy.
 */
function turnReporter(q: Question, reply: ModelReply, round: number) {
  const { options, state, plan, out, toolset, halt } = q;
  const { signal } = options;
  const { events } = state;
  const { toolModel, texts } = plan;
  const { notice } = out;
  const { gone, nameOf } = toolset;
  /** The name of a document for a notice, when it has one. */
  const named = (id: string): { file?: string } => {
    const name = nameOf(id);
    return name !== undefined ? { file: name } : {};
  };
  // Each call of the turn, those over `maxCalls` too, has an id for its events, in call order.
  const callIds = reply.calls.map(() => `call_${++state.calls}`);
  /**
   * The calls of this turn whose `tool.start` went out and whose `tool.end` has not, by index:
   * when each started, and how to end the requests of a whole-file read still under way.
   */
  const openCalls = new Map<number, { began: number; requests: Set<(error: unknown) => void> }>();
  /** True once the turn failed (the question was stopped): nothing more of it is reported. */
  let turnFailed = false;
  /**
   * The first throw of a listener told of a whole-file read while it runs (`onEvent`,
   * `onActivity`). It must reach the caller, not become the read's own failure: the calls of the
   * question stop, and the turn ends with it.
   */
  let listenerError: { error: unknown } | undefined;
  const tell = (told: () => void) => {
    try {
      told();
    } catch (error) {
      if (listenerError) return;
      listenerError = { error };
      halt.abort(error);
    }
  };
  const startTool = (index: number, call: ToolCall, label: string) => {
    if (turnFailed) return;
    openCalls.set(index, { began: Date.now(), requests: new Set() });
    if (!events.active) return;
    events.emit({
      type: "tool.start",
      callId: callIds[index]!,
      ...(call.id !== undefined ? { providerCallId: call.id } : {}),
      tool: call.name,
      args: call.args,
      label,
      ...(typeof call.args?.document_id === "string" ? { documentId: call.args.document_id } : {}),
      round,
    });
  };
  /**
   * `sent`: the result as the model gets it. `line`: the step, as `onStep` got it. `told`: what
   * the event says of an error that quotes the document, in place of `sent.error` (since 0.99.13).
   */
  const endTool = (index: number, outcome: ToolOutcome, sent: ToolResult, line?: string, shown?: Evidence, told?: string, summary?: ToolSummary) => {
    const open = openCalls.get(index);
    openCalls.delete(index);
    // A request of a whole-file read that its read left behind ends before its call does.
    for (const end of [...open?.requests ?? []]) end(new Error(CALL_ENDED));
    if (!events.active || turnFailed) return;
    events.emit({
      type: "tool.end",
      callId: callIds[index]!,
      outcome,
      ms: open ? Date.now() - open.began : 0,
      ...(line !== undefined ? { step: line } : {}),
      ...(shown ? { evidence: { ...shown, callId: callIds[index]! } } : {}),
      ...(summary ? { summary } : {}),
      resultCharacters: JSON.stringify(sent).length,
      ...(typeof sent.error === "string" ? { error: told ?? sent.error } : {}),
      ...(options.eventResults === true ? { result: sent } : {}),
    });
  };
  /** Ends every call of the turn still open, and its requests, in call order, when the turn failed. */
  const failTurn = (error: unknown) => {
    const open = [...openCalls].sort(([first], [second]) => first - second);
    openCalls.clear();
    turnFailed = true;
    const why = events.active ? eventErrorOf(error).message : "";
    for (const [index, call] of open) {
      for (const end of [...call.requests]) end(error);
      if (!events.active) continue;
      events.emit({ type: "tool.end", callId: callIds[index]!, outcome: "error", ms: Date.now() - call.began, error: why, resultCharacters: 0 });
    }
  };
  /** A model request of a whole-file read, for its events. */
  const readerRequest = (index: number, start: ToolRequestStart): ToolRequestHandle => {
    const open = openCalls.get(index);
    // The call was ended already (the question was stopped): nothing more of it is reported.
    if (!open) return { retry: () => undefined, end: () => undefined };
    const requestId = `req_${++state.requests}`;
    const began = Date.now();
    let ended = false;
    const end = (last: ToolRequestEnd) => {
      if (ended) return;
      ended = true;
      open.requests.delete(abandon);
      tell(() => events.emit({
        type: "request.end",
        requestId,
        ms: Date.now() - began,
        outcome: last.outcome,
        ...(last.usage ? { usage: last.usage } : {}),
        ...(last.error !== undefined ? { error: eventErrorOf(last.error) } : {}),
      }));
    };
    const abandon = (error: unknown) => end({ outcome: "error", error });
    // Before its start goes out: a listener that throws on the start still gets the end.
    open.requests.add(abandon);
    tell(() => events.emit({ type: "request.start", requestId, role: "reader", purpose: start.purpose, model: toolModel.id, callId: callIds[index]!, detail: start.detail }));
    return {
      retry: (retried) => {
        if (!ended && events.active) tell(() => events.emit({ type: "retry", requestId, attempt: retried.attempt, delayMs: retried.delayMs, ...(retried.reason ? { reason: retried.reason } : {}), error: eventErrorOf(retried.error), message: retryMessage(retried, texts) }));
      },
      end: (last) => {
        // The read's own request failed: told as the model's, even with no kind of its own (0.99.13).
        // Not when it ended with why the turn's calls were stopped (a hook or a listener that
        // threw, another call that failed): that error is not the model's.
        const stopped = halt.signal.aborted && last.error === halt.signal.reason;
        if (last.error !== undefined && !signal?.aborted && !stopped) noteModelFailure(last.error);
        end(last);
      },
    };
  };
  /** A look of this turn waited `pageLookWaitMs` and was told the server is busy: the others do not wait (`maxWaitMs`). */
  let pagesBusy = false;
  /**
   * The listeners of one call: its progress goes to `onActivity` as before (in place of the
   * tool set's shared listener) and is told apart by call in the events, with its requests.
   */
  const hooksFor = (index: number): ToolCallHooks => ({
    onProgress: (event) => tell(() => {
      // In the words of the question's pack, when the read says what it tells as data (0.99.18).
      const message = event.detail ? texts.progress(event.detail) : event.message;
      options.onActivity?.(texts.activity(message));
      if (openCalls.has(index)) events.emit({ type: "tool.progress", callId: callIds[index]!, stage: event.kind, done: event.done, total: event.total, message });
    }),
    ...(events.active ? { onRequest: (start: ToolRequestStart) => readerRequest(index, start) } : {}),
    // The application's say on each request of a whole-file read (0.99.18), told which call it is of.
    ...(options.onPartRead ? { onPartRead: (context: PartReadContext) => options.onPartRead!({ ...context, callId: callIds[index]! }) } : {}),
    // Notices of the question, not steps: the call's own step says what the model was told.
    onDocumentGone: (id) => tell(() => {
      if (gone.has(id)) return;
      gone.add(id);
      notice("document_gone", texts.notice({ code: "document_gone", ...named(id) }), [id]);
    }),
    onPagesBusy: (id) => {
      pagesBusy = true;
      tell(() => notice("page_looks_busy", texts.notice({ code: "page_looks_busy", ...named(id) }), [id]));
    },
  });
  return { callIds, startTool, endTool, failTurn, hooksFor, listenerError: () => listenerError, pagesBusy: () => pagesBusy };
}

/** Puts each result of a turn to `onToolResult`, as soon as it is in. */
function judgeOutputs(q: Question, planned: Planned[], outputs: Array<Promise<ToolOutput>>): Array<Promise<Judged>> {
  const { options, halt } = q;
  const hook = options.onToolResult;
  const judgedOutputs: Array<Promise<Judged>> = [];
  for (const [index, { call, refusal, pointer, twinOf }] of planned.entries()) {
    const raw = outputs[index]!;
    let judging: Promise<Judged>;
    if (hook && pointer && twinOf !== undefined) {
      judging = Promise.all([raw, judgedOutputs[twinOf]!]).then(([own, first]): Judged => (first.judged
        ? { raw: own, output: { result: first.output.result, files: [] }, judged: first.judged, copied: true }
        : { raw: own, output: own }));
    } else if (hook && !refusal && !pointer) {
      judging = raw.then(async (own): Promise<Judged> => {
        const context: ToolResultContext = {
          call,
          result: own.result,
          ...(own.files.length > 0 ? { files: own.files } : {}),
          ...(typeof call.args.document_id === "string" ? { documentId: call.args.document_id } : {}),
          ...(options.owner !== undefined ? { owner: options.owner } : {}),
          ...(options.scope !== undefined ? { scope: options.scope } : {}),
          signal: halt.signal,
        };
        let verdict: ToolResultVerdict | undefined;
        try {
          // A hook that does not look at the signal does not hold the question once it is stopped.
          verdict = checkedVerdict(await until(Promise.resolve().then(() => hook(context)), halt.signal));
        } catch (error) {
          halt.abort(error);
          throw error;
        }
        // A replacement goes without the files of the result it replaces (the pages of
        // view_pages), which the hook could not mask, unless the hook says to keep them.
        if (verdict && "result" in verdict) return { raw: own, output: { result: { ...verdict.result, redacted: true }, files: verdict.keepFiles === true ? own.files : [] }, judged: "redacted" };
        if (verdict) return { raw: own, output: { result: { error: verdict.reject }, files: [] }, judged: "refused" };
        return { raw: own, output: own };
      });
    } else {
      judging = raw.then((own): Judged => ({ raw: own, output: own }));
    }
    judging.catch(() => undefined);
    judgedOutputs.push(judging);
  }
  return judgedOutputs;
}

/**
 * Runs the tool calls of `reply`, the reply of tool turn `round`, and adds the round they make
 * to the conversation: every call answered, in call order.
 */
export async function runToolTurn(q: Question, reply: ModelReply, round: number): Promise<void> {
  const { options, state, plan, out, talk, cost, toolset, toolSystem, halt, loop } = q;
  const { events } = state;
  const { meter, toolModel, texts } = plan;
  const { evidence, refusedReads, shownAsRows, tracker, step, readByModel } = out;
  const { messages, rawOwner, viewFor, maxRequestBytes, bytesKeptFree } = talk;
  const { maxTurns, maxCalls, readsSent, sentParts } = cost;
  const { tools, declarations, metaOf, showsRowsOf, nameOf, labelOf, englishLabelOf } = toolset;
  const pending: ModelToolRound = { role: "tools", calls: reply.calls, answers: [], ...(reply.raw !== undefined ? { raw: reply.raw } : {}) };
  if (reply.raw !== undefined) rawOwner.set(pending, toolModel);
  const { planned, left, given } = planCalls(q, reply, pending);
  const report = turnReporter(q, reply, round);
  const { callIds, startTool, endTool, failTurn, hooksFor } = report;
  /** A call that showed the model less than it asked for, or nothing: noted for an audit record (0.99.18). */
  const noteRefused = (index: number, call: ToolCall, outcome: RefusedRead["outcome"]) => {
    const id = typeof call.args?.document_id === "string" && call.args.document_id ? call.args.document_id : undefined;
    const name = id !== undefined ? nameOf(id) : undefined;
    refusedReads.push({ tool: call.name, ...(id !== undefined ? { documentId: id } : {}), ...(name !== undefined ? { document: name } : {}), callId: callIds[index]!, outcome, time: Date.now() });
  };

  // The calls of a turn run together, a few at a time. Looks at pages take their turns, one
  // after another: each is given the room the ones before it left.
  const together = new Limiter(CALLS_AT_ONCE);
  let looks: Promise<unknown> = Promise.resolve();
  // The size of the request as it stands, worked out when the first look at pages in this turn needs it.
  let requestBytes: number | undefined;
  /**
   * A call that runs, inside the application's span when it traces (`withSpan`, 0.99.18): the
   * requests of a whole-file read and the store's reads are that span's children.
   */
  const traced = (index: number, call: ToolCall, run: () => Promise<ToolOutput>): Promise<ToolOutput> => inSpan(
    options.withSpan,
    () => ({ kind: "tool", tool: call.name, callId: callIds[index]!, ...(call.id !== undefined ? { providerCallId: call.id } : {}), ...(typeof call.args?.document_id === "string" ? { documentId: call.args.document_id } : {}) }),
    async (span) => {
      const output = await run();
      span.set({ failed: typeof output.result.error === "string", resultCharacters: JSON.stringify(output.result).length });
      return output;
    },
  );
  const runCall = ({ call, label, refusal, pointer, limits: callLimits }: Planned, index: number): Promise<ToolOutput> => {
    if (refusal || pointer) startTool(index, call, label);
    if (refusal) return Promise.resolve({ result: { error: refusal }, files: [] });
    if (pointer) return Promise.resolve({ result: pointer, files: [] });
    if (call.name === TOOL_NAMES.view) {
      const look = looks.then(async () => {
        halt.signal.throwIfAborted();
        options.onActivity?.(texts.activity(label));
        startTool(index, call, label);
        if (requestBytes === undefined) {
          const waiting: ModelRequest = { system: toolSystem, messages: [...viewFor(toolModel), pending], tools: declarations, toolChoice: "auto" };
          requestBytes = toolModel.requestBytes?.(waiting) ?? meter.estimate(waiting.messages).bytes;
        }
        // Base64 turns three bytes into four characters.
        const limitsNow = {
          maxFileBytes: Math.floor((maxRequestBytes - bytesKeptFree - requestBytes) * 3 / 4),
          maxPages: talk.pagesLeft,
          // A wait that ends busy comes once in a tool turn: after a busy look, the others run only when a turn is free now.
          ...(report.pagesBusy() ? { maxWaitMs: 0 } : {}),
        };
        const output = await traced(index, call, () => until(tools.executeWithFiles(call.name, call.args, limitsNow, hooksFor(index)), halt.signal));
        for (const file of output.files) requestBytes += Math.ceil(file.bytes.length / 3) * 4 + 512;
        if (output.files.length > 0) talk.tookPages(pagesShown(output.result));
        return output;
      });
      looks = look.catch(() => undefined);
      return look;
    }
    return together.acquire(halt.signal).then(async (release) => {
      try {
        // The turn may have failed while this call waited for its slot.
        halt.signal.throwIfAborted();
        options.onActivity?.(texts.activity(label));
        startTool(index, call, label);
        // The question stops when its signal aborts, whether the tool set does or not: a store
        // call that hangs inside a tool of any `LargeFiles` must not hold it.
        return await traced(index, call, () => until(tools.executeWithFiles(call.name, call.args, callLimits, hooksFor(index)), halt.signal));
      } finally {
        release();
      }
    });
  };

  const turnsLeft = loop.outOfRoom ? 0 : maxTurns - round - 1;
  const answers: ToolAnswer[] = [];
  try {
    const outputs: Array<Promise<ToolOutput>> = [];
    for (const [index, plan] of planned.entries()) {
      const output = runCall(plan, index);
      // One that fails (the question was stopped) is reported below, in call order; the others must not go unheard.
      output.catch(() => undefined);
      outputs.push(output);
    }

    const judgedOutputs = judgeOutputs(q, planned, outputs);

    /**
     * The room of each whole-file read of the turn: what the other results left, shared among the
     * reads, the smaller answers first. Worked out when the first of them is reached, by which time
     * the other calls, which are quick, have most often returned.
     */
    let lateRoom: Map<number, number> | undefined;
    const roomOfReads = async (): Promise<Map<number, number>> => {
      const sizes = await Promise.all(judgedOutputs.map(async (judging) => resultTokens((await judging).output.result)));
      const reads = planned.flatMap((plan, index) => (plan.late ? [index] : []));
      let free = left - sizes.reduce((sum, size, index) => sum + (planned[index]!.late ? 0 : size), 0);
      const shares = new Map<number, number>();
      [...reads].sort((first, second) => sizes[first]! - sizes[second]!).forEach((index, position) => {
        const share = Math.min(sizes[index]!, Math.floor(free / (reads.length - position)));
        shares.set(index, share);
        free -= share;
      });
      return shares;
    };

    /**
     * The tokens the results of this turn took so far, of the calls that were given room and are
     * not whole-file reads (those are fitted to what the others left, above), and of those the
     * hook replaced. A result is cut when it would take more than the room leaves it once the
     * calls after it, and the reads, have their shares: the room shared by characters is a
     * guess, a tool set of your own may not keep to `maxResultCharacters`, and a hook may return
     * more than the tool did.
     */
    let took = 0;
    const roomFor = (index: number): number => {
      let others = 0;
      for (const [other, tokens] of given) if (other > index || planned[other]!.late) others += tokens;
      return left - took - others;
    };

    /**
     * What the step and the events of each call say of an error that quotes the document (the
     * column names of a table, the sheet names of a workbook), by index: the library's words,
     * while the model gets the error whole (since 0.99.13).
     */
    const toldErrors: Array<string | undefined> = [];
    // The answers in call order. Each call's `tool.end` goes out here, in the same order.
    for (const [index, { call, label, late, refusal, pointer, twinOf }] of planned.entries()) {
      const { raw, output: judgedOutput, judged, copied } = await judgedOutputs[index]!;
      if (report.listenerError()) throw report.listenerError()!.error;
      // A hook of a later call failed: nothing more of the turn reaches the model.
      if (halt.signal.aborted) throw halt.signal.reason;
      loop.callsAnswered++;
      // A whole-file read that sent its parts counts against `wholeReadsPerQuestion`, whatever the hook made of its answer.
      if (!refusal && !pointer && sentParts(call, raw.result)) {
        const id = String(call.args.document_id);
        readsSent.set(id, (readsSent.get(id) ?? 0) + 1);
        // A read that could not read some of its parts, after their retries, tells the page so
        // (since 0.99.13): read from what the tool returned, whatever the hook made of it.
        const failed = raw.result.parts_that_failed ?? raw.result.parts_failed;
        const parts = raw.result.parts_read;
        if (!copied && typeof failed === "number" && failed > 0 && typeof parts === "number") {
          const name = nameOf(id);
          events.emit({ type: "notice", code: "read_incomplete", message: texts.notice({ code: "read_incomplete", failed, parts, ...(name !== undefined ? { file: name } : {}) }), display: "none", documentIds: [id], counts: { failed, parts } });
        }
      }
      let output = judgedOutput;
      if (late) {
        lateRoom ??= await roomOfReads();
        const share = lateRoom.get(index)!;
        if (resultTokens(output.result) > share) output = { ...output, result: cutToTokens(output.result, share) };
      } else if (given.has(index) || judged) {
        const fits = roomFor(index);
        if (resultTokens(output.result) > fits) output = { ...output, result: cutToTokens(output.result, fits) };
        took += resultTokens(output.result);
      }
      // A cut replacement is still a replacement.
      if (judged === "redacted" && output.result.redacted !== true) output = { ...output, result: { ...output.result, redacted: true } };
      if (pointer && !copied) {
        const line = step(`${label}${texts.alreadyShown()}`);
        const sent: ToolResult = { ...output.result, tool_turns_left: turnsLeft };
        answers.push({ call, result: sent, files: [] });
        endTool(index, "already_shown", sent, line);
        continue;
      }
      // Two searches in a row that failed in the same mode: the second says to try another way.
      // Read from what the tool returned; the hint goes only to a result the hook kept.
      if (!refusal && !copied) {
        const own = judged ? raw.result : output.result;
        const kind = failureKind(call);
        if (kind === undefined) {
          loop.failing = undefined;
        } else if (typeof own.error === "string") {
          loop.failing = loop.failing?.kind === kind ? { kind, count: loop.failing.count + 1 } : { kind, count: 1 };
          if (loop.failing.count >= 2 && !judged) output = { ...output, result: { ...output.result, error: `${output.result.error} ${repeatedFailureHint(call)}` } };
        } else {
          loop.failing = undefined;
        }
      }
      // Read from the result the tool returned, or the first call's for a copy of its verdict: also
      // when the hook kept the error, or sent a copy of it. Not when the hook refused the call,
      // whose reason is the application's own words.
      const told = typeof output.result.error === "string" && judged !== "refused"
        ? (copied && twinOf !== undefined ? toldErrors[twinOf] : eventErrorTextOf(raw.result))
        : undefined;
      toldErrors[index] = told;
      // What the call found, as data (since 0.99.18): the step is written from it, and `tool.end` carries it.
      const summary = toolSummaryOf(englishLabelOf(call), output.result);
      const line = step(`${label}${texts.summary(summary, typeof output.result.error === "string" ? told ?? eventErrorTextOf(output.result) ?? output.result.error : undefined)}`);
      // A copy of the first call's verdict shows nothing that the first did not. Nor does a
      // look at pages whose pages the hook kept back: the model saw none of them.
      const withheld = raw.files.length > 0 && output.files.length === 0;
      let shown = copied || withheld ? undefined : evidenceOf(call, output.result);
      // A whole-file read read every line, from 1 to the last (CIT-9, 0.99.14): its entry says so,
      // so that `checkCitations` given this evidence marks a line past the end unsupported, as
      // `AskResult.citations` does. What its notes cite, and its parts that failed, go to the
      // chips: from the read's own result, unless the hook replaced it. Since 0.99.17 the entry
      // also gives the failed parts' lines (D20).
      if (shown?.whole === true && call.name === TOOL_NAMES.analyze) {
        const lines = metaOf(shown.documentId)?.lines;
        if (typeof lines === "number" && Number.isFinite(lines) && lines >= 1) shown = { ...shown, lines: [[1, Math.trunc(lines)]] };
        if (!judged) {
          const read = readLinesOf(raw.result);
          tracker?.noteWholeRead(shown.documentId, read);
          if (read && read.failed.length > 0) shown = { ...shown, failedParts: read.failed.map(([from, to]): [number, number] => [from, to]) };
          // Parts not read because no time was left (E23, 0.99.17): never among failedParts.
          if (read?.skipped && read.skipped.length > 0) shown = { ...shown, skippedParts: read.skipped.map(([from, to]): [number, number] => [from, to]) };
        }
      }
      // A workbook's read, search or overview, shown without "N|": an L-number the model writes is then read by decision 61.
      if (shown && ROWS_TOOLS.has(call.name) && showsRowsOf(metaOf(shown.documentId))) shownAsRows.add(shown.documentId);
      // When the model was shown it (0.99.18): the end of the call, on the entry and in its event.
      if (shown) shown = { ...shown, time: Date.now() };
      if (shown) evidence.push({ ...shown, callId: callIds[index]! });
      const sent: ToolResult = { ...output.result, tool_turns_left: turnsLeft };
      answers.push({ call, result: sent, files: output.files });
      const outcome: ToolOutcome = judged ?? (call.problem ? "error" : refusal ? "refused" : typeof output.result.error === "string" ? "error" : "ok");
      if (outcome === "refused" || outcome === "redacted" || outcome === "error") noteRefused(index, call, outcome);
      endTool(index, outcome, sent, line, shown, told, summary);
    }
    // A listener of a read that went on after its call returned (its progress).
    if (report.listenerError()) throw report.listenerError()!.error;
  } catch (error) {
    // The calls of the turn still waiting for a slot, or running, stop.
    halt.abort(error);
    failTurn(error);
    throw error;
  }
  for (const [offset, call] of reply.calls.slice(maxCalls).entries()) {
    loop.callsAnswered++;
    const sent: ToolResult = { error: `Not run: one turn runs at most ${maxCalls} tool calls. Send this call again if you still need it.`, tool_turns_left: turnsLeft };
    answers.push({ call, result: sent, files: [] });
    noteRefused(maxCalls + offset, call, "not_run");
    if (events.active) {
      startTool(maxCalls + offset, call, labelOf(call));
      endTool(maxCalls + offset, "not_run", sent);
    }
  }
  const notRun = reply.calls.length - maxCalls;
  if (notRun > 0) step(texts.notice({ code: "calls_not_run", notRun, most: maxCalls }), "calls_not_run");
  const done: ModelToolRound = { ...pending, answers };
  if (reply.raw !== undefined) rawOwner.set(done, toolModel);
  messages.push(done);
  readByModel(done);
}
