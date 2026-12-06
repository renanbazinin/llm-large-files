// The model requests of a question's chat (`askWithFiles`): one request with its events, its
// retries and its usage, and the same for a request the provider may refuse as too large, which is
// then made smaller and sent again, or planned again (`Replan`). One of the units `ask()` was
// split into in 0.99.17 (src/ask.ts): the code is the one that stood there.
import type { AskOptions, AskResult } from "./ask.js";
import { Replan, scaleOf, type Carried, type QuestionPlan, type RequestKind, type RunState } from "./ask-plan.js";
import type { AnswerText } from "./ask-text.js";
import type { Conversation } from "./ask-conversation.js";
import { eventErrorOf, noteModelFailure } from "./events.js";
import { isCutReply, until } from "./http.js";
import { inTurn } from "./limiter.js";
import { errorKindOf, modelErrorOf, rateAllowanceOf, reportsInput, type ModelAdapter, type ModelReply, type ModelRequest } from "./model.js";
import { isRemark, type TextMark } from "./remarks.js";
import { inSpan } from "./spans.js";
import { statusOf, withRetry, type RetryNotice } from "./retry.js";
import type { UiTexts } from "./types.js";

/** The retry of a request refused with HTTP 401 and sent again at once with a new token (ADAPT-REFRESH, 0.99.13). */
const AUTH_REFRESH = { attempt: 1, delayMs: 0, reason: "auth_refresh" } as const;

/** The message of a retry, in the words of `texts`: why the request is sent again, and the wait before it. */
export function retryMessage({ error, delayMs, reason }: RetryNotice, texts: UiTexts): string {
  // A 401 sent again at once with a new token (0.99.13): no wait, and no failed connection.
  if (reason === "auth_refresh") return texts.retry({ why: "auth_refresh" });
  const status = statusOf(error);
  if (errorKindOf(error) === "timeout" && status === 0) return texts.retry({ why: "timeout", delayMs });
  // The model was reached, and its reply began to arrive.
  if (isCutReply(error)) return texts.retry({ why: "cut", delayMs });
  return texts.retry(status ? { why: "status", status, delayMs } : { why: "unreachable", delayMs });
}

/** The most requests sent again, smaller, after the provider refused one as too large. */
const MOST_OVERFLOW_RECOVERIES = 2;

/**
 * What the tool loop counts, which the requests ask about: a question is planned again only
 * while no call was answered, and a question planned again goes on counting its second tries.
 */
export type LoopCounts = {
  /** Calls answered in this question, refused ones included: none means that no tool ran. */
  callsAnswered: number;
  /** The second tries of the question so far (`MOST_NUDGES`), those of a first try included. */
  nudges: number;
};

/**
 * The requests of one question's chat. `partial` gives the result as it stands, for a question
 * that is planned again.
 */
