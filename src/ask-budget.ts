// What a question may spend (`askWithFiles`): its tool turns and calls, its ceiling of input
// tokens and of requests, its deadline, and the price of a whole-file read, which is not started
// when it would pass one of them. One of the units `ask()` was split into in 0.99.17
// (src/ask.ts): the code is the one that stood there.
import type { AskOptions } from "./ask.js";
import { count, scaleOf, type QuestionPlan, type RunState } from "./ask-plan.js";
import type { AnswerText } from "./ask-text.js";
import type { Conversation } from "./ask-conversation.js";
import type { ModelRequests } from "./ask-requests.js";
import { DEFAULT_INPUT_TOKENS } from "./budget.js";
import { evidenceOf } from "./evidence.js";
import type { ModelAdapter, ModelMessage, ModelToolRound, ToolCall } from "./model.js";
import { canBeReadWhole, estimateParts } from "./plan.js";
import { MAX_WHOLE_DOCUMENT_READS, TOOL_NAMES } from "./tools.js";
import type { DocumentMeta, ToolResult, ToolSet } from "./types.js";
import { wholeReadCost } from "./whole-cost.js";

/** How many whole-file reads one question may make, over all its documents, by default (`limits.wholeReadsPerQuestion`). */
const DEFAULT_WHOLE_READS_PER_QUESTION = 2;

const DEFAULT_TOOL_TURNS = 12;
const DEFAULT_CALLS_PER_TURN = 8;

/** How the error of a whole-file read that sent its parts, and could read none of them, begins (`NothingReadError`). */
const NOTHING_READ = "Could not read any part of ";

/** Said, once, when a ceiling of `limits` stops the tools. */
const BUDGET_REACHED = "No more tools: the question reached its limit of input tokens or requests.";
/** Said, once, in its place when the deadline does (`limits.answerWithinMs`, E23). New in 0.99.17. */
const TIME_REACHED = "No more tools: the question is near its time limit, so the answer is written from what was found.";

/**
 * The limits of one question, and what it has spent of them. `tools` is the question's tool set,
 * which says how many whole-file reads are left of each document. Made once the tools are
 * declared: the default ceiling counts the first request, with their declarations.
 */
