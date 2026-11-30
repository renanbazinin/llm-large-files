// The room meter's pure parts (E3, E5): the shrink order (covered reads, then the oldest, the whole
// reads the history policy keeps last), and rounds at their stand-ins' size for planning.
import { describe, expect, it } from "vitest";
import type { ModelMessage, ModelToolRound } from "../src/model.js";
import { atStandInSize, shrinkOrder } from "../src/room.js";

const text = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}| line ${from + i} of the log, with enough words to count`).join("\n");
const read = (id: string, from: number, to: number, more: Record<string, unknown> = {}) => ({ call: { id, name: "read_document", args: { document_id: "log", start_line: from, end_line: to } }, result: { document: "app.log", lines: `${from}-${to}`, total_lines: 5_000, text: text(from, to), ...more } });
const whole = (id: string) => ({ call: { id, name: "analyze_whole_document", args: { document_id: "log", task: "t" } }, result: { document: "app.log", answer: "x".repeat(20_000) } });
const round = (...answers: Array<ReturnType<typeof read> | ReturnType<typeof whole>>): ModelToolRound => ({ role: "tools", calls: answers.map((answer) => answer.call), answers });
const user = (text: string): ModelMessage => ({ role: "user", parts: [{ text }] });

describe("shrinkOrder (E5)", () => {
  const messages: ModelMessage[] = [
    user("Q1"), round(read("a", 1, 50), whole("w1")),
    user("Q2"), round(read("b", 300, 350), read("c", 10, 40)),
    user("Q3"), round(read("d", 1, 60), whole("w2")),
  ];
  const results = (spots: Array<{ message: number; answer: number }>) => spots.map((spot) => (messages[spot.message] as ModelToolRound).answers[spot.answer]!.call.id);

  it("covered reads first, then the oldest, then the protected whole reads", () => {
    const keep = new Set([(messages[1] as ModelToolRound).answers[1]!.result, (messages[5] as ModelToolRound).answers[1]!.result]);
    const { free, guarded } = shrinkOrder(messages, messages.length, keep);
    // a (1-50) and c (10-40) are inside d (1-60), a later read of the same file.
    expect(results(free)).toEqual(["a", "c", "b", "d"]);
    expect(results(guarded)).toEqual(["w1", "w2"]);
  });

  it("leaves out the rounds from `before` on, and covers nothing with a cut or dropped read", () => {
    const cut: ModelMessage[] = [user("Q1"), round(read("a", 1, 50)), user("Q2"), round(read("d", 1, 60, { text_cut: true }))];
    expect(shrinkOrder(cut, 3, new Set()).free.map((spot) => spot.message)).toEqual([1]);
    expect(shrinkOrder(cut, cut.length, new Set()).free.map((spot) => spot.message)).toEqual([1, 3]);
  });

  it("is a no-op order for a conversation without rounds", () => {
    expect(shrinkOrder([user("Q1")], 1, new Set())).toEqual({ free: [], guarded: [] });
  });
});

describe("atStandInSize (E3)", () => {
  it("counts each result at its stand-in, but the whole reads kept", () => {
    const messages: ModelMessage[] = [user("Q1"), round(read("a", 1, 200), whole("w1")), user("Q2")];
    const keep = new Set([(messages[1] as ModelToolRound).answers[1]!.result]);
    const [, planned] = atStandInSize(messages, keep) as [ModelMessage, ModelToolRound];
    expect(planned.answers[0]!.result).toMatchObject({ dropped: true, lines: "1-200" });
    expect(planned.answers[1]!.result).toBe(keep.values().next().value);
    // Not changed in place.
    expect((messages[1] as ModelToolRound).answers[0]!.result.dropped).toBeUndefined();
  });
});
