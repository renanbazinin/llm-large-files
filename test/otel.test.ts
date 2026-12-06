// Tracing (0.99.18): `AskOptions.withSpan`, and `otelSpans(api)` of `llm-large-files/otel`, which
// makes it from the OpenTelemetry API the application passes in. The library runs the question,
// each model request and each tool call inside the function, so that a tracer which keeps the
// active span in the async context makes the application's own spans children of the right one.
// The tracer below keeps it so, as OpenTelemetry's context manager does, and records every span.
// The package imports no tracing package (test/boundary.test.ts), and a tracer changes no request.
import { AsyncLocalStorage } from "node:async_hooks";
import * as realApi from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskEvent, type AskOptions, type SpanInfo, type WithSpan } from "llm-large-files";
import { otelSpans, type OtelApi } from "llm-large-files/otel";
import { calls, fakeModel, httpError, says, serviceLog, utf8, type Scripted } from "./fake-model.js";

type Recorded = { name: string; kind: number; attributes: Record<string, unknown>; parent?: Recorded; status?: { code: number; message?: string }; ended: boolean };

/** An OpenTelemetry API that records its spans, and keeps the active one in the async context. */
function recordingApi() {
  const active = new AsyncLocalStorage<Recorded>();
  const spans: Recorded[] = [];
  const api: OtelApi = {
    SpanKind: { INTERNAL: 0, CLIENT: 2 },
    SpanStatusCode: { ERROR: 2 },
    trace: {
      getTracer: () => ({
        startActiveSpan: (name, options, fn) => {
          const parent = active.getStore();
          const span: Recorded = { name, kind: options.kind ?? 0, attributes: { ...options.attributes }, ...(parent ? { parent } : {}), ended: false };
          spans.push(span);
          return active.run(span, () => fn({
            setAttribute: (key, value) => void (span.attributes[key] = value),
            setStatus: (status) => void (span.status = status),
            end: () => void (span.ended = true),
          })) as ReturnType<typeof fn>;
        },
      }),
    },
  };
  return { api, spans, current: () => active.getStore() };
}

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000, mapChunkTokens: 20_000 } });
  const log = await files.ingest({ id: "log-1", name: "app.log", bytes: utf8(serviceLog(2_000)) });
  return { files, log };
}
const search = { id: "provider-call-7", name: "search_document", args: { document_id: "log-1", query: "ERROR", mode: "exact", max_results: 3 } };
const readWhole = { name: "analyze_whole_document", args: { document_id: "log-1", task: "List the errors." } };

async function ask(script: Scripted[], more: Partial<AskOptions>, generateText?: () => Promise<string>) {
  const { files } = await library();
  const model = fakeModel(script, { id: "gemini-test", ...(generateText ? { generateText } : {}) });
  const events: AskEvent[] = [];
  const outcome = await askWithFiles({ files, model, documentIds: ["log-1"], messages: [{ role: "user", text: "How many errors?" }], questionId: "q-7", retry: { retries: 0 }, ...more, onEvent: (event) => events.push(event) })
    .then((result) => ({ result }), (error: unknown) => ({ error }));
  return { ...outcome, events, model } as { result?: Awaited<ReturnType<typeof askWithFiles>>; error?: unknown; events: AskEvent[]; model: typeof model };
}

