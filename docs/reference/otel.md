# `llm-large-files/otel`

New in 0.99.18. Tracing for a question: OpenTelemetry spans for the question, each model request
and each tool call, made with the OpenTelemetry API your application already has. The package
has no dependency on OpenTelemetry and no peer: you pass the API in.

```ts
import { otelSpans } from "llm-large-files/otel";
import type { OtelApi, OtelSpan, OtelSpansOptions } from "llm-large-files/otel";
// The types of the seam itself are also exported from the main entry:
import type { ActiveSpan, SpanInfo, SpanOutcome, WithSpan } from "llm-large-files";
```

## Contents

- [In one sample](#in-one-sample)
- [otelSpans(api, options?)](#otelspansapi-options)
- [The spans](#the-spans)
- [`AskOptions.withSpan`, for another tracer](#askoptionswithspan-for-another-tracer)

## In one sample

```ts
import * as api from "@opentelemetry/api";
import { askWithFiles } from "llm-large-files";
import { otelSpans } from "llm-large-files/otel";

// Once, at startup. Your OpenTelemetry SDK is set up as for the rest of your server.
const withSpan = otelSpans(api, { provider: "gcp.vertex_ai" });

// files, model, documentIds, messages and userId come from your application.
const result = await askWithFiles({ files, model, documentIds, messages, owner: userId, withSpan });
```

The question is one span, and every model request and tool call a span inside it. The spans your
own instrumentation opens while that work runs are children of the right one: the HTTP request an
adapter makes is inside its `chat` span, and the question's span is inside whatever span is active
when you call `askWithFiles` (your route's).

## otelSpans(api, options?)

```ts
declare function otelSpans(api: OtelApi, options?: OtelSpansOptions): WithSpan;
```

Makes the [`withSpan`](./ask.md#askoptions) of `askWithFiles` from the OpenTelemetry API.

- **`api`** is the module `@opentelemetry/api` itself (`import * as api`). `OtelApi` names the part
  that is used: `trace.getTracer`, `SpanKind` and `SpanStatusCode`. Version 1 of the API fits it
  (checked against 1.10.0). Something that is not the API is a `TypeError`.
- With no SDK registered the API makes spans that record nothing, and `otelSpans` costs a function
  call per span.

| Option | Type | Default | What it does |
|---|---|---|---|
| `provider` | `string`, or `(model: string) => string \| undefined` | none | `gen_ai.provider.name` of the question's span and of each request's, which the conventions require and the library cannot tell from an adapter: `"gcp.vertex_ai"`, `"gcp.gemini"`, `"openai"`, `"anthropic"`. A function is given the adapter id of the model, for a question with models of two providers. Left out of the span when not given. |
| `tracerName` | `string` | `"llm-large-files"` | The name of the tracer the spans are made with. |
| `agentName` | `string` | `"llm-large-files"` | `gen_ai.agent.name` of the question's span, and the end of its name. |
| `attributes` | `(info: SpanInfo) => Record<string, string \| number \| boolean \| string[]> \| undefined` | none | More attributes for a span, from what it is of: your tenant, or your chat's ID as `gen_ai.conversation.id`, which only your application knows. A key it returns wins over the library's. |

## The spans

The names and the `gen_ai.*` attributes follow OpenTelemetry's GenAI semantic conventions
(the repository `semantic-conventions-genai`, v1.45.0), which are marked "Development": a later
version of this package may follow a change of theirs. The library's own facts are under
`llm_large_files.*`.

| Span | Name | Kind | Attributes at its start | Attributes at its end |
|---|---|---|---|---|
| A question | `invoke_agent llm-large-files` | `INTERNAL` | `gen_ai.operation.name` `"invoke_agent"`, `gen_ai.agent.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `llm_large_files.run.id`, `llm_large_files.question.id`, `llm_large_files.explorer.model`, `llm_large_files.documents` | `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` (the totals of the question), `gen_ai.response.finish_reasons`, `llm_large_files.finish`, `llm_large_files.answered`, `llm_large_files.turns` |
| A model request, with its retries | `chat <model>` | `CLIENT` | `gen_ai.operation.name` `"chat"`, `gen_ai.provider.name`, `gen_ai.request.model`, `llm_large_files.request.role` (`"tools"`, `"explorer"`, `"answer"`, or `"reader"` for a request of a whole-file read), and for a request of the chat `llm_large_files.request.purpose`, `.id` and `.turn` | `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.reasoning.output_tokens` (when above 0), `gen_ai.response.finish_reasons`, `gen_ai.response.id`, `gen_ai.response.model`, `llm_large_files.finish`, `llm_large_files.request.tool_calls` |
| A tool call that runs | `execute_tool <tool>` | `INTERNAL` | `gen_ai.operation.name` `"execute_tool"`, `gen_ai.tool.name`, `gen_ai.tool.type` `"function"`, `gen_ai.tool.call.id` (the provider's own ID, when it sent one), `llm_large_files.call.id` (`"call_3"`, as the events name it), `llm_large_files.document.id` | `llm_large_files.tool.failed`, `llm_large_files.tool.result_characters` |

- **Where each span is.** Requests of the chat and tool calls are children of the question's
  span. The requests of a whole-file read (`"reader"`) are children of their tool call's span.
- **What has no span.** A tool call that runs nothing: one refused, one answered with a pointer
  to a result already shown, one past `limits.callsPerTurn`. Their events still tell of them.
- **A span that failed** has the error status and `error.type`: the kind of a model's error
  (`"rate_limit"`, `"server"`, `"timeout"`, `"auth"`…), else the error's class name, else
  `"_OTHER"`. The error's message is never recorded: it can hold the provider's words, a path or a
  key. Log it from your `catch`. A tool call whose result is an error did its work: its span has
  `llm_large_files.tool.failed: true` and no error status.
- **What is never on a span:** text of a document, the question, the answer, a search's words, a
  tool's arguments or result. The conventions make those opt-in, and this package does not record
  them.
- **Usage.** Input tokens include the cached part, and output tokens the thinking, as the
  conventions count them and as [`ModelUsage`](./ask.md#modelusage) does.

## `AskOptions.withSpan`, for another tracer

```ts
type WithSpan = <T>(info: SpanInfo, run: (span: ActiveSpan) => Promise<T>) => Promise<T>;
type ActiveSpan = { set(outcome: SpanOutcome): void };
```

`otelSpans` is one implementation of a small seam. `askWithFiles` calls `withSpan` for the
question, for each model request and for each tool call that runs. The function starts a span,
calls `run` once, and returns what `run` returns, ending the span when that promise settles. The
work happens inside `run`, which is what lets a tracer make the spans opened during it children.

```ts
import type { WithSpan } from "llm-large-files";

// A tracer of your own: here, one log line a span. `log` comes from your application.
const withSpan: WithSpan = async (info, run) => {
  const started = Date.now();
  let outcome = {};
  try {
    return await run({ set: (told) => (outcome = told) });
  } finally {
    log.info({ span: info, ms: Date.now() - started, ...outcome });
  }
};
```

| `info.kind` | What it is of | Other fields |
|---|---|---|
| `"question"` | One `askWithFiles` | `runId`, `questionId`, `model`, `explorer`, `documents` (how many) |
| `"request"` | One model request, with its retries | `model`, `role`, and for a request of the chat `purpose`, `requestId`, `turn` |
| `"tool"` | One tool call that runs | `tool`, `callId`, `providerCallId`, `documentId` |

`span.set(outcome)` is called once, when the work succeeded, with what to put on the span:
`usage`, `finish`, `finishReason`, `responseId`, `responseModel` and `toolCalls` for a request;
`failed` and `resultCharacters` for a tool call; `answered`, `turns`, `usage`, `finish` and
`finishReason` for a question. When the work fails, `run` rejects and `set` is not called.

- A `withSpan` that does not call `run`, or does not return its result, breaks the question. One
  that throws fails the question with what it threw. A value that is not a function is a
  `TypeError`.
- It changes no request and no event: the question asks the model the same things with it.
- It is given no text of a document and none of the model's words.

The events of a question ([`onEvent`](./events.md)) hold the same facts as data, with times, and
need no tracer: use them for metrics and logs, and `withSpan` when you want spans that nest with
the rest of your server's.