export function questionBudget(options: AskOptions, state: RunState, plan: QuestionPlan, notice: AnswerText["notice"], talk: Conversation, requests: ModelRequests, tools: ToolSet) {
  const { model } = options;
  const { limits, deadline, usage, meter, budget, searchable, toolModel, messages } = plan;
  const { viewFor, historyTokens } = talk;
  /** True once the deadline stopped the tools: `budget_reached` then says so. */
  let stoppedByTime = false;
  const maxTurns = Math.max(1, Math.trunc(limits.toolTurns ?? DEFAULT_TOOL_TURNS));
  const maxCalls = Math.max(1, Math.trunc(limits.callsPerTurn ?? DEFAULT_CALLS_PER_TURN));
  const readsOfEach = limits.wholeDocumentReads ?? MAX_WHOLE_DOCUMENT_READS;
  // As the tool set reads its own count of reads of each document: whole numbers, none below 0.
  const readsInAll = Math.max(0, Math.trunc(limits.wholeReadsPerQuestion ?? DEFAULT_WHOLE_READS_PER_QUESTION));
  /**
   * The price of a whole-file read of `meta` by the model that explores, in its own tokens and
   * requests: a read that lists items (`output: "items"`) is its parts alone; any other, its
   * parts, the merges of their notes and its answer.
   */
  const priceOf = (meta: DocumentMeta, output: "answer" | "items" = "answer") => wholeReadCost(meta, budget, scaleOf(toolModel), output);
  /**
   * The ceiling on the input tokens of the question: `limits.inputTokens`, or by default the larger
   * of `DEFAULT_INPUT_TOKENS` and `toolTurns` times the first request, plus room for the
   * whole-file reads the question may make: as many as `wholeReadsPerQuestion` and the documents
   * that can be read whole allow, each at the price of the dearest of them.
   */
  /** Whether the ceiling is the default one, which counts the question's own work only (E2). */
  const ownWork = limits.inputTokens === undefined;
  /**
   * The input tokens a request of `adapter` with `list` takes, as the ceiling counts them: with the
   * default ceiling, without its history part (E2, since 0.99.17).
   */
  const lookAhead = (adapter: ModelAdapter, list?: ModelMessage[]): number => (meter.current(viewFor(adapter, list)).tokens - (ownWork ? meter.scaled(historyTokens()) : 0)) * scaleOf(adapter);
  const ceiling = ((): number => {
    if (limits.inputTokens !== undefined) return limits.inputTokens;
    // The first request without its history: this question's own work (E2, since 0.99.17).
    const first = lookAhead(toolModel);
    const readable = tools.has(TOOL_NAMES.analyze) && readsOfEach > 0 ? searchable.filter((meta) => canBeReadWhole(meta, budget)) : [];
    const reads = Math.max(0, Math.min(readsInAll, readable.length * Math.trunc(readsOfEach)));
    const prices = readable.map((meta) => priceOf(meta).inputTokens).filter((price) => Number.isFinite(price));
    const allowance = prices.length > 0 ? (Number.isFinite(reads) ? reads : readable.length) * Math.max(...prices) : 0;
    return Math.max(DEFAULT_INPUT_TOKENS, maxTurns * first) + allowance;
  })();
  /**
   * The input tokens the question has used, as its ceiling counts them: those the providers
   * reported, and the estimates of those they did not; with the default ceiling, less the history
   * part of its chat requests (E2, since 0.99.17).
   */
  const spentTokens = (): number => usage.totals.inputTokens + (usage.totals.estimatedInputTokens ?? 0) - (ownWork ? requests.historySpent : 0);
  /**
   * True once the question has used what it may: no more tools run. One request is kept for the
   * answer. The ceiling of input tokens looks ahead: what was spent, the tool request about to be
   * sent and the answer's request after it, each as the meter counts it now, must stay within it.
   */
  const spent = (): boolean => {
    // Near the deadline no more tools run (E23).
    if (deadline?.passed()) {
      stoppedByTime = true;
      return true;
    }
    if (limits.requests !== undefined && usage.totals.requests >= limits.requests - 1) return true;
    if (!(ceiling < Number.POSITIVE_INFINITY)) return false;
    const next = lookAhead(toolModel);
    const closing = lookAhead(model);
    return spentTokens() + next + closing > ceiling;
  };
  /**
   * The whole-file reads of the question that sent requests, by document: those that returned, and
   * those that failed after they sent them. Counted from what the tool returned, before
   * `onToolResult`: a read whose answer the hook replaced or rejected still made its requests.
   */
  const readsSent = new Map<string, number>();
  const readsMade = (documentId?: string): number => {
    if (documentId !== undefined) return readsSent.get(documentId) ?? 0;
    let made = 0;
    for (const reads of readsSent.values()) made += reads;
    return made;
  };
  /** True for the output of a whole-file read that sent its parts: its answer, or the error of a read that could read none of them. */
  const sentParts = (call: ToolCall, output: ToolResult): boolean => call.name === TOOL_NAMES.analyze
    && (evidenceOf(call, output)?.whole === true || (typeof output.error === "string" && output.error.startsWith(NOTHING_READ)));
  /** What the whole-file reads already let through in a turn will take: they run together, and the totals do not show them yet. */
  type Reserved = { inputTokens: number; requests: number; reads: Map<string, number> };
  /**
   * True when no whole-file read of `meta` is left, past those of `reserved`: the tool refuses one
   * itself, at no cost, with its own reason (such as a read that failed earlier). The tool set says
   * how many reads are left; one of your own that does not is read by what the reads of this
   * question returned.
   */
  const noReadLeft = (meta: DocumentMeta, reserved: Reserved): boolean => {
    const inTurn = reserved.reads.get(meta.id) ?? 0;
    const left = tools.wholeReadsLeft?.(meta.id);
    return typeof left === "number" ? left - inTurn <= 0 : readsMade(meta.id) + inTurn >= readsOfEach;
  };
  /**
   * What a whole-file read of `meta` takes, and why the question would not start it now, past the
   * reads of `reserved`: its whole reads made, or a ceiling it would pass. Not the tool's own
   * reasons (`noReadLeft`). `output` is the read's own: a read that lists items ("items") is
   * priced at its parts alone, any other ("answer") at its parts, merges and answer.
   */
  const readNeeds = (meta: DocumentMeta, reserved: Reserved, output: "answer" | "items"): { refusal?: string; tokens: number; requests: number } => {
    // The parts are read by the model that explores, in its own tokens: their lines numbered, the
    // prompts, and the merges of their notes (`wholeReadCost`). A read that lists items sends its
    // parts alone, with the rules of a list.
    const items = output === "items";
    const cost = priceOf(meta, output);
    const price = cost.inputTokens;
    const tokens = Number.isFinite(price) ? price : Math.ceil(meta.estimatedTokens * scaleOf(toolModel));
    // The requests of the read as its token price counts them (its parts, the merges of their
    // notes, its answer; for a list of items, its parts), and the answer of the question (E6, since
    // 0.99.17; before, the parts and 3, still used for metadata that gives no size).
    const requests = Number.isFinite(cost.requests) ? cost.requests + 1 : estimateParts(meta, budget) + (items ? 1 : 3);
    const allReserved = [...reserved.reads.values()].reduce((sum, reads) => sum + reads, 0);
    if (readsMade() + allReserved >= readsInAll) {
      return { tokens, requests, refusal: `Not run: one question makes at most ${count(readsInAll)} whole-file ${readsInAll === 1 ? "read" : "reads"}, and this one has made ${readsInAll === 1 ? "it" : "them"}. Use search_document and read_document on ${meta.name}.` };
    }
    if (ceiling < Number.POSITIVE_INFINITY) {
      const left = Math.max(0, ceiling - spentTokens() - reserved.inputTokens);
      if (tokens > left) return { tokens, requests, refusal: `Not run: reading all of ${meta.name} takes about ${count(tokens)} input tokens, and ${count(left)} ${count(left) === "1" ? "is" : "are"} left of the ${count(ceiling)} this question may use. Use search_document and read_document.` };
    }
    if (limits.requests !== undefined) {
      const left = Math.max(0, limits.requests - usage.totals.requests - reserved.requests);
      if (requests > left) return { tokens, requests, refusal: `Not run: reading all of ${meta.name} takes about ${count(requests)} model requests, and ${count(left)} ${count(left) === "1" ? "is" : "are"} left of the ${count(limits.requests)} this question may make. Use search_document and read_document.` };
    }
    return { tokens, requests };
  };
  /**
   * A whole-file read is many requests at once: one that would pass a ceiling of the question is
   * not started. `reserved` is what the reads already let through in this turn will take.
   */
  const tooCostly = (call: ToolCall, reserved: Reserved): { refusal?: string; own?: number } => {
    if (call.name !== TOOL_NAMES.analyze) return {};
    const meta = searchable.find((document) => document.id === call.args.document_id);
    // A read of a document read whole as often as it may be takes nothing from the reads of other documents.
    if (!meta || noReadLeft(meta, reserved)) return {};
    // No whole-file read starts near the deadline (E23).
    if (deadline?.passed()) return { refusal: `Not run: no time is left for a whole-file read of ${meta.name}: the answer is due soon. Answer from what you have.` };
    const { refusal, tokens, requests } = readNeeds(meta, reserved, call.args.output === "items" ? "items" : "answer");
    if (refusal) return { refusal };
    reserved.inputTokens += tokens;
    // The answer of the question is one request, whatever number of reads come before it.
    reserved.requests += requests - 1;
    reserved.reads.set(meta.id, (reserved.reads.get(meta.id) ?? 0) + 1);
    // The read's own requests: its parts, a merge of their notes, and its answer; or its parts.
    return { own: requests - 1 };
  };
  /**
   * The requests a whole-file read of the document of a `read_document` call may make
   * (`ToolCallLimits.maxRequests`), judged as on the next turn, the first the model can call it on:
   * with the reads of this turn reserved, and that turn's request, of the conversation with
   * `pending` at least (its results are not in it yet). 0 when the question would not start one
   * then (`noReadLeft`, `readNeeds`), so that a read cut short of its range does not point at it
   * (`whole_file`); what is left of `limits.requests` with one kept for the answer, when that is
   * set; undefined otherwise.
   */
  const wholeReadRequests = (call: ToolCall, reserved: Reserved, pending: ModelToolRound): number | undefined => {
    const meta = searchable.find((document) => document.id === call.args.document_id);
    if (!meta) return undefined;
    // Near the deadline there is no next turn for one (E23).
    if (deadline?.passed()) return 0;
    const nextTurn = lookAhead(toolModel, [...messages, pending]);
    const later: Reserved = { ...reserved, inputTokens: reserved.inputTokens + nextTurn, requests: reserved.requests + 1 };
    // The hint points at a read that gives an answer, the dearer of the two kinds.
    if (noReadLeft(meta, later) || readNeeds(meta, later, "answer").refusal !== undefined) return 0;
    return limits.requests === undefined ? undefined : Math.max(0, limits.requests - usage.totals.requests - 1 - later.requests);
  };
  /** Tells, once a question, that a ceiling or the deadline stopped the tools ("budget_reached"). */
  const budgetReached = () => {
    if (state.budgetSaid) return;
    state.budgetSaid = true;
    notice("budget_reached", stoppedByTime ? TIME_REACHED : BUDGET_REACHED);
  };

  return { maxTurns, maxCalls, ceiling, lookAhead, spentTokens, spent, budgetReached, readsSent, sentParts, tooCostly, wholeReadRequests };
}

/** The budget of a question, as its other units use it. */
export type QuestionBudget = ReturnType<typeof questionBudget>;
