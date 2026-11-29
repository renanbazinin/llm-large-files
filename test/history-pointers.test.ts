// The pointer rule of askWithFiles (`unpoint`), moved to src/history.ts in 0.99.17 with no change of
// a byte, so that boundHistory (E1) can apply the same rule: a pointer ("already shown above") whose
// result is no longer shown in full becomes a "Not run then" stand-in. `oldUnpoint` below is the
// inline function of the reviewed 0.99.16 (src/ask.ts at 24e825d: keys and pointers with the
// question's units, review F34/F39), copied as it was, with its closure (messages, canPoint, asked,
// rawOwner, units) made parameters; the new one must give the same messages on every conversation
// and every set of units. (0.99.17's own change, a read that counts from the end keyed by the lines
// it reads (E26), is apart: these conversations have no negative lines.)
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type ChatMessage, type ToolResult } from "llm-large-files";
import { fakeModel, says } from "llm-large-files/testing";
import { POINTER_DROPPED_NOTE, pointerTo, unpointed } from "../src/history.js";
import type { ModelAdapter, ModelMessage, ModelToolRound, ToolAnswer } from "../src/model.js";
import { alreadyShown, TOOL_NAMES, toolCallKey } from "../src/tools.js";
import { ALL_UNITS_OFF, ALL_UNITS_ON, UNIT_NAMES, type Units } from "../src/units.js";

const isRound = (message: ModelMessage): message is ModelToolRound => message.role === "tools";

/** 0.99.16's `pointerTo` (src/ask.ts at 24e825d), as it was. */
function oldPointerTo(call: { name: string; args: Record<string, unknown> }, earlier: { call: { name: string; args: Record<string, unknown> }; result: ToolResult }, stored: boolean, units: Units): ToolResult | undefined {
  return earlier.result.redacted === true ? undefined : alreadyShown(call, earlier, stored, units);
}

/** 0.99.16's `unpoint` (src/ask.ts at 24e825d), as it was: it writes the rounds it changes into `messages`. */
function oldUnpoint(messages: ModelMessage[], canPoint: boolean, asked: number, rawOwner: WeakMap<ModelToolRound, ModelAdapter>, units: Units): void {
  const pointerTo = oldPointerTo;
  // What the answers before the one looked at hold, as they are now, found once in one pass:
  // the calls whose result is shown in full, by key, and the reads shown in full, by document,
  // with the question each was made in (stored questions are told apart by their user turns).
  const shownKeys = new Set<string>();
  const shownReads = new Map<unknown, Array<{ answer: ToolAnswer; index: number; question: number }>>();
  let question = 0;
  messages.forEach((message, index) => {
    if (!isRound(message)) {
      if (message.role === "user") question++;
      return;
    }
    let touched = false;
    /** The answers of this round so far that are not stand-ins, by key: a call made twice in a turn points to the first. */
    const inRound = new Map<string, ToolAnswer>();
    const answers: ToolAnswer[] = [];
    for (const answer of message.answers) {
      const key = toolCallKey(answer.call.name, answer.call.args, units);
      let now = answer;
      if (answer.result.already_shown === true) {
        const held = canPoint && ((key !== undefined && (inRound.has(key) || (answer.call.name !== TOOL_NAMES.read && shownKeys.has(key))))
          || (answer.call.name === TOOL_NAMES.read && (shownReads.get(answer.call.args.document_id) ?? [])
            .some((read) => pointerTo(answer.call, read.answer, read.index < asked && read.question !== question, units) !== undefined)));
        if (!held) {
          touched = true;
          now = {
            call: answer.call,
            result: {
              ...(typeof answer.result.document === "string" ? { document: answer.result.document } : {}),
              dropped: true,
              note: "Not run then: it repeated an earlier call whose result was later dropped from the conversation to make room. Call it again if you need it.",
            },
          };
        }
      } else if (key !== undefined && pointerTo(answer.call, answer, false, units) !== undefined) {
        // A result in full: what a later pointer may point to.
        if (answer.call.name === TOOL_NAMES.read) {
          const reads = shownReads.get(answer.call.args.document_id) ?? [];
          reads.push({ answer, index, question });
          shownReads.set(answer.call.args.document_id, reads);
        } else {
          shownKeys.add(key);
        }
      }
      if (key !== undefined && now.result.dropped !== true) inRound.set(key, now);
      answers.push(now);
    }
    if (!touched) return;
    const smaller: ModelToolRound = { ...message, answers };
    const owner = rawOwner.get(message);
    if (owner) rawOwner.set(smaller, owner);
    messages[index] = smaller;
  });
}

