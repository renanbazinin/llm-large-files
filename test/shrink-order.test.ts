// u9's shrink (E5, with E1 and E3): on a window the history does not fit, old results are shortened
// in an order (covered reads, then the oldest, the whole reads the history policy keeps last), a
// request past 80% of the token limit is shortened to 60% in one step, and stored rounds are planned
// at their stand-ins' size, so a file sent whole does not turn into a card. With u9 off, the
// positional shrink of 0.99.16 (ROUNDS_KEPT), byte for byte.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, estimateTokens, MemoryDocumentStore, type AskOptions, type ChatMessage, type ToolTurn } from "llm-large-files";
import type { ModelMessage, ModelRequest, ModelToolRound } from "../src/model.js";
import { UNITS, UNITS_0_99_16, type Units } from "../src/units.js";
import { fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const LOG = "log-1";
const words = ["errors", "cluster", "around", "worker", "orders", "latency", "spikes", "follow", "each", "request", "timeout", "retry", "queue", "backlog", "grows"];
const prose = (seed: number, characters: number) => {
  let out = "";
  for (let i = 0; out.length < characters; i++) out += `${words[(i * 7 + seed) % words.length]}${i % 11 === 10 ? ".\n" : " "}${i % 5 === 0 ? String(i * 13 + seed) + " " : ""}`;
  return out.slice(0, characters);
};
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}| 2026-11-20 08:${String(i % 60).padStart(2, "0")}:00 INFO worker-${(i + from) % 8} handled /api/v2/orders/${from * 31 + i} in ${(i * 17) % 900} ms`).join("\n");
const read = (id: string, from: number, to: number): ToolTurn["calls"][number] => ({ id, name: "read_document", args: { document_id: LOG, start_line: from, end_line: to }, result: { document: "app.log", lines: `${from}-${to}`, total_lines: 8_000, text: lines(from, to), next_start_line: to + 1 } });
const whole = (id: string, seed: number): ToolTurn["calls"][number] => ({ id, name: "analyze_whole_document", args: { document_id: LOG, task: `timeline ${seed}` }, result: { document: "app.log", answer: prose(seed, 16_000), parts_read: 3 } });
const turn = (...list: ToolTurn["calls"]): ToolTurn => ({ role: "tools", version: 1, calls: list });

/** Five stored questions, each with a whole read and reads; the sixth asked. */
function chat(): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let q = 1; q <= 5; q++) out.push({ role: "user", text: `Question ${q}` }, turn(whole(`w${q}`, q), read(`r${q}a`, q * 1_000, q * 1_000 + 299), read(`r${q}b`, q * 1_000 + 300, q * 1_000 + 599)), { role: "assistant", text: `Answer ${q}` });
  out.push({ role: "user", text: "Question 6" });
  return out;
}

const roundsIn = (request: ModelRequest) => request.messages.filter((message): message is ModelToolRound => message.role === "tools");
const wholeAnswers = (request: ModelRequest) => roundsIn(request).flatMap((round) => round.answers).filter((answer) => answer.call.name === "analyze_whole_document").map((answer) => answer.result);
const estimateOf = (messages: ModelMessage[]) => messages.reduce((sum, message) => sum + (message.role === "tools" ? message.answers.reduce((inner, answer) => inner + estimateTokens(JSON.stringify(answer.result)) + 8, 0) : 0), 0);

async function ask(contextTokens: number, units?: Units, more: Partial<AskOptions> = {}) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
  await files.ingest({ id: LOG, name: "app.log", bytes: utf8(serviceLog(8_000)) });
  const model = fakeModel([says("The answer.")], { contextTokens, outputTokens: 0 });
  const steps: string[] = [];
  const result = await askWithFiles({ files, model, documentIds: [LOG], messages: chat(), budget: { contextTokens }, onStep: (line) => steps.push(line), ...more, ...(units ? { [UNITS]: units } : {}) } as AskOptions);
  return { result, steps, first: model.requests[0]!, limit: result.budget.contextTokens - Math.floor(result.budget.reservedTokens / 2) };
}

describe("u9: the shrink order on a tight window (E5)", () => {
  const history = { fullQuestions: 2, wholeReads: 2 };

  it("keeps the two whole reads the policy keeps, and shortens reads first", async () => {
    const { first, steps } = await ask(36_000, undefined, { history });
    const answers = wholeAnswers(first);
    expect(answers.filter((answer) => answer.dropped !== true)).toHaveLength(2);
    expect(answers.slice(-2).map((answer) => String(answer.answer).length)).toEqual([16_000, 16_000]);
    expect(steps.some((line) => line.startsWith("Older tool results were shortened"))).toBe(true);
    // The newest reads went before the protected whole reads.
    const reads = roundsIn(first).slice(-2).flatMap((round) => round.answers).filter((answer) => answer.call.name === "read_document");
    expect(reads.some((answer) => answer.result.dropped === true)).toBe(true);
  });

  it("with u9 off, the positional shrink of 0.99.16 can cut a protected whole read", async () => {
    const { first } = await ask(36_000, UNITS_0_99_16, { history });
    expect(wholeAnswers(first).slice(-2).some((answer) => answer.dropped === true)).toBe(true);
  });

  it("shortens a request past 80% of the token limit down to 60% (the batch)", async () => {
    // Full rounds (no policy) at 85% of the token limit of this window.
    const estimates: number[] = [];
    const probe = await ask(1_000_000, undefined, { onEvent: (event) => { if (event.type === "request.start") estimates.push(event.estimatedInputTokens ?? 0); } });
    const rounds = estimateOf(probe.first.messages);
    const limit = estimates[0]! / 0.85;
    const window = Math.ceil(limit + 32_000 > 256_000 ? limit + 32_000 : limit / 0.875);
    const on = await ask(window);
    const off = await ask(window, UNITS_0_99_16);
    expect(estimateOf(off.first.messages)).toBe(rounds);
    expect(estimateOf(on.first.messages)).toBeLessThanOrEqual(0.6 * on.limit);
    expect(on.steps.some((line) => line.startsWith("Older tool results were shortened"))).toBe(true);
    expect(off.steps.some((line) => line.startsWith("Older tool results were shortened"))).toBe(false);
  });
});

describe("u9: stored rounds planned at their stand-ins' size (E3)", () => {
  it("keeps a file sent whole whole while full rounds would make it a card", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    await files.ingest({ id: LOG, name: "app.log", bytes: utf8(serviceLog(8_000)) });
    const contract = await files.ingest({ id: "contract", name: "contract.txt", bytes: utf8(prose(3, 30_000)) });
    const run = async (units?: Units) => {
      const model = fakeModel([says("The answer.")], { contextTokens: 64_000, outputTokens: 0 });
      const result = await askWithFiles({ files, model, documentIds: [LOG, contract.id], messages: chat(), ...(units ? { [UNITS]: units } : {}) } as AskOptions);
      return result.plan.inline.map((meta) => meta.id);
    };
    expect(await run(UNITS_0_99_16)).not.toContain(contract.id);
    expect(await run()).toContain(contract.id);
  });
});
