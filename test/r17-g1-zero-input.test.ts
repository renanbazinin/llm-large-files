// 0.99.17 review r2 (I2-history-cost-1): the own-work ceiling (E2, decision 91) with a provider that
// reports inputTokens 0 (an adapter's usageOf for a reply without input fields). The usage counts
// such a reply at the estimate (reportsInput), so the history part taken away from the spending must
// be the estimate too, not 0, or a long history raises the spending again. Without usage (the
// estimate path) the same history must also leave the count unchanged.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type ChatMessage, type ToolTurn } from "llm-large-files";
import type { ModelRequest } from "../src/model.js";
import { estimateTokens } from "../src/text.js";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const LOG = "log-1";
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}| 2026-11-20 08:${String(i % 60).padStart(2, "0")}:00 INFO worker-${(i + from) % 8} handled /api/v2/orders/${from * 31 + i} in ${(i * 17) % 900} ms`).join("\n");
function longHistory(): ChatMessage[] {
  const turn: ToolTurn = { role: "tools", version: 1, calls: Array.from({ length: 24 }, (_, k) => ({ id: `h${k}`, name: "read_document", args: { document_id: LOG, start_line: 1 + k * 300, end_line: 300 + k * 300 }, result: { document: "app.log", lines: `${1 + k * 300}-${300 + k * 300}`, total_lines: 4_000, text: lines(1 + k * 300, 300 + k * 300) } })) };
  return [{ role: "user", text: "Earlier question" }, turn, { role: "assistant", text: "Earlier answer" }];
}
const sizeOf = (request: ModelRequest) => estimateTokens(JSON.stringify(request.messages)) + estimateTokens(request.system ?? "") + estimateTokens(JSON.stringify(request.tools ?? []));

async function ask(history: ChatMessage[], ratio: number, toolTurns: number) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  await files.ingest({ id: LOG, name: "app.log", bytes: utf8(serviceLog(4_000)) });
  const model = fakeModel([(request: ModelRequest, index: number) => {
    const usage = ratio < 0 ? undefined : { inputTokens: Math.round(ratio * sizeOf(request)), outputTokens: 10 };
    const extra = usage ? { usage } : {};
    return request.toolChoice === "none" ? says("The answer.", extra) : calls([{ id: `c${index}`, name: "read_document", args: { document_id: LOG, start_line: 1 + ((index * 600) % 3_400), end_line: 600 + ((index * 600) % 3_400) } }], extra);
  }]);
  const notices: string[] = [];
  const result = await askWithFiles({ files, model, documentIds: [LOG], messages: [...history, { role: "user", text: "Read it all, a window at a time." }], wholeDocumentAnalysis: false, limits: { toolTurns }, onEvent: (event) => { if (event.type === "notice") notices.push(event.code); } });
  return { notices, input: result.usage.inputTokens, toolRequests: model.requests.filter((r) => r.toolChoice === "auto").length };
}

describe("own-work ceiling with a provider reporting inputTokens 0 (G1, review r2)", () => {
  // ratio -1: no usage at all (the estimate path); ratio 0: usage { inputTokens: 0 }.
  for (const [ratio, toolTurns] of [[-1, 40], [0, 40], [-1, 16], [0, 16]] as const) {
    it(`ratio ${ratio}, toolTurns ${toolTurns}: the history does not raise the ceiling`, { timeout: 60_000 }, async () => {
      const alone = await ask([], ratio, toolTurns);
      const after = await ask(longHistory(), ratio, toolTurns);
      expect(alone.notices).toContain("budget_reached");
      expect(after.notices).toContain("budget_reached");
      expect(after.toolRequests).toBe(alone.toolRequests);
    });
  }
});