/** A small seeded generator, so that a failure can be run again. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const POINTER_NOTE = "Not run: this exact call was answered earlier in this conversation, and its result is still shown above in full.";

/** One answer of the kinds the rule tells apart: full results, pointers, stand-ins, cut, redacted and failed results. */
function answerOf(pick: () => number): ToolAnswer {
  const doc = pick() < 0.5 ? "doc-a" : "doc-b";
  const document = doc === "doc-a" ? "a.log" : "b.txt";
  const kind = Math.floor(pick() * 12);
  const start = [1, 5, 10, 150, 400][Math.floor(pick() * 5)]!;
  const end = start + [0, 9, 49, 199][Math.floor(pick() * 4)]!;
  // Some reads also name a sheet and rows (u2): with u2 off they are read, and keyed, as lines.
  const rows = pick() < 0.2 ? { sheet: "Sheet1", start_row: start, end_row: end } : {};
  const read = (result: ToolResult): ToolAnswer => ({ call: { id: `c${Math.floor(pick() * 1e6)}`, name: "read_document", args: { document_id: doc, start_line: start, end_line: end, ...rows } }, result });
  const search = (result: ToolResult): ToolAnswer => ({ call: { name: "search_document", args: { document_id: doc, query: pick() < 0.5 ? "ERROR" : "late fee", mode: "exact" } }, result });
  const overview = (result: ToolResult): ToolAnswer => ({ call: { name: "get_document_overview", args: { document_id: doc } }, result });
  switch (kind) {
    case 0:
    case 1:
      return read({ document, lines: `${start}-${end}`, total_lines: 1_000, text: "x" });
    case 2:
      return read({ document, lines: `${start}-${end}`, already_shown: true, note: "Not run: lines are already shown above in full." });
    case 3:
      return read({ document, lines: `${start}-${end}`, dropped: true, note: "A stand-in." });
    case 4:
      return read({ document, lines: `${start}-${end}`, total_lines: 1_000, text: "x", text_cut: true });
    case 5:
      return read({ document, lines: `${start}-${end}`, total_lines: 1_000, text: "x", redacted: true });
    case 6:
      return search({ document, total_matching_lines: 2, matches: [{ line: 3, text: "a" }, { line: 9, text: "b" }] });
    case 7:
      return search(pick() < 0.5 ? { document, already_shown: true, note: POINTER_NOTE } : { already_shown: true, note: POINTER_NOTE });
    case 8:
      return search({ document, error: "Nothing to search." });
    case 9:
      return overview({ document, total_lines: 1_000 });
    case 10:
      return overview({ document, already_shown: true, note: POINTER_NOTE });
    default:
      return { call: { name: "analyze_whole_document", args: { document_id: doc, task: "t" } }, result: pick() < 0.5 ? { document, answer: "y" } : { already_shown: true, note: POINTER_NOTE } };
  }
}

/** A conversation of user turns, answers and tool rounds, some rounds with a `raw` turn. */
function conversationOf(pick: () => number): ModelMessage[] {
  const messages: ModelMessage[] = [];
  const length = 1 + Math.floor(pick() * 14);
  for (let at = 0; at < length; at++) {
    const kind = pick();
    if (kind < 0.25) messages.push({ role: "user", parts: [{ text: `question ${at}` }] });
    else if (kind < 0.35) messages.push({ role: "assistant", parts: [{ text: `answer ${at}` }] });
    else {
      const answers = Array.from({ length: 1 + Math.floor(pick() * 4) }, () => answerOf(pick));
      messages.push({ role: "tools", calls: answers.map((answer) => answer.call), answers, ...(pick() < 0.3 ? { raw: { turn: at } } : {}) });
    }
  }
  return messages;
}

/** The units of a run: every unit on, every unit off, or each unit on or off at random. */
function unitsOf(pick: () => number): Units {
  const kind = pick();
  if (kind < 0.3) return ALL_UNITS_ON;
  if (kind < 0.6) return ALL_UNITS_OFF;
  return Object.fromEntries(UNIT_NAMES.map((name) => [name, pick() < 0.5])) as Units;
}