describe("otelSpans", () => {
  it("takes the OpenTelemetry API as it is, with no SDK set up, and changes nothing of the question", async () => {
    // Compiles: the module is the type `otelSpans` asks for.
    const typed: OtelApi = realApi;
    const script = (): Scripted[] => [calls([search]), says("20 errors.", { usage: { inputTokens: 900, outputTokens: 12 } })];
    const [plain, traced] = [await ask(script(), {}), await ask(script(), { withSpan: otelSpans(typed, { provider: "gcp.gemini" }) })];
    expect(traced.result!.text).toBe(plain.result!.text);
    expect(JSON.stringify(traced.model.requests)).toBe(JSON.stringify(plain.model.requests));
    expect(traced.events.map((event) => event.type)).toEqual(plain.events.map((event) => event.type));
  });

  it("makes one span for the question, one for each request and one for each tool call, each a child of the right one", async () => {
    const tracer = recordingApi();
    /** The span that is active while each model request is being sent: what an HTTP client's span would be a child of. */
    const whileSending: string[] = [];
    const during = (reply: Scripted): Scripted => async (request, call, hooks) => {
      whileSending.push(tracer.current()?.name ?? "none");
      return typeof reply === "function" ? reply(request, call, hooks) : reply;
    };
    const run = await ask([
      during(calls([search, { id: "provider-call-8", ...readWhole }], { usage: { inputTokens: 1_000, cachedInputTokens: 400, outputTokens: 30, thoughtTokens: 10 }, finishReason: "STOP", finish: "complete", responseId: "resp-1", responseModel: "gemini-test-001" })),
      during(says("20 errors.", { usage: { inputTokens: 1_500, outputTokens: 12 }, finishReason: "STOP", finish: "complete" })),
    ], { withSpan: otelSpans(tracer.api, { provider: "gcp.gemini" }) }, async () => {
      whileSending.push(tracer.current()?.name ?? "none");
      return "Errors at (L97).";
    });
    expect(run.result!.answered).toBe(true);
    const { spans } = tracer;
    expect(spans.every((span) => span.ended)).toBe(true);
    expect(spans.every((span) => span.status === undefined)).toBe(true);

    const [question] = spans;
    expect(question).toMatchObject({ name: "invoke_agent llm-large-files", kind: 0 });
    expect(question!.parent).toBeUndefined();
    expect(question!.attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "llm-large-files", "gen_ai.provider.name": "gcp.gemini", "gen_ai.request.model": "gemini-test",
      "llm_large_files.question.id": "q-7", "llm_large_files.run.id": run.events[0]!.runId, "llm_large_files.documents": 1,
      "llm_large_files.answered": true, "llm_large_files.turns": 2, "gen_ai.usage.input_tokens": run.result!.usage.inputTokens, "gen_ai.usage.output_tokens": run.result!.usage.outputTokens,
    });

    const chats = spans.filter((span) => span.attributes["llm_large_files.request.role"] === "tools");
    expect(chats.map((span) => [span.name, span.kind, span.parent])).toEqual([["chat gemini-test", 2, question], ["chat gemini-test", 2, question]]);
    expect(chats[0]!.attributes).toEqual({
      "gen_ai.operation.name": "chat", "gen_ai.provider.name": "gcp.gemini", "gen_ai.request.model": "gemini-test",
      "llm_large_files.request.role": "tools", "llm_large_files.request.purpose": "turn", "llm_large_files.request.id": "req_1", "llm_large_files.request.turn": 1,
      "gen_ai.usage.input_tokens": 1_000, "gen_ai.usage.output_tokens": 30, "gen_ai.usage.cache_read.input_tokens": 400, "gen_ai.usage.reasoning.output_tokens": 10,
      "gen_ai.response.finish_reasons": ["STOP"], "llm_large_files.finish": "complete", "gen_ai.response.id": "resp-1", "gen_ai.response.model": "gemini-test-001", "llm_large_files.request.tool_calls": 2,
    });

    const tools = spans.filter((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
    expect(tools.map((span) => [span.name, span.kind, span.parent])).toEqual([["execute_tool search_document", 0, question], ["execute_tool analyze_whole_document", 0, question]]);
    expect(tools[0]!.attributes).toEqual({
      "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search_document", "gen_ai.tool.type": "function", "gen_ai.tool.call.id": "provider-call-7",
      "llm_large_files.call.id": "call_1", "llm_large_files.document.id": "log-1", "llm_large_files.tool.failed": false, "llm_large_files.tool.result_characters": expect.any(Number),
    });

    // The requests of the whole-file read are spans inside its tool call's.
    const readers = spans.filter((span) => span.attributes["llm_large_files.request.role"] === "reader");
    expect(readers.length).toBeGreaterThan(0);
    for (const reader of readers) expect(reader).toMatchObject({ name: "chat gemini-test", kind: 2, parent: tools[1] });
    // And while a request is being sent, its span is the active one.
    expect(whileSending.every((name) => name === "chat gemini-test")).toBe(true);
    expect(whileSending).toHaveLength(2 + readers.length);
    // Not a word of the documents, the question or the answer is on a span.
    const written = JSON.stringify(spans.map((span) => span.attributes));
    for (const text of ["ERROR", "How many errors", "20 errors", "List the errors", "worker-"]) expect(written).not.toContain(text);
  });

  it("marks a span that failed with the kind of its error, and never the error's words", async () => {
    const tracer = recordingApi();
    const run = await ask([calls([{ id: "c1", name: "read_document", args: { document_id: "log-1", start_line: 90_000 } }]), httpError(503, "upstream connect error for project secret-project-9")], { withSpan: otelSpans(tracer.api) });
    expect(run.error).toBeDefined();
    const failed = tracer.spans.filter((span) => span.status !== undefined);
    expect(failed.map((span) => [span.name, span.attributes["error.type"], span.status])).toEqual([
      ["invoke_agent llm-large-files", "server", { code: 2 }],
      ["chat gemini-test", "server", { code: 2 }],
    ]);
    expect(tracer.spans.every((span) => span.ended)).toBe(true);
    expect(JSON.stringify(tracer.spans.map((span) => [span.attributes, span.status]))).not.toContain("secret-project-9");
    // A tool call whose result is an error did its work: the span says so, and has no error status.
    const tool = tracer.spans.find((span) => span.name === "execute_tool read_document")!;
    expect(tool.attributes["llm_large_files.tool.failed"]).toBe(true);
    expect(tool.status).toBeUndefined();
    // Without a provider given, the attribute is left out.
    expect("gen_ai.provider.name" in tracer.spans[0]!.attributes).toBe(false);
  });

  it("takes the provider by model, another agent name, and attributes of the application's own", async () => {
    const tracer = recordingApi();
    await ask([says("Hello.")], {
      withSpan: otelSpans(tracer.api, {
        provider: (model) => (model.startsWith("gemini") ? "gcp.vertex_ai" : undefined),
        agentName: "files",
        tracerName: "my-app",
        attributes: (info) => (info.kind === "question" ? { "gen_ai.conversation.id": "chat-42", "llm_large_files.documents": 99 } : undefined),
      }),
    });
    expect(tracer.spans[0]).toMatchObject({ name: "invoke_agent files", attributes: { "gen_ai.agent.name": "files", "gen_ai.provider.name": "gcp.vertex_ai", "gen_ai.conversation.id": "chat-42", "llm_large_files.documents": 99 } });
    expect(tracer.spans[1]!.attributes["gen_ai.provider.name"]).toBe("gcp.vertex_ai");
    expect(() => otelSpans({} as OtelApi)).toThrow(/^otelSpans needs the OpenTelemetry API/);
  });
});

describe("AskOptions.withSpan", () => {
  it("is called for the question, each request and each tool call that runs, with what the span is of", async () => {
    const seen: SpanInfo[] = [];
    const ended: string[] = [];
    const withSpan: WithSpan = async (info, run) => {
      seen.push(info);
      try {
        return await run({ set: (outcome) => void ended.push(`${info.kind}:${Object.keys(outcome).sort().join(",")}`) });
      } finally {
        ended.push(`${info.kind} ended`);
      }
    };
    const again = { ...search, id: "provider-call-9" };
    const run = await ask([calls([search, again, { id: "c3", name: "do_magic", args: {} }]), says("20 errors.")], { withSpan });
    expect(seen).toEqual([
      { kind: "question", runId: run.events[0]!.runId, questionId: "q-7", model: "gemini-test", documents: 1 },
      { kind: "request", model: "gemini-test", role: "tools", purpose: "turn", requestId: "req_1", turn: 1 },
      // A call answered with a pointer, and one of a tool the question does not have, run nothing: no span.
      { kind: "tool", tool: "search_document", callId: "call_1", providerCallId: "provider-call-7", documentId: "log-1" },
      { kind: "request", model: "gemini-test", role: "tools", purpose: "turn", requestId: "req_2", turn: 2 },
    ]);
    expect(ended).toEqual([
      "request:toolCalls", "request ended",
      "tool:failed,resultCharacters", "tool ended",
      "request:toolCalls", "request ended",
      "question:answered,turns,usage", "question ended",
    ]);
  });

  it("fails the question with what it throws, and refuses what is no function", async () => {
    const boom = new Error("The tracer is down.");
    const thrown = await ask([says("Hello.")], { withSpan: (() => Promise.reject(boom)) as WithSpan });
    expect(thrown.error).toBe(boom);
    expect(thrown.events.at(-1)).toMatchObject({ type: "run.error" });
    expect(thrown.model.requests).toHaveLength(0);

    const bad = await ask([says("Hello.")], { withSpan: "otel" as unknown as WithSpan });
    expect(bad.error).toEqual(new TypeError("withSpan must be a function, such as otelSpans(api) of llm-large-files/otel, and is string."));
    expect(bad.model.requests).toHaveLength(0);
  });
});
