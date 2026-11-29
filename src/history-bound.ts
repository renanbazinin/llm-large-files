// The history policy (E1, decision 90, new in 0.99.17): how much of the stored tool rounds goes back
// to the model whole. The rounds of the last `fullQuestions` earlier questions go back as they were
// stored, and so do the newest `wholeReads` whole-file read results of the chat; the other results
// of older questions go back as their stand-ins (`stubResult`). Worked out from the messages alone,
// with no state: the stored rounds stay full. `askWithFiles` applies it with `history`; apps that
// send their history through the exporters call `boundHistory` before them. Both apply the pointer
// rule of src/history.ts after it, so no "already shown" points at a stand-in.
import { stubResultFor } from "./evidence.js";
import { isRemovedStandIn, unpointed } from "./history.js";
import { checkToolTurnVersion, laterResult, type ChatMessage, type ModelMessage, type ModelToolRound, type ToolAnswer, type ToolTurn } from "./model.js";
import { TOOL_NAMES } from "./tool-names.js";
import type { HistoryOptions, ToolResult } from "./types.js";
import { ALL_UNITS_ON, type Units } from "./units.js";

/** The earlier questions whose rounds stay whole, and the whole-file reads that do, when `history` names only one of them. */
export const DEFAULT_FULL_QUESTIONS = 2;
export const DEFAULT_WHOLE_READS = 2;

/** The policy as it is applied: both counts known. */
export type HistoryBound = { fullQuestions: number; wholeReads: number };

const isRound = (message: ModelMessage): message is ModelToolRound => message.role === "tools";

const shown = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value) : value === null ? "null" : Array.isArray(value) ? "an array" : typeof value === "number" ? String(value) : typeof value);

/** A count of `history`: a whole number from 0, or Infinity (everything whole). */
function countOf(name: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || Number.isNaN(value) || value < 0 || (Number.isFinite(value) && !Number.isInteger(value))) {
    throw new TypeError(`history.${name} must be a whole number from 0, or Infinity, and is ${shown(value)}.`);
  }
  return value;
}

/**
 * `history` checked: undefined, or an object whose counts are whole numbers from 0 (or Infinity)
 * and whose `unplanned` is "forget", "keep" or "send". Anything else is a TypeError, before any
 * request. Returns the policy to apply: none unless `fullQuestions` or `wholeReads` is given (the
 * other is then 2); `unplanned` alone bounds nothing.
 */
export function checkedHistory(given: unknown): HistoryBound | undefined {
  if (given === undefined) return undefined;
  if (given === null || typeof given !== "object" || Array.isArray(given)) throw new TypeError(`history must be an object such as { fullQuestions: 2, wholeReads: 2 }, and is ${shown(given)}.`);
  const { fullQuestions, wholeReads, unplanned } = given as Record<string, unknown>;
  if (unplanned !== undefined && unplanned !== "forget" && unplanned !== "keep" && unplanned !== "send") throw new TypeError(`history.unplanned must be "forget", "keep" or "send", and is ${shown(unplanned)}.`);
  const full = countOf("fullQuestions", fullQuestions);
  const reads = countOf("wholeReads", wholeReads);
  if (full === undefined && reads === undefined) return undefined;
  return { fullQuestions: full ?? DEFAULT_FULL_QUESTIONS, wholeReads: reads ?? DEFAULT_WHOLE_READS };
}

/**
 * Whether a result is one a whole-file read answered with: an answer or items, not an error, not a
 * stand-in (`dropped`, 0.99.16's forced ones included) and not a removed file's stand-in (E11).
 */
export function isWholeReadResult(call: { name: string }, result: ToolResult): boolean {
  return call.name === TOOL_NAMES.analyze && typeof result.error !== "string" && result.dropped !== true && !isRemovedStandIn(result);
}

/**
 * The results of the newest `count` whole-file reads among `messages` (`isWholeReadResult`), those
 * the policy keeps whole. By object: a round shortened later keeps the results it did not touch.
 */
