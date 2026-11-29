// The history policy (E1, decision 90): `boundHistory` and `AskOptions.history`. The rounds of the
// last `fullQuestions` earlier questions stay whole, and so do the newest `wholeReads` whole-file read
// results; older results go back as stand-ins, and a pointer to one becomes "Not run then". What
// askWithFiles sends with `history` is what `boundHistory` gives, through the three exporters too.
import { describe, expect, it } from "vitest";
import { askWithFiles, boundHistory, createLargeFiles, pruneToolTurns, MemoryDocumentStore, type AskOptions, type ChatMessage, type ToolTurn } from "llm-large-files";
import { anthropicToolTurns } from "llm-large-files/anthropic";
import { geminiToolTurns } from "llm-large-files/gemini";
import { openAiToolTurns } from "llm-large-files/openai";
import { POINTER_DROPPED_NOTE, REMOVED_NOTE } from "../src/history.js";
import { checkedHistory } from "../src/history-bound.js";
import type { ModelMessage, ModelToolRound } from "../src/model.js";
import { fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const LOG = "log-1";
const lineText = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}| 2026-11-20 08:00:00 INFO worker-${i % 8} request handled in ${i} ms`).join("\n");
const read = (id: string, from: number, to: number): ToolTurn["calls"][number] => ({ id, name: "read_document", args: { document_id: LOG, start_line: from, end_line: to }, result: { document: "app.log", lines: `${from}-${to}`, total_lines: 3_000, text: lineText(from, to), next_start_line: to + 1, tool_turns_left: 10 } });
const pointer = (id: string, from: number, to: number): ToolTurn["calls"][number] => ({ id, name: "read_document", args: { document_id: LOG, start_line: from, end_line: to }, result: { already_shown: true, note: "Not run: these lines are already shown above, in full. Use them.", tool_turns_left: 10 } });
const whole = (id: string, task: string, more: Record<string, unknown> = {}): ToolTurn["calls"][number] => ({ id, name: "analyze_whole_document", args: { document_id: LOG, task }, result: { document: "app.log", answer: `${task}: ${"the errors cluster around worker-3. ".repeat(400)}`, parts_read: 3, tool_turns_left: 10, ...more } });
const turn = (...list: ToolTurn["calls"]): ToolTurn => ({ role: "tools", version: 1, calls: list });

/** A stored chat of five questions, the sixth asked. */
function storedChat(): ChatMessage[] {
  return [
    { role: "user", text: "Q1" }, turn(read("a1", 1, 120)), { role: "assistant", text: "A1" },
    { role: "user", text: "Q2" }, turn(whole("b1", "timeline 2")), { role: "assistant", text: "A2" },
    { role: "user", text: "Q3" }, turn(whole("c1", "timeline 3"), read("c2", 400, 520)), { role: "assistant", text: "A3" },
    { role: "user", text: "Q4" }, turn(whole("d1", "timeline 4"), { id: "d2", name: "read_document", args: { document_id: LOG, start_line: 9_000 }, result: { error: "start_line 9000 is past the end of the file, which has 3000 lines." } }), { role: "assistant", text: "A4" },
    { role: "user", text: "Q5" }, turn(pointer("e1", 1, 120), read("e2", 900, 1_020)), { role: "assistant", text: "A5" },
    { role: "user", text: "Q6" },
  ];
}

const roundsOf = (messages: readonly ChatMessage[]) => messages.filter((message): message is ToolTurn => message.role === "tools");

describe("history checked (E1)", () => {
  it("bounds only when a count is given; the other is then 2", () => {
    expect(checkedHistory(undefined)).toBeUndefined();
    expect(checkedHistory({})).toBeUndefined();
    expect(checkedHistory({ unplanned: "send" })).toBeUndefined();
    expect(checkedHistory({ fullQuestions: 1 })).toEqual({ fullQuestions: 1, wholeReads: 2 });
    expect(checkedHistory({ wholeReads: 0 })).toEqual({ fullQuestions: 2, wholeReads: 0 });
    expect(checkedHistory({ fullQuestions: Number.POSITIVE_INFINITY, wholeReads: 3, unplanned: "keep" })).toEqual({ fullQuestions: Number.POSITIVE_INFINITY, wholeReads: 3 });
  });

  it("refuses what is not a policy", () => {
    for (const bad of [null, "2", 2, [], { fullQuestions: -1 }, { fullQuestions: 1.5 }, { wholeReads: Number.NaN }, { wholeReads: "2" }, { unplanned: "drop" }]) {
      expect(() => checkedHistory(bad), JSON.stringify(bad)).toThrow(TypeError);
    }
  });

  it("is checked by askWithFiles before any request", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const model = fakeModel([says("never")]);
    await expect(askWithFiles({ files, model, documentIds: [], messages: [{ role: "user", text: "hi" }], history: { fullQuestions: -2 } })).rejects.toThrow(TypeError);
    expect(model.requests).toHaveLength(0);
  });
});

describe("boundHistory (E1)", () => {
  it("keeps the last two earlier questions whole, and the newest two whole reads", () => {
    const given = storedChat();
    const before = JSON.stringify(given);
    const out = roundsOf(boundHistory(given, { fullQuestions: 2, wholeReads: 2 }));
    expect(JSON.stringify(given)).toBe(before);
    const [q1, q2, q3, q4, q5] = out.map((round) => round.calls.map((call) => call.result));
    // Q1 and Q2 are older than the two full questions (Q4, Q5).
    expect(q1![0]).toMatchObject({ dropped: true, lines: "1-120" });
    expect(String(q2![0]!.answer).length).toBeLessThanOrEqual(6_001);
    expect(q2![0]!.dropped).toBe(true);
    // Q3's whole read is one of the newest two (Q3, Q4): whole; its read is a stand-in.
    expect(q3![0]!.dropped).toBeUndefined();
    expect(String(q3![0]!.answer)).toContain("timeline 3");
    expect(String(q3![0]!.answer).length).toBeGreaterThan(10_000);
    expect(q3![1]).toMatchObject({ dropped: true, lines: "400-520" });
    // Full questions as stored (re-rendered: no tool_turns_left), the error too.
    expect(q4![0]!.dropped).toBeUndefined();
    expect(q4![1]!.error).toMatch(/past the end/);
    expect(q5![1]!.text).toBe(lineText(900, 1_020));
    for (const result of [q4![0]!, q5![1]!]) expect(result.tool_turns_left).toBeUndefined();
  });

  it("turns a pointer to a result now a stand-in into a \"Not run then\" note", () => {
    const out = roundsOf(boundHistory(storedChat(), { fullQuestions: 2, wholeReads: 2 }));
    expect(out[4]!.calls[0]!.result).toEqual({ dropped: true, note: POINTER_DROPPED_NOTE });
    // With Q1 whole, the pointer stays.
    const wide = roundsOf(boundHistory(storedChat(), { fullQuestions: 5, wholeReads: 2 }));
    expect(wide[4]!.calls[0]!.result.already_shown).toBe(true);
  });

  it("counts the question asked the same with or without it at the end", () => {
    const chat = storedChat();
    expect(roundsOf(boundHistory(chat.slice(0, -1), { fullQuestions: 2 }))).toEqual(roundsOf(boundHistory(chat, { fullQuestions: 2 })));
  });

  it("counts only whole reads that answered: not errors, stand-ins or removed files", () => {
    const chat: ChatMessage[] = [
      { role: "user", text: "Q1" }, turn(whole("a1", "timeline 1")), { role: "assistant", text: "A1" },
      { role: "user", text: "Q2" }, turn({ id: "b1", name: "analyze_whole_document", args: { document_id: LOG, task: "t" }, result: { error: "Could not read any part of app.log." } }), { role: "assistant", text: "A2" },
      { role: "user", text: "Q3" }, turn({ id: "c1", name: "analyze_whole_document", args: { document_id: LOG, task: "t" }, result: { document: "app.log", dropped: true, answer: "short", note: "x" } }), { role: "assistant", text: "A3" },
      { role: "user", text: "Q4" }, turn({ id: "d1", name: "analyze_whole_document", args: { document_id: LOG, task: "t" }, result: { document: "app.log", removed: true, note: "This file is not part of the conversation any more." } }), { role: "assistant", text: "A4" },
      { role: "user", text: "Q5" }, { role: "assistant", text: "A5" },
      { role: "user", text: "Q6" }, { role: "assistant", text: "A6" },
      { role: "user", text: "Q7" },
    ];
    const [q1] = roundsOf(boundHistory(chat, { fullQuestions: 2, wholeReads: 1 })).map((round) => round.calls[0]!.result);
    expect(q1!.dropped).toBeUndefined();
    const [none] = roundsOf(boundHistory(chat, { fullQuestions: 2, wholeReads: 0 })).map((round) => round.calls[0]!.result);
    expect(none!.dropped).toBe(true);
  });

  it("returns the messages as they are without a count", () => {
    const chat = storedChat();
    expect(boundHistory(chat, { unplanned: "keep" })).toEqual(chat);
  });
});

describe("askWithFiles({ history }) sends what boundHistory gives (E1)", () => {
  async function asked(history: AskOptions["history"]) {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
    await files.ingest({ id: LOG, name: "app.log", bytes: utf8(serviceLog(3_000)) });
    const model = fakeModel([says("The answer.")]);
    await askWithFiles({ files, model, documentIds: [LOG], messages: storedChat(), ...(history ? { history } : {}) });
    return model.requests[0]!;
  }
  const answersIn = (messages: ModelMessage[]) => messages.filter((message): message is ModelToolRound => message.role === "tools").map((round) => round.answers.map(({ call, result }) => ({ call, result })));

  it("in its first request and through the exporters", async () => {
    const history = { fullQuestions: 2, wholeReads: 2 };
    const sent = answersIn((await asked(history)).messages);
    const bound = roundsOf(boundHistory(storedChat(), history));
    expect(sent).toEqual(bound.map((round) => round.calls.map(({ result, ...call }) => ({ call, result }))));
    const asTurns: ToolTurn[] = sent.map((answers) => ({ role: "tools", version: 1, calls: answers.map(({ call, result }) => ({ ...call, result })) }));
    expect(geminiToolTurns(bound)).toEqual(geminiToolTurns(asTurns));
    expect(openAiToolTurns(bound)).toEqual(openAiToolTurns(asTurns));
    expect(anthropicToolTurns(bound)).toEqual(anthropicToolTurns(asTurns));
    expect(JSON.stringify(sent)).toContain(POINTER_DROPPED_NOTE);
  });

  it("sends every round as stored without it, or with unplanned alone", async () => {
    const plain = await asked(undefined);
    expect(answersIn(plain.messages).flat().some(({ result }) => result.dropped === true)).toBe(false);
    expect((await asked({ unplanned: "send" })).messages).toEqual(plain.messages);
  });
});

describe("a file left out of documentIds, with the history policy (E1 after E11, merged 0.99.17)", () => {
  // Q1's read and Q3's whole read are of salary.txt, which this question no longer lists: they go as
  // the removed stand-in first, then the policy runs, so the stand-ins never count as whole reads.
  const SALARY = "salary-1";
  const onSalary = (call: ToolTurn["calls"][number]): ToolTurn["calls"][number] => ({ ...call, args: { ...call.args, document_id: SALARY }, result: { ...call.result, document: "salary.txt" } });
  const chat = (): ChatMessage[] => storedChat().map((message, index) => (message.role === "tools" && (index === 1 || index === 7) ? { ...message, calls: message.calls.map((call, at) => (at === 0 ? onSalary(call) : call)) } : message));

  it("sends what boundHistory(pruneToolTurns(...)) gives, through the exporters too", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
    await files.ingest({ id: LOG, name: "app.log", bytes: utf8(serviceLog(3_000)) });
    const model = fakeModel([says("The answer.")]);
    const history = { fullQuestions: 2, wholeReads: 2 };
    await askWithFiles({ files, model, documentIds: [LOG], messages: chat(), history });
    const sent = model.requests[0]!.messages.filter((message): message is ModelToolRound => message.role === "tools").map((round) => round.answers.map(({ call, result }) => ({ call, result })));
    // The guide's way: the stored rounds pruned to the live files, then bounded.
    const stored = chat();
    const pruned = pruneToolTurns(roundsOf(stored), [LOG]);
    let next = 0;
    const app = boundHistory(stored.map((message) => (message.role === "tools" ? pruned[next++]! : message)), history);
    const bound = roundsOf(app);
    expect(sent).toEqual(bound.map((round) => round.calls.map(({ result, ...call }) => ({ call, result }))));
    const asTurns: ToolTurn[] = sent.map((answers) => ({ role: "tools", version: 1, calls: answers.map(({ call, result }) => ({ ...call, result })) }));
    expect(geminiToolTurns(bound)).toEqual(geminiToolTurns(asTurns));
    expect(openAiToolTurns(bound)).toEqual(openAiToolTurns(asTurns));
    expect(anthropicToolTurns(bound)).toEqual(anthropicToolTurns(asTurns));
    // The removed stand-ins stay as they are, and the two newest whole reads of app.log stay whole.
    expect(sent[0]![0]!.result).toEqual({ document: "salary.txt", removed: true, note: REMOVED_NOTE });
    expect(sent[2]![0]!.result).toEqual({ document: "salary.txt", removed: true, note: REMOVED_NOTE });
    expect(sent[1]![0]!.result.dropped).toBeUndefined();
    expect(sent[3]![0]!.result.dropped).toBeUndefined();
  });
});
