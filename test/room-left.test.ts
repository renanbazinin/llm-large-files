// u10 (E5, decision 94): past half of the token limit, by what the provider counted last, each tool
// result says `room_left` next to `tool_turns_left`, rounded down to 1,000. Below half, or with u10
// off, the result is that of the 0.99.16 build. A later question never gets it back (`laterResult`).
// The count only says when: the fitting keeps its factor in [1, 2], so a provider that counts far
// fewer tokens than the estimate does not let a request grow past the limit.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, estimateTokens, MemoryDocumentStore, type AskOptions, type ChatMessage } from "llm-large-files";
import { laterResult } from "../src/model.js";
import { UNITS, UNITS_0_99_16, type Units } from "../src/units.js";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

async function ask(inputTokens: number, units?: Units, messages?: ChatMessage[]) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const log = await files.ingest({ id: "log-1", name: "app.log", bytes: utf8(serviceLog(8_000)) });
  const model = fakeModel([
    calls([{ id: "c1", name: "read_document", args: { document_id: log.id, start_line: 1, end_line: 100 } }, { id: "c2", name: "search_document", args: { document_id: log.id, query: "ERROR", mode: "exact" } }], { usage: { inputTokens, outputTokens: 10 } }),
    says("The answer.", { usage: { inputTokens: inputTokens + 3_000, outputTokens: 10 } }),
  ], { contextTokens: 100_000, outputTokens: 0 });
  const steps: string[] = [];
  const result = await askWithFiles({ files, model, documentIds: [log.id], messages: messages ?? [{ role: "user", text: "What happened?" }], onStep: (line) => steps.push(line), ...(units ? { [UNITS]: units } : {}) } as AskOptions);
  const limit = result.budget.contextTokens - Math.floor(result.budget.reservedTokens / 2);
  return { result, model, limit, steps, sent: result.toolTurns[0]!.calls.map((call) => call.result) };
}

describe("room_left (u10, E5)", () => {
  it("is in each result past half of the token limit, after tool_turns_left", async () => {
    const { sent, limit } = await ask(60_000);
    expect(limit).toBe(87_500);
    for (const result of sent) {
      const keys = Object.keys(result);
      expect(keys.at(-1)).toBe("room_left");
      expect(keys.at(-2)).toBe("tool_turns_left");
      expect(Number(result.room_left) % 1_000).toBe(0);
    }
    // The second result's room counts the first.
    expect(Number(sent[0]!.room_left)).toBeGreaterThanOrEqual(Number(sent[1]!.room_left));
    expect(Number(sent[0]!.room_left)).toBeLessThan(limit - 60_000);
  });

  it("is not there below half, nor with u10 off", async () => {
    for (const result of (await ask(20_000)).sent) expect(result).not.toHaveProperty("room_left");
    for (const result of (await ask(60_000, UNITS_0_99_16)).sent) expect(result).not.toHaveProperty("room_left");
    for (const result of (await ask(60_000, { ...UNITS_0_99_16, u9: true, u8: true, u11: true, u12: true, u13: true })).sent) expect(result).not.toHaveProperty("room_left");
  });

  it("does not go back to a later question", async () => {
    const first = await ask(60_000);
    const call = first.result.toolTurns[0]!.calls[0]!;
    expect(laterResult(call.result, call)).not.toHaveProperty("room_left");
    const later = await ask(10_000, undefined, [{ role: "user", text: "What happened?" }, ...first.result.toolTurns, { role: "assistant", text: first.result.modelText }, { role: "user", text: "And then?" }]);
    expect(JSON.stringify(later.model.requests[0]!.messages)).not.toContain("room_left");
  });

  it("a count far below the estimate never loosens the fitting", async () => {
    // A system text that leaves about 2,500 tokens of room by the estimate. The provider says 1
    // token: the factor stays at 1, so the read of 600 lines is cut to the room the estimate leaves,
    // and no room_left is told (by the count, the request is small).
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
    expect(sent).not.toHaveProperty("room_left");
    expect(String(sent.lines)).not.toBe("1-600");
    expect(JSON.stringify(sent).length).toBeLessThan(12_000);
  });
});
