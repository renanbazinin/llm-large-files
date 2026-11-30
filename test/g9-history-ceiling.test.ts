// G9: E2's historyText is measured before the missing-step forget swap, so with a provider that
// reports its input, the default ceiling's history part is larger than what is resent, and the
// question's own work is understated: it runs more tool turns than the same requests otherwise.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type ChatMessage } from "llm-large-files";
import type { ModelRequest } from "../src/model.js";
import { estimateTokens } from "../src/text.js";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const LOG = "log-1";
const GONE = "gone-1";

async function ask(history: ChatMessage[]) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  await files.ingest({ id: LOG, name: "app.log", bytes: utf8(serviceLog(4_000)) });
  // The provider reports the input of what was sent.
  const reported = (request: ModelRequest) => ({ inputTokens: estimateTokens(JSON.stringify({ s: request.system, m: request.messages })), outputTokens: 10 });
  const model = fakeModel([(request: ModelRequest, index: number) => (request.toolChoice === "none" ? says("The answer.", { usage: reported(request) }) : calls([{ id: `c${index}`, name: "read_document", args: { document_id: LOG, start_line: 1 + ((index * 600) % 3_400), end_line: 600 + ((index * 600) % 3_400) } }], { usage: reported(request) }))]);
  const notices: string[] = [];
  const result = await askWithFiles({ files, model, documentIds: [GONE, LOG], onMissingDocuments: "drop", messages: [...history, { role: "user", text: "Read it all, a window at a time." }], wholeDocumentAnalysis: false, limits: { toolTurns: 16 }, onEvent: (event) => { if (event.type === "notice") notices.push(event.code); } });
  return { result, notices, model, toolRequests: model.requests.filter((request) => request.toolChoice === "auto").length };
}

describe("G9: the default ceiling's history part after the missing-step swap", () => {
  it("stops at the same turn as a chat that sends the very same requests", { timeout: 60_000 }, async () => {
    const long = await ask([{ role: "user", text: "Earlier question" }, { role: "assistant", text: `Earlier answer. ${"word ".repeat(60_000)}`, usedDocumentIds: [GONE] }]);
    const standIn = (long.model.requests[0]!.messages[1] as { parts: Array<{ text: string }> }).parts[0]!.text;
    expect(standIn).toMatch(/not shown/);
    const short = await ask([{ role: "user", text: "Earlier question" }, { role: "assistant", text: standIn }]);
    // What was sent is the same in both chats, request for request (up to where one stops).
    const n = Math.min(long.model.requests.length, short.model.requests.length) - 1;
    for (let i = 0; i < n; i++) expect(JSON.stringify(long.model.requests[i]!.messages)).toBe(JSON.stringify(short.model.requests[i]!.messages));
    expect(short.notices).toContain("budget_reached");
    expect(long.toolRequests).toBe(short.toolRequests);
  });
});

describe("G9: the attachments lines of earlier turns are history, not the question's own work", () => {
  it("stops at the same turn as the same chat without the earlier turn's attachments", { timeout: 60_000 }, async () => {
    // An earlier turn that came with many files, all gone now: its line is long, and resent each request.
    const gone = Array.from({ length: 3_000 }, (_, index) => `gone-${index}`);
    const marked = await ask([{ role: "user", text: "Earlier question", attachments: gone }, { role: "assistant", text: "Earlier answer." }]);
    const line = (marked.model.requests[0]!.messages[0] as { parts: Array<{ text: string }> }).parts.find((part) => part.text.startsWith("[Attached with this message:"));
    expect(line?.text.length).toBeGreaterThan(50_000);
    const plain = await ask([{ role: "user", text: "Earlier question" }, { role: "assistant", text: "Earlier answer." }]);
    expect(plain.notices).toContain("budget_reached");
    expect(marked.toolRequests).toBe(plain.toolRequests);
  });
});
