// E2 (decision 91): with no `limits.inputTokens`, the default ceiling counts this question's own
// work: each chat request's input less its history part (the turns before the question, as they
// are sent then), against max(1M, toolTurns x the first request without history) + the whole-read
// allowance. A question with heavy own work stops at the same turn with or without a long history;
// before 0.99.17 the history raised the ceiling and spent it faster. `limits.inputTokens` counts
// everything, as before.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage, type ToolTurn } from "llm-large-files";
import type { ModelRequest } from "../src/model.js";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const LOG = "log-1";
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}| 2026-11-20 08:${String(i % 60).padStart(2, "0")}:00 INFO worker-${(i + from) % 8} handled /api/v2/orders/${from * 31 + i} in ${(i * 17) % 900} ms`).join("\n");

/** An earlier question with 24 reads of 300 lines: about 400,000 estimated tokens, kept full. */
function longHistory(): ChatMessage[] {
  const turn: ToolTurn = { role: "tools", version: 1, calls: Array.from({ length: 24 }, (_, k) => ({ id: `h${k}`, name: "read_document", args: { document_id: LOG, start_line: 1 + k * 300, end_line: 300 + k * 300 }, result: { document: "app.log", lines: `${1 + k * 300}-${300 + k * 300}`, total_lines: 4_000, text: lines(1 + k * 300, 300 + k * 300) } })) };
  return [{ role: "user", text: "Earlier question" }, turn, { role: "assistant", text: "Earlier answer" }];
}

async function ask(history: ChatMessage[], limits: AskOptions["limits"] = { toolTurns: 16 }) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  await files.ingest({ id: LOG, name: "app.log", bytes: utf8(serviceLog(4_000)) });
  // Every turn reads 600 new lines: the question's own work grows by a full result a turn.
  const model = fakeModel([(request: ModelRequest, index: number) => (request.toolChoice === "none" ? says("The answer.") : calls([{ id: `c${index}`, name: "read_document", args: { document_id: LOG, start_line: 1 + ((index * 600) % 3_400), end_line: 600 + ((index * 600) % 3_400) } }]))]);
  const notices: string[] = [];
  const result = await askWithFiles({ files, model, documentIds: [LOG], messages: [...history, { role: "user", text: "Read it all, a window at a time." }], wholeDocumentAnalysis: false, limits, onEvent: (event) => { if (event.type === "notice") notices.push(event.code); } });
  return { result, notices, toolRequests: model.requests.filter((request) => request.toolChoice === "auto").length };
}

describe("the default ceiling counts the question's own work (E2)", () => {
  it("stops a question with heavy own work at the same turn, with or without a long history", { timeout: 30_000 }, async () => {
    const alone = await ask([]);
    const after = await ask(longHistory());
    expect(alone.notices).toContain("budget_reached");
    expect(after.notices).toContain("budget_reached");
    expect(after.toolRequests).toBe(alone.toolRequests);
    // The history was sent every time, and counted in the usage as before.
    expect(after.result.usage.estimatedInputTokens ?? 0).toBeGreaterThan((alone.result.usage.estimatedInputTokens ?? 0) + after.toolRequests * 150_000);
  });

  it("counts everything against limits.inputTokens, as before", { timeout: 30_000 }, async () => {
    const alone = await ask([], { toolTurns: 16, inputTokens: 400_000 });
    const after = await ask(longHistory(), { toolTurns: 16, inputTokens: 400_000 });
    expect(after.toolRequests).toBeLessThan(alone.toolRequests);
  });
});