export function newestWholeReads(messages: readonly ModelMessage[], count: number): Set<ToolResult> {
  const found: ToolResult[] = [];
  for (const message of messages) {
    if (!isRound(message)) continue;
    for (const answer of message.answers) if (isWholeReadResult(answer.call, answer.result)) found.push(answer.result);
  }
  return new Set(count > 0 ? found.slice(-Math.min(found.length, count)) : []);
}

/**
 * The messages with the policy applied, the model's form of them (`askWithFiles` after
 * `toMessages`). A user turn starts a question; the question being asked is the last one when the
 * messages end with a user turn, else the one after them. The rounds of the `fullQuestions`
 * questions before it stay as they are; in older ones each result goes back as its stand-in, but
 * for the newest `wholeReads` whole-file read results of all the messages. Then the pointer rule
 * (`unpointed`). Returns a new array of the same length; a message that did not change is the one
 * given. `units`: the question's prompt units, which shape a stand-in (u2, u3).
 */
export function boundMessages(messages: readonly ModelMessage[], bound: HistoryBound, units: Units = ALL_UNITS_ON, canPoint = true): ModelMessage[] {
  const users = messages.filter((message) => !isRound(message) && message.role === "user").length;
  const last = messages.at(-1);
  const asking = last && !isRound(last) && last.role === "user" ? users : users + 1;
  const kept = newestWholeReads(messages, bound.wholeReads);
  let question = 0;
  const out = messages.map((message): ModelMessage => {
    if (!isRound(message)) {
      if (message.role === "user") question++;
      return message;
    }
    if (asking - question <= bound.fullQuestions) return message;
    let touched = false;
    const answers = message.answers.map((answer): ToolAnswer => {
      if (kept.has(answer.result)) return answer;
      const stub = stubResultFor(answer.call, answer.result, (answer.files?.length ?? 0) > 0, units);
      if (!stub) return answer;
      touched = true;
      return { call: answer.call, result: stub };
    });
    return touched ? { ...message, answers } : message;
  });
  return unpointed(out, canPoint, out.length, units);
}

/**
 * The conversation an application sends again, with the history policy applied (E1): what
 * `askWithFiles({ history })` sends, for an app that sends its history through `geminiToolTurns`,
 * `openAiToolTurns` or `anthropicToolTurns`. The tool rounds of the last `fullQuestions` earlier
 * questions (a user turn starts one; 2 when only `wholeReads` is given) go back as they were
 * stored, and so do the newest `wholeReads` whole-file read results of the conversation (2 when only
 * `fullQuestions` is given); every other result of an older question goes back as the short
 * stand-in a result dropped to make room gets. A pointer ("already shown above") whose result is
 * now a stand-in becomes a "Not run then" note, as `askWithFiles` makes it. Each stored result is
 * given as a later question shows it (`laterResult`), as the exporters do. Pure: what is given is
 * not changed; not a deep copy either: the messages it leaves alone are the ones given, and a
 * rebuilt round shares its calls' `args`. Send what it returns; store the conversation as it was,
 * full. With neither count given, the messages are returned as they are. New in 0.99.17.
 */
export function boundHistory(messages: readonly ChatMessage[], history: HistoryOptions): ChatMessage[] {
  const bound = checkedHistory(history);
  if (!bound) return [...messages];
  // The model's form of the turns: a tool round as calls and answers, a text turn as one part.
  const model = messages.map((message): ModelMessage => {
    if (message.role !== "tools") return { role: message.role === "user" ? "user" : "assistant", parts: [] };
    checkToolTurnVersion(message);
    const answers = message.calls.map(({ result, ...call }) => ({ call, result: laterResult(result, call) }));
    return { role: "tools", calls: answers.map((answer) => answer.call), answers };
  });
  const bounded = boundMessages(model, bound);
  return messages.map((message, index): ChatMessage => {
    const round = bounded[index]!;
    if (message.role !== "tools" || !isRound(round)) return message;
    return { ...message, calls: round.answers.map(({ call, result }) => ({ ...call, result })) } satisfies ToolTurn;
  });
}
