// 0.99.17 review G8: with anthropic({ fallbacks }), a request that fell back once reports input_tokens
// for both attempts (usage.iterations): billed twice, but the request was no larger. meter.used
// (the batch and room_left) must take the attempt that answered as the request's size.
import { describe, expect, it, vi } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { anthropic } from "llm-large-files/anthropic";
import { serviceLog, utf8 } from "./fake-model.js";

type Json = Record<string, any>;

async function run(fellBack: boolean, prompt = 1_000) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const log = await files.ingest({ id: "log-1", name: "app.log", bytes: utf8(serviceLog(8_000)) });
  let count = 0;
  const fetch = vi.fn(async () => {
    count++;
    const usage = fellBack
      ? { input_tokens: prompt, output_tokens: 10, iterations: [{ type: "message", input_tokens: prompt, output_tokens: 5 }, { type: "fallback_message", input_tokens: prompt, output_tokens: 10 }] }
      : { input_tokens: prompt, output_tokens: 10 };
    const content = count === 1
      ? [{ type: "tool_use", id: "toolu_1", name: "read_document", input: { document_id: log.id, start_line: 1, end_line: 5 } }]
      : [{ type: "text", text: "The answer." }];
    return Response.json({ id: "msg_" + count, type: "message", role: "assistant", model: "claude-test", content, stop_reason: count === 1 ? "tool_use" : "end_turn", usage });
  });
  const model = anthropic({ model: "claude-test", apiKey: "k", stream: false, tokenScale: 1, contextTokens: 100_000, fallbacks: fellBack ? "default" : undefined, fetch: fetch as unknown as typeof globalThis.fetch });
  const result = await askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "What happened?" }] });
  const limit = result.budget.contextTokens - Math.floor(result.budget.reservedTokens / 2);
  return { sent: result.toolTurns[0]!.calls[0]!.result as Json, limit, usage: result.usage };
}

describe("a fallback's doubled count is not the request's size (G8)", () => {
  const promptOf = async () => Math.floor((await run(false)).limit * 0.4);

  it("the same prompt says no room_left without a fallback", { timeout: 30_000 }, async () => {
    const prompt = await promptOf();
    const plain = await run(false, prompt);
    expect(prompt).toBeLessThan(plain.limit / 2);
    expect(plain.sent).not.toHaveProperty("room_left");
  });

  it("nor after one fallback, and both attempts are still billed", { timeout: 30_000 }, async () => {
    const prompt = await promptOf();
    const fell = await run(true, prompt);
    expect(fell.sent).not.toHaveProperty("room_left");
    expect(fell.usage.inputTokens).toBe(4 * prompt);
  });
});
