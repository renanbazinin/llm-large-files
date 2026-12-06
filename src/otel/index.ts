// `llm-large-files/otel`: OpenTelemetry spans for a question, its model requests and its tool
// calls (0.99.18). The package has no dependency on OpenTelemetry, and no peer: the application
// passes the API module it already has (`@opentelemetry/api`, imported as a namespace), and gets
// the `withSpan` function of `AskOptions`. Nothing here imports it: test/boundary.test.ts reads
// every import of src/, this file's too. The spans follow the GenAI semantic conventions (in
// "Development" at the time of writing: semantic-conventions-genai, v1.45.0), with the library's
// own facts under `llm_large_files.*`. No text of a document and none of the model's words is put
// on a span.
import { modelErrorOf } from "../model.js";
import type { ActiveSpan, SpanInfo, SpanOutcome, WithSpan } from "../spans.js";

/** A span of OpenTelemetry, as far as `otelSpans` uses it. */
export type OtelSpan = {
  setAttribute(key: string, value: string | number | boolean | string[]): unknown;
  setStatus(status: { code: number; message?: string }): unknown;
  end(): void;
};

/**
 * The part of `@opentelemetry/api` that `otelSpans` uses. Pass the module itself, imported as a
 * namespace (`import * as api`). Typed here so that this package needs no OpenTelemetry package
 * to compile or to run. New in 0.99.18.
 */
export type OtelApi = {
  trace: {
    getTracer(name: string, version?: string): {
      // A span started so is the active one while `fn` runs, and through what it awaits: the
      // spans opened inside it are its children.
      startActiveSpan<F extends (span: OtelSpan) => unknown>(name: string, options: { kind?: number; attributes?: Record<string, string | number | boolean | string[]> }, fn: F): ReturnType<F>;
    };
  };
  SpanStatusCode: { ERROR: number };
  SpanKind: { INTERNAL: number; CLIENT: number };
};

/** The options of `otelSpans`. New in 0.99.18. */
export type OtelSpansOptions = {
  /**
   * `gen_ai.provider.name` of the request spans, which the conventions require and the library
   * cannot tell from an adapter: "gcp.vertex_ai", "gcp.gemini", "openai", "anthropic"… A function
   * is given the adapter id of the request's model, for a question with models of two providers.
   * Left out when not given.
   */
  provider?: string | ((model: string) => string | undefined);
  /** The name of the tracer. Defaults to "llm-large-files". */
  tracerName?: string;
  /** `gen_ai.agent.name` of the question's span, and the end of its name. Defaults to "llm-large-files". */
  agentName?: string;
  /**
   * More attributes for a span, from what it is of: your tenant, your chat's ID
   * (`gen_ai.conversation.id`, which only your application knows). Returned keys win over the
   * library's.
   */
  attributes?: (info: SpanInfo) => Record<string, string | number | boolean | string[]> | undefined;
};

type Attributes = Record<string, string | number | boolean | string[]>;

/** The attributes a span starts with: what the conventions name, then the library's own. */
function startAttributes(info: SpanInfo, options: OtelSpansOptions): { name: string; client: boolean; attributes: Attributes } {
  const provider = (model: string) => (typeof options.provider === "function" ? options.provider(model) : options.provider);
  const named = (model: string): Attributes => {
    const name = provider(model);
    return name ? { "gen_ai.provider.name": name } : {};
  };
  if (info.kind === "request") {
    return {
      name: `chat ${info.model}`,
      client: true,
      attributes: {
        "gen_ai.operation.name": "chat",
        ...named(info.model),
        "gen_ai.request.model": info.model,
        "llm_large_files.request.role": info.role,
        ...(info.purpose !== undefined ? { "llm_large_files.request.purpose": info.purpose } : {}),
        ...(info.requestId !== undefined ? { "llm_large_files.request.id": info.requestId } : {}),
        ...(info.turn !== undefined ? { "llm_large_files.request.turn": info.turn } : {}),
      },
    };
  }
  if (info.kind === "tool") {
    return {
      name: `execute_tool ${info.tool}`,
      client: false,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": info.tool,
        "gen_ai.tool.type": "function",
        // The conventions want the ID only when the model or the provider gave one.
        ...(info.providerCallId !== undefined ? { "gen_ai.tool.call.id": info.providerCallId } : {}),
        "llm_large_files.call.id": info.callId,
        ...(info.documentId !== undefined ? { "llm_large_files.document.id": info.documentId } : {}),
      },
    };
  }
  const agent = options.agentName ?? "llm-large-files";
  return {
    name: `invoke_agent ${agent}`,
    client: false,
    attributes: {
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": agent,
      ...named(info.model),
      "gen_ai.request.model": info.model,
      "llm_large_files.run.id": info.runId,
      ...(info.questionId !== undefined ? { "llm_large_files.question.id": info.questionId } : {}),
      ...(info.explorer !== undefined ? { "llm_large_files.explorer.model": info.explorer } : {}),
      "llm_large_files.documents": info.documents,
    },
  };
}

