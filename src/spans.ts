// Tracing (0.99.18): `AskOptions.withSpan`, a function of the application's that the library runs
// its work inside, so the application's own spans (the HTTP request of an adapter, a store's
// database call) nest under the question's, each request's and each tool call's. The library
// imports no tracing package: `llm-large-files/otel` builds this function from the OpenTelemetry
// API the application passes in, and any other tracer can be given the same way.
import type { RequestPurpose, RequestRole } from "./events.js";
import type { ModelReply, ModelUsage } from "./model.js";

/**
 * What a span is of, told before the work starts:
 * - "question": one `askWithFiles`, from its first request to its answer;
 * - "request": one model request, with its retries: a request of the chat, or ("reader") one
 *   request of a whole-file read;
 * - "tool": one tool call that runs.
 *
 * No text of a document, and none of the model's words. New in 0.99.18.
 */
export type SpanInfo =
  | {
      kind: "question";
      /** The run, as its events name it. */
      runId: string;
      /** `AskOptions.questionId`, when the question has one. */
      questionId?: string;
      /** The adapter id of the model that answers, and of the explorer when there is one. */
      model: string;
      explorer?: string;
      /** How many documents the question names. */
      documents: number;
    }
  | {
      kind: "request";
      /** The adapter id of the model the request goes to. */
      model: string;
      role: RequestRole;
      /** For a request of the chat: why it is made, its ID in the run's events, and its number in the question. */
      purpose?: RequestPurpose;
      requestId?: string;
      turn?: number;
    }
  | {
      kind: "tool";
      /** The tool's name: "search_document", "read_document"… */
      tool: string;
      /** The call, as its events name it ("call_3"), and the provider's own ID for it when it sent one. */
      callId: string;
      providerCallId?: string;
      /** The document the call names, when it names one. */
      documentId?: string;
    };

/**
 * What the library tells of a span once its work is done, before the span ends. Every field is
 * optional: a request sets the usage and how its reply ended, a tool call whether its result is an
 * error, a question whether it was answered and what it used in all. New in 0.99.18.
 */
export type SpanOutcome = {
  /** A request: what the provider said it used. A question: the totals of all its requests. */
  usage?: Partial<ModelUsage>;
  /** A request, or a question: how the reply ended, in the library's words and in the provider's. */
  finish?: ModelReply["finish"];
  finishReason?: string;
  /** A request: the provider's ID of the response, and the model that wrote it as the provider names it. */
  responseId?: string;
  responseModel?: string;
  /** A request: how many tool calls its reply asked for. */
  toolCalls?: number;
  /** A tool call: whether its result is an error, and the characters of the JSON result. */
  failed?: boolean;
  resultCharacters?: number;
  /** A question: whether it ended with an answer, and the model requests of its chat. */
  answered?: boolean;
  turns?: number;
};

/** The span the work runs in, as the library sees it. New in 0.99.18. */
export type ActiveSpan = {
  /** Called by the library once, when the work succeeded: what to put on the span before it ends. */
  set(outcome: SpanOutcome): void;
};

/**
 * `AskOptions.withSpan`: starts a span for `info`, calls `run` once with it, and returns what
 * `run` returns, ending the span when that promise settles (with an error status when it rejects,
 * and the same error thrown on). The work of the span happens inside `run`, so a tracer that keeps
 * the active span in the async context (OpenTelemetry's `startActiveSpan`) makes every span opened
 * inside it a child. A function that does not call `run`, or does not return its result, breaks
 * the question. `otelSpans(api)` of `llm-large-files/otel` makes one. New in 0.99.18.
 */
export type WithSpan = <T>(info: SpanInfo, run: (span: ActiveSpan) => Promise<T>) => Promise<T>;

const NO_SPAN: ActiveSpan = Object.freeze({ set: () => undefined });

/**
 * Runs `run` inside a span of the application's, when the question has `withSpan`; as it is
 * otherwise, with nothing added. `info` is asked for only when there is a tracer.
 */
export function inSpan<T>(withSpan: WithSpan | undefined, info: () => SpanInfo, run: (span: ActiveSpan) => Promise<T>): Promise<T> {
  if (withSpan === undefined) return run(NO_SPAN);
  if (typeof withSpan !== "function") throw new TypeError(`withSpan must be a function, such as otelSpans(api) of llm-large-files/otel, and is ${withSpan === null ? "null" : typeof withSpan}.`);
  return withSpan(info(), run);
}