export function modelRequests(options: AskOptions, state: RunState, carried: Carried | undefined, plan: QuestionPlan, out: AnswerText, talk: Conversation, loop: LoopCounts, partial: () => AskResult) {
  const { signal } = options;
  const { events } = state;
  const { meter, usage, modelSlot, modelWindow, documentIds, missing, texts } = plan;
  const { steps, tracker, purposeOf, emit, release, markOf, remark, citationsOnly, step, notice } = out;
  const { preflight, historyTokens, makeRoom } = talk;
  let turns = carried?.turns ?? 0;
  /** The last reply of the chat: its `finish` is the answer's (`AskResult.finish`). */
  let lastReply: ModelReply | undefined;
  const dropFiltered = options.filteredAnswer === "drop";
  let finishReason: string | undefined;
  let blockReason: string | undefined;
  let lastUsage: Record<string, unknown> | undefined;

  /**
   * One model request of the chat. Text is passed on as it arrives when it is `shown`: an
   * explorer's words are not, because the answer comes from the other model. A request that
   * failed is sent again by the rule of `retry`, unless text of it was already shown.
   */
  /** Chat requests of the question that were answered, those of a first try included: each took a tool turn. */
  let answeredRequests = carried?.answered ?? 0;
  const streamText = options.streamText ?? options.onText !== undefined;
  /** The last shown request, for the closing request's draft answer, which is a remark once it is asked again. */
  let lastShown: { requestId: string; mark: TextMark; wrote: boolean } | undefined;
  const request = async (adapter: ModelAdapter, body: ModelRequest, shown: boolean, kind: RequestKind): Promise<ModelReply> => {
    turns++;
    const requestId = `req_${++state.requests}`;
    purposeOf.set(requestId, kind.purpose);
    let began = Date.now();
    let separated = out.text.length === 0;
    let got = "";
    /** Where the text stood when the request began: a take-back of its text goes back here. */
    const mark = markOf();
    /** Where the text this request shows starts, in `shownText`. */
    const shownFrom = out.shownText.length;
    /** The attempt being waited for: one that failed and was sent again shows nothing more. */
    let live = 0;
    const write = (delta: string) => {
      // Nothing more is shown once the question was stopped, by an adapter that goes on regardless.
      if (!delta || signal?.aborted) return;
      if (!separated) {
        emit("\n\n", requestId);
        separated = true;
      }
      got += delta;
      emit(delta, requestId);
    };
    const estimated = meter.estimate(body.messages).tokens;
    let reply: ModelReply;
    /** Whether `request.start` was told: with the library's turns, once the first attempt has one, not while it waits. */
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      began = Date.now();
      events.emit({ type: "request.start", requestId, role: kind.role, purpose: kind.purpose, model: adapter.id, turn: turns, estimatedInputTokens: estimated });
    };
    try {
      // In the try: a listener that throws on the start still gets its end.
      if (!modelSlot) start();
      // Each attempt takes a turn of the library's model requests, when it limits them (E18-E20).
      const asked = () => withRetry(() => inTurn(modelSlot, state, signal, () => {
        // Nothing is sent once the question was stopped.
        signal?.throwIfAborted();
        start();
        const attempt = live;
        const sending = adapter.send(body, {
          ...(signal ? { signal } : {}),
          // The adapter streams only when the text is asked for as it is written: a listener of
          // the events alone does not change how the model is asked.
          ...(shown && streamText ? { onText: (delta: string) => attempt === live && write(delta) } : {}),
          // A 401 that the adapter sends again with a new token (0.99.13): told as a retry with no
          // wait. Not to `onActivity`, which is told of waits.
          ...(events.active ? { onRefresh: (refused: unknown) => events.emit({ type: "retry", requestId, ...AUTH_REFRESH, error: eventErrorOf(refused), message: retryMessage({ error: refused, ...AUTH_REFRESH }, texts) }) } : {}),
        });
        // The question stops when the signal aborts, whether the adapter does or not: one that does
        // not look at it would hold the question, and the user, until its request ends, if it ever
        // does. That holds when the signal aborted while the adapter was called (its onText ran the
        // caller's code): `until` then ends at once with the signal's reason.
        return until(sending, signal);
      }), {
        retry: options.retry,
        signal,
        // A request whose text was shown is not sent again: the text could not be taken back.
        canRetry: () => got.length === 0,
        onRetry: (retried) => {
          live++;
          const message = retryMessage(retried, texts);
          options.onActivity?.(message);
          if (events.active) events.emit({ type: "retry", requestId, attempt: retried.attempt, delayMs: retried.delayMs, error: eventErrorOf(retried.error), message });
        },
      });
      // Inside the application's span, when it traces (`withSpan`, 0.99.18): what it opens while the
      // request is sent, its retries included, is that span's child. Without one, as it is.
      reply = await inSpan(options.withSpan, () => ({ kind: "request", model: adapter.id, role: kind.role, purpose: kind.purpose, requestId, turn: turns }), async (span) => {
        const replied = await asked();
        span.set({
          ...(replied.usage ? { usage: replied.usage } : {}),
          ...(replied.finish !== undefined ? { finish: replied.finish } : {}),
          ...(replied.finishReason !== undefined ? { finishReason: replied.finishReason } : {}),
          ...(replied.responseId !== undefined ? { responseId: replied.responseId } : {}),
          ...(replied.responseModel !== undefined ? { responseModel: replied.responseModel } : {}),
          toolCalls: replied.calls.length,
        });
        return replied;
      });
    } catch (error) {
      if (got) {
        release(requestId);
        // The request failed: its text ends here, so its chips are told before `run.error`.
        if (!signal?.aborted) tracker?.settle(true);
      }
      // Told as the model's, in this event and in `run.error`, even with no kind of its own (0.99.13).
      if (!signal?.aborted) noteModelFailure(error);
      // A request that never had its turn was not sent, and was not told of.
      if (events.active && started) events.emit({ type: "request.end", requestId, ms: Date.now() - began, outcome: "error", error: eventErrorOf(error) });
      throw error;
    }
    // Text the adapter did not pass on as it came (no streaming was asked for, or it cannot). Not
    // the text of a reply a filter stopped, when such an answer is dropped: it was not shown yet.
    if (shown && reply.text.length > got.length && reply.text.startsWith(got) && !(dropFiltered && reply.finish === "filtered")) write(reply.text.slice(got.length));
    if (got) release(requestId);
    // What the request showed was nothing but citations: they are shown in words.
    if (got) citationsOnly(got, shownFrom, requestId);
    answeredRequests++;
    lastReply = reply;
    // A reply without its input tokens is counted by the estimate, in the model's own tokens.
    usage.add(adapter.id, reply.usage, estimated * scaleOf(adapter));
    // The count of the model that answered, in the library's tokens by that model's own scale: how
    // much more than its scale says the text costs it, which the other model will see too. By the
    // larger scale of the two, a count of the model with the smaller one was taken for no more.
    meter.observe(estimated, typeof reply.usage?.inputTokens === "number" ? reply.usage.inputTokens / scaleOf(adapter) : undefined);
    if (reply.blockReason) blockReason = reply.blockReason;
    finishReason = reply.finishReason ?? finishReason;
    lastUsage = reply.providerUsage ?? lastUsage;
    events.emit({
      type: "request.end",
      requestId,
      ms: Date.now() - began,
      outcome: "ok",
      ...(reply.usage ? { usage: reply.usage } : {}),
      ...(reply.finish ? { finish: reply.finish } : {}),
      ...(reply.finishReason !== undefined ? { finishReason: reply.finishReason } : {}),
      toolCalls: reply.calls.length,
      ...(typeof reply.responseId === "string" ? { responseId: reply.responseId } : {}),
      ...(typeof reply.responseModel === "string" ? { responseModel: reply.responseModel } : {}),
    });
    if (reply.blockReason) notice("blocked", texts.notice({ code: "blocked", reason: reply.blockReason }));
    // Text that is only white space is not a remark (G35).
    const wroteWords = got.trim().length > 0;
    lastShown = shown ? { requestId, mark, wrote: wroteWords } : undefined;
    // A tool turn whose reply goes on to its tools wrote a remark, not the answer.
    if (wroteWords && (kind.purpose === "turn" || kind.purpose === "nudge") && isRemark(reply)) remark(requestId, mark);
    return reply;
  };
  // What a model wrote before it was stopped by a refusal is not an answer.
  const wrote = (reply: ModelReply) => reply.text.trim().length > 0 && !reply.blockReason;

  /** The history part of the chat requests sent, in the models' tokens: what the default ceiling does not count. */
  let historySpent = carried?.historySpent ?? 0;
  let recoveries = carried?.recoveries ?? 0;
  /**
   * The window to plan the documents for again, in the models' tokens, after the first request was
   * refused as too large: the one the provider named, made smaller by how much more than the
   * estimate it counted. Without its numbers, seven tenths of the window the budget assumed.
   */
  const smallerWindow = (adapter: ModelAdapter, sent: ModelRequest, error: unknown): { contextTokens: number; step: string } => {
    const refused: { limitTokens?: number; requestedTokens?: number } = modelErrorOf(error) ?? {};
    const estimated = meter.estimate(sent.messages).tokens;
    const ratio = refused.requestedTokens !== undefined && estimated > 0 ? refused.requestedTokens / scaleOf(adapter) / estimated : undefined;
    const limit = refused.limitTokens;
    let contextTokens = Math.floor((limit ?? modelWindow * 0.7) / Math.max(1, ratio ?? (limit !== undefined ? 1.25 : 1)));
    if (contextTokens >= modelWindow) contextTokens = Math.floor(modelWindow * 0.7);
    // The limit may be the tokens a minute of the provider allows (OpenAI's TPM), not the window.
    const period = rateAllowanceOf(error);
    return {
      contextTokens,
      step: texts.notice({ code: "replanned", ...(limit !== undefined ? { limitTokens: limit } : {}), ...(period ? { period } : {}) }),
    };
  };
  /**
   * `request`, for a request the provider may refuse as larger than the model takes. Then room is
   * made, and it is sent once more, at most twice in a question. When nothing can be made smaller
   * and nothing has happened yet in this question, the documents are planned again for a smaller
   * window (`Replan`). `build` makes the request from the conversation as it is then.
   */
  const send = async (adapter: ModelAdapter, build: () => ModelRequest, shown: boolean, kind: RequestKind): Promise<ModelReply> => {
    preflight();
    for (let again = false; ; again = true) {
      const body = build();
      // The history part of this request, counted once it is answered (E2), on the scale the
      // spending is counted on: the provider's count, by the history's share of the estimate, when
      // it gave one (a provider that counts below the estimate must not take away more history than
      // the request spent on it); else the estimate, as the usage counts a reply without a count.
      // A count is what the usage takes as one (`reportsInput`, above 0): a reply reporting 0 is
      // counted at the estimate, so its history part is the estimate too.
      const history = historyTokens();
      const whole = meter.estimate(body.messages).tokens;
      try {
        const reply = await request(adapter, body, shown, kind);
        const counted = reportsInput(reply.usage) ? reply.usage?.inputTokens : undefined;
        historySpent += counted !== undefined && whole > 0 ? counted * Math.min(1, history / whole) : history * scaleOf(adapter);
        return reply;
      } catch (error) {
        // By the kind its events report: also for an error of your own adapter with a status and no kind.
        if (modelErrorOf(error)?.kind !== "context_overflow" || signal?.aborted) throw error;
        if (!again && recoveries < MOST_OVERFLOW_RECOVERIES && makeRoom(adapter, body, error)) {
          recoveries++;
          const period = rateAllowanceOf(error);
          step(texts.notice({ code: "room_made", ...(period ? { period } : {}) }), "room_made");
          continue;
        }
        // Not once text was written, even if it was taken back since: `remarks: "hide"` sends what "show" sends (G38).
        if (carried === undefined && loop.callsAnswered === 0 && !out.wroteText) {
          const smaller = smallerWindow(adapter, body, error);
          throw new Replan({ usage, steps: [...steps], turns, answered: answeredRequests, nudges: loop.nudges, recoveries, contextTokens: smaller.contextTokens, step: smaller.step, documentIds, missing, historySpent }, error, partial());
        }
        throw error;
      }
    }
  };

  return {
    send,
    wrote,
    /** Chat requests of the question so far, those of a first try included. */
    get turns() {
      return turns;
    },
    /** The last reply of the chat. */
    get lastReply() {
      return lastReply;
    },
    get finishReason() {
      return finishReason;
    },
    get blockReason() {
      return blockReason;
    },
    get lastUsage() {
      return lastUsage;
    },
    /** The last shown request, for the closing request's draft answer. */
    get lastShown() {
      return lastShown;
    },
    /** The history part of the chat requests sent, in the models' tokens. */
    get historySpent() {
      return historySpent;
    },
  };
}

/** The requests of a question, as its other units use them. */
export type ModelRequests = ReturnType<typeof modelRequests>;