/** What a finished piece of work puts on its span. Token counts as the conventions count them: the input with its cached part, the output with its thinking. */
function endAttributes(outcome: SpanOutcome): Attributes {
  const { usage } = outcome;
  const positive = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
  const counted = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value);
  return {
    ...(counted(usage?.inputTokens) ? { "gen_ai.usage.input_tokens": usage.inputTokens } : {}),
    ...(counted(usage?.outputTokens) ? { "gen_ai.usage.output_tokens": usage.outputTokens } : {}),
    ...(positive(usage?.cachedInputTokens) ? { "gen_ai.usage.cache_read.input_tokens": usage.cachedInputTokens } : {}),
    ...(positive(usage?.thoughtTokens) ? { "gen_ai.usage.reasoning.output_tokens": usage.thoughtTokens } : {}),
    ...(outcome.finishReason !== undefined ? { "gen_ai.response.finish_reasons": [outcome.finishReason] } : {}),
    ...(outcome.finish !== undefined ? { "llm_large_files.finish": outcome.finish } : {}),
    ...(outcome.responseId !== undefined ? { "gen_ai.response.id": outcome.responseId } : {}),
    ...(outcome.responseModel !== undefined ? { "gen_ai.response.model": outcome.responseModel } : {}),
    ...(outcome.toolCalls !== undefined ? { "llm_large_files.request.tool_calls": outcome.toolCalls } : {}),
    ...(outcome.failed !== undefined ? { "llm_large_files.tool.failed": outcome.failed } : {}),
    ...(outcome.resultCharacters !== undefined ? { "llm_large_files.tool.result_characters": outcome.resultCharacters } : {}),
    ...(outcome.answered !== undefined ? { "llm_large_files.answered": outcome.answered } : {}),
    ...(outcome.turns !== undefined ? { "llm_large_files.turns": outcome.turns } : {}),
  };
}

/**
 * `error.type` of a span that failed: the kind of a model's error ("rate_limit", "timeout",
 * "auth"…), else the error's class name, else "_OTHER". Never its message, which can hold the
 * provider's words, a path or a key.
 */
function errorType(error: unknown): string {
  if (typeof error !== "object" || error === null) return "_OTHER";
  // As the events tell it: an error with an HTTP status and no kind of its own (an adapter of
  // yours) has the kind its status gives.
  const kind = modelErrorOf(error)?.kind;
  if (typeof kind === "string" && kind) return kind;
  const { name } = error as { name?: unknown };
  return typeof name === "string" && name ? name : "_OTHER";
}

/**
 * Makes the `withSpan` of `AskOptions` from the OpenTelemetry API of your application: pass the
 * module `@opentelemetry/api`, imported as a namespace.
 *
 * ```ts
 * const withSpan = otelSpans(api, { provider: "gcp.vertex_ai" });
 * const result = await askWithFiles({ files, model, documentIds, messages, owner, withSpan });
 * ```
 *
 * A question is one `invoke_agent` span; inside it each model request is a `chat <model>` span
 * (kind CLIENT), each tool call an `execute_tool <tool>` span, and the requests of a whole-file
 * read are `chat` spans inside their tool call's. The work runs inside `startActiveSpan`, so the
 * spans your own instrumentation opens (the HTTP request an adapter makes, a store's call) are
 * children of the span they belong to, and the question's span is a child of whatever span is
 * active when `askWithFiles` is called. A span that fails gets the error status and `error.type`,
 * never the error's message. Nothing is recorded of the documents, the question or the answer.
 * New in 0.99.18.
 */
export function otelSpans(api: OtelApi, options: OtelSpansOptions = {}): WithSpan {
  if (typeof api?.trace?.getTracer !== "function") throw new TypeError("otelSpans needs the OpenTelemetry API: import the module @opentelemetry/api as a namespace (import * as api), and pass it: otelSpans(api).");
  const tracer = api.trace.getTracer(options.tracerName ?? "llm-large-files");
  return <T>(info: SpanInfo, run: (span: ActiveSpan) => Promise<T>): Promise<T> => {
    const { name, client, attributes } = startAttributes(info, options);
    const kind = client ? api.SpanKind.CLIENT : api.SpanKind.INTERNAL;
    return tracer.startActiveSpan(name, { kind, attributes: { ...attributes, ...options.attributes?.(info) } }, async (span: OtelSpan): Promise<T> => {
      try {
        return await run({
          set: (outcome) => {
            for (const [key, value] of Object.entries(endAttributes(outcome))) span.setAttribute(key, value);
          },
        });
      } catch (error) {
        span.setAttribute("error.type", errorType(error));
        span.setStatus({ code: api.SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    });
  };
}

export type { ActiveSpan, SpanInfo, SpanOutcome, WithSpan } from "../spans.js";