describe("the pointer rule moved to src/history.ts (0.99.17)", () => {
  it("gives the messages the reviewed inline rule of 0.99.16 gave, on 2,000 conversations, with and without pointers allowed, with any units", { timeout: 30_000 }, () => {
    const pick = random(17);
    let changed = 0;
    let kept = 0;
    for (let run = 0; run < 2_000; run++) {
      const messages = conversationOf(pick);
      const canPoint = pick() < 0.8;
      const asked = Math.floor(pick() * (messages.length + 1));
      const units = unitsOf(pick);
      const before = JSON.stringify(messages);
      const old = [...messages];
      oldUnpoint(old, canPoint, asked, new WeakMap(), units);
      const now = unpointed(messages, canPoint, asked, units);
      // Every unit on is the default, as toolCallKey's.
      if (units === ALL_UNITS_ON) expect(unpointed(messages, canPoint, asked)).toEqual(now);
      expect(now, `run ${run}`).toEqual(old);
      // Pure: the messages given are not changed, and a round that did not change is the same object.
      expect(JSON.stringify(messages)).toBe(before);
      expect(now).not.toBe(messages);
      now.forEach((message, index) => {
        if (message === messages[index]) kept++;
        else {
          changed++;
          expect(isRound(message)).toBe(true);
          // A copy of the round: its provider turn (`raw`) stays.
          expect((message as ModelToolRound).raw).toBe((messages[index] as ModelToolRound).raw);
          expect((message as ModelToolRound).calls).toBe((messages[index] as ModelToolRound).calls);
        }
      });
    }
    // The conversations do reach both branches.
    expect(changed).toBeGreaterThan(200);
    expect(kept).toBeGreaterThan(2_000);
  });

  it("names the same note, and pointerTo is the rule of 0.99.16", () => {
    expect(POINTER_DROPPED_NOTE).toBe("Not run then: it repeated an earlier call whose result was later dropped from the conversation to make room. Call it again if you need it.");
    const pick = random(5);
    for (let run = 0; run < 500; run++) {
      const one = answerOf(pick);
      const other = answerOf(pick);
      const stored = pick() < 0.5;
      const units = unitsOf(pick);
      expect(pointerTo(one.call, other, stored, units)).toEqual(oldPointerTo(one.call, other, stored, units));
    }
  });

  it("askWithFiles still makes a stored pointer whose result became a stand-in a \"Not run then\" note, and keeps one whose result is shown", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 200 } });
    const lines = Array.from({ length: 3_000 }, (_, index) => `2026-03-01 line ${index + 1} of the log`);
    const log = await files.ingest({ id: "log-1", name: "app.log", bytes: new TextEncoder().encode(lines.join("\n")) });
    const full = { document: "app.log", lines: "1-40", total_lines: 3_000, text: "1| a" };
    const pointer = { document: "app.log", lines: "5-9", already_shown: true, note: "Not run: lines 5-9 are already shown above in full." };
    const stored: ChatMessage[] = [
      { role: "user", text: "First?" },
      { role: "tools", version: 1, calls: [
        { id: "r1", name: "read_document", args: { document_id: log.id, start_line: 1, end_line: 40 }, result: { document: "app.log", lines: "1-40", dropped: true, note: "A stand-in." } },
        { id: "r2", name: "read_document", args: { document_id: log.id, start_line: 5, end_line: 9 }, result: pointer },
      ] },
      { role: "assistant", text: "One." },
      { role: "user", text: "Second?" },
      { role: "tools", version: 1, calls: [
        { id: "r3", name: "read_document", args: { document_id: log.id, start_line: 1, end_line: 40 }, result: full },
        { id: "r4", name: "read_document", args: { document_id: log.id, start_line: 5, end_line: 9 }, result: pointer },
      ] },
      { role: "assistant", text: "Two." },
      { role: "user", text: "Third?" },
    ];
    const model = fakeModel([says("Three.")]);
    await askWithFiles({ files, model, documentIds: [log.id], messages: stored });
    const sent = JSON.stringify(model.requests[0]!.messages);
    // The first pointer lost its result; the second still has it, in the same question.
    expect(sent.split(POINTER_DROPPED_NOTE).length - 1).toBe(1);
    expect(sent).toContain("Not run: lines 5-9 are already shown above in full.");
  });
});
