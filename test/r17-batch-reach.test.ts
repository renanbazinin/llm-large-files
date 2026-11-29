// 0.99.17 review G3: the u9 batch aims for 60% of the token limit; when what it may not shorten is
// already above 60%, it must not shorten every free result (on a request that already fits, or on
// every turn of the loop).
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage, type ToolTurn } from "llm-large-files";
import type { ModelRequest, ModelToolRound } from "../src/model.js";
import { UNITS, UNITS_0_99_16, type Units } from "../src/units.js";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const LOG = "log-1";
const words = ["errors", "cluster", "around", "worker", "orders", "latency", "spikes", "follow", "each", "request", "timeout", "retry", "queue", "backlog", "grows"];
const prose = (seed: number, characters: number) => {
  let out = "";
  for (let i = 0; out.length < characters; i++) out += `${words[(i * 7 + seed) % words.length]}${i % 11 === 10 ? ".\n" : " "}${i % 5 === 0 ? String(i * 13 + seed) + " " : ""}`;
  return out.slice(0, characters);
};
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}| 2026-11-20 08:${String(i % 60).padStart(2, "0")}:00 INFO worker-${(i + from) % 8} handled /api/v2/orders/${from * 31 + i} in ${(i * 17) % 900} ms`).join("\n");
const read = (id: string, from: number, to: number): ToolTurn["calls"][number] => ({ id, name: "read_document", args: { document_id: LOG, start_line: from, end_line: to }, result: { document: "app.log", lines: `${from}-${to}`, total_lines: 8_000, text: lines(from, to), next_start_line: to + 1 } });
const turn = (...list: ToolTurn["calls"]): ToolTurn => ({ role: "tools", version: 1, calls: list });

/** Two stored questions, each with two 40-line reads; the third asked. */
function chat(): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let q = 1; q <= 2; q++) out.push({ role: "user", text: `Question ${q}` }, turn(read(`r${q}a`, q * 1_000, q * 1_000 + 39), read(`r${q}b`, q * 1_000 + 500, q * 1_000 + 539)), { role: "assistant", text: `Answer ${q}` });
  out.push({ role: "user", text: "Question 3" });
  return out;
}
const shown = (request: ModelRequest) => request.messages.filter((m): m is ModelToolRound => m.role === "tools").flatMap((r) => r.answers).map((a) => (a.result.dropped === true ? "S" : String(a.result.lines)));

async function setup() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  await files.ingest({ id: LOG, name: "app.log", bytes: utf8(serviceLog(8_000)) });
  const contract = await files.ingest({ id: "contract", name: "contract.txt", bytes: utf8(prose(3, 150_000)) });
  return { files, ids: [LOG, contract.id] };
}

async function firstRequest(units?: Units) {
  const { files, ids } = await setup();
  const model = fakeModel([says("The answer.")], { contextTokens: 100_000, outputTokens: 0 });
  const estimates: number[] = [];
  const result = await askWithFiles({ files, model, documentIds: ids, messages: chat(), budget: { contextTokens: 100_000, inlineTokens: 70_000 }, history: { fullQuestions: 2, wholeReads: 2 }, onEvent: (e) => { if (e.type === "request.start") estimates.push(e.estimatedInputTokens ?? 0); }, ...(units ? { [UNITS]: units } : {}) } as AskOptions);
  const limit = result.budget.contextTokens - Math.floor(result.budget.reservedTokens / 2);
  return { inline: result.plan.inline.map((m) => m.id), reads: shown(model.requests[0]!), share: estimates[0]! / limit, steps: result.steps };
}

describe("the u9 batch when 60% cannot be reached (G3)", () => {
  it("does not stub the stored reads of a first request that already fits", { timeout: 60_000 }, async () => {
    const off = await firstRequest(UNITS_0_99_16);
    const on = await firstRequest();
    expect(off.inline).toContain("contract");
    expect(on.inline).toContain("contract");
    expect(off.share).toBeGreaterThan(0.8);
    expect(off.share).toBeLessThan(1);
    expect(off.reads).toEqual(["1000-1039", "1500-1539", "2000-2039", "2500-2539"]);
    expect(on.share).toBeGreaterThan(0.6);
    expect(on.reads.filter((r) => r !== "S").length).toBeGreaterThan(0);
    // The newest stored question (fullQuestions) keeps its reads.
    expect(on.reads.slice(2)).toEqual(["2000-2039", "2500-2539"]);
  });

  it("in the tool loop, does not keep only the last round each time the batch fires", { timeout: 60_000 }, async () => {
    const { files, ids } = await setup();
    const script = Array.from({ length: 8 }, (_, i) => calls([{ name: "read_document", args: { document_id: LOG, start_line: i * 40 + 1, end_line: i * 40 + 40 } }]));
    const model = fakeModel([...script, says("Done.")], { contextTokens: 100_000, outputTokens: 0 });
    await askWithFiles({ files, model, documentIds: ids, messages: [{ role: "user", text: "Read the log." }], budget: { contextTokens: 100_000, inlineTokens: 70_000 } } as AskOptions);
    const stripped = model.requests.map(shown).filter((reads) => reads.length >= 3 && reads.slice(0, -1).every((r) => r === "S"));
    expect(stripped).toEqual([]);
  });

  it("still shortens to 60% when 60% can be reached", { timeout: 60_000 }, async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    await files.ingest({ id: LOG, name: "app.log", bytes: utf8(serviceLog(8_000)) });
    const stored: ChatMessage[] = [];
    for (let q = 1; q <= 4; q++) stored.push({ role: "user", text: `Question ${q}` }, turn(...Array.from({ length: 6 }, (_, k) => read(`r${q}${k}`, q * 1_000 + k * 100, q * 1_000 + k * 100 + 39))), { role: "assistant", text: `Answer ${q}` });
    stored.push({ role: "user", text: "Question 5" });
    const model = fakeModel([says("The answer.")], { contextTokens: 40_000, outputTokens: 0 });
    const estimates: number[] = [];
    const result = await askWithFiles({ files, model, documentIds: [LOG], messages: stored, budget: { contextTokens: 40_000, inlineTokens: 1_000 }, onEvent: (e) => { if (e.type === "request.start") estimates.push(e.estimatedInputTokens ?? 0); } } as AskOptions);
    const limit = result.budget.contextTokens - Math.floor(result.budget.reservedTokens / 2);
    expect(shown(model.requests[0]!)).toContain("S");
    expect(estimates[0]! / limit).toBeLessThanOrEqual(0.62);
  });
});
