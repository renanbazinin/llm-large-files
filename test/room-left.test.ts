// The fitting keeps its factor in [1, 2] (E5): a provider that counts far fewer tokens than the
// estimate does not let a request grow past the limit.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, estimateTokens, MemoryDocumentStore } from "llm-large-files";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

describe("the provider's count and the fitting (E5)", () => {
  it("a count far below the estimate never loosens the fitting", async () => {
    // A system text that leaves about 2,500 tokens of room by the estimate. The provider says 1
    // token: the factor stays at 1, so the read of 600 lines is cut to the room the estimate leaves.
    const sentence = "The application keeps its own rules for every answer it gives to its users. ";
    const perSentence = estimateTokens(sentence.repeat(100)) / 100;
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const log = await files.ingest({ id: "log-1", name: "app.log", bytes: utf8(serviceLog(8_000)) });
    const probe = fakeModel([says("x")], { contextTokens: 100_000, outputTokens: 0 });
    const estimates: number[] = [];
    await askWithFiles({ files, model: probe, documentIds: [log.id], messages: [{ role: "user", text: "What happened?" }], onEvent: (event) => { if (event.type === "request.start") estimates.push(event.estimatedInputTokens ?? 0); } });
    const system = sentence.repeat(Math.floor((87_500 - estimates[0]! - 2_500) / perSentence));
    const model = fakeModel([
      calls([{ id: "c1", name: "read_document", args: { document_id: log.id, start_line: 1, end_line: 600 } }], { usage: { inputTokens: 1, outputTokens: 1 } }),
      says("The answer."),
    ], { contextTokens: 100_000, outputTokens: 0 });
    const result = await askWithFiles({ files, model, documentIds: [log.id], system, messages: [{ role: "user", text: "What happened?" }] });
    const sent = result.toolTurns[0]!.calls[0]!.result;
    expect(String(sent.lines)).not.toBe("1-600");
    expect(JSON.stringify(sent).length).toBeLessThan(12_000);
  });
});
