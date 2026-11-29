// The answer stream's two take-backs (0.99.17): a remark, text a model wrote in a request that went
// on to call tools (LOOP-2, E16), and the text of a request whose stream was cut and is sent again
// (LOOP-6, E24-E25). Both keep the text shown before that request (`keepChars`) and take the rest
// back. Nothing here changes what is sent to the model.
import { CitationHider } from "./citations.js";
import type { ModelReply } from "./model.js";
import type { RemarksMode } from "./types.js";

/** The remark notice, under "show": the text stays. */
export const REMARK_SHOWN = "The model wrote this before it called a tool: it is a remark, not the answer.";
/** The remark notice, under "hide": the page takes it back. */
export const REMARK_HIDDEN = "The model wrote this before it called a tool: it is a remark, not the answer, and is taken out of it.";
/** The notice before a cut request is sent again. */
export const ANSWER_RETRIED = "The model's reply was cut off on its way: what it had written is taken back, and the request is sent again.";

/** `remarks` checked: "show", "hide" or nothing. */
export function checkRemarks(given: unknown): asserts given is RemarksMode | undefined {
  if (given === undefined || given === "show" || given === "hide") return;
  // As the other options of askWithFiles say what they were given.
  const shown = typeof given === "string" ? JSON.stringify(given) : given === null ? "null" : typeof given;
  throw new TypeError(`remarks must be "show" or "hide", and is ${shown}.`);
}

/**
 * Whether the text of a reply is a remark: the reply asked for tool calls, or its tool call could
 * not be read, so the question goes on. Not a reply the provider refused.
 */
export function isRemark(reply: ModelReply): boolean {
  return !reply.blockReason && (reply.calls.length > 0 || reply.finish === "malformed_call");
}

/**
 * A remark as it was shown: the text its request showed, without the line break the loop put
 * before it (`separated`: the request began after other text).
 */
export function shownRemark(shown: string, separated: boolean): string {
  return separated && shown.startsWith("\n\n") ? shown.slice(2) : shown;
}

/** Where the text stood when a request began: what a take-back goes back to. */
export type TextMark = {
  /** The length of `text` (the model's text). */
  text: number;
  /** The length of the shown text: `keepChars`. */
  shown: number;
  /** The chips numbered so far ("token"). */
  labels: number;
  /** The requests whose text the hider had been given and flushed. */
  said: number;
};

/**
 * A fresh hider in the state the old one had at a mark: made as the first one was, fed again what
 * it was fed of the files (`fed`: every round read so far, with the files sent whole, so that a
 * citation form written in a file read in this question stays a word of the file), then given the
 * text of each request before the mark and flushed after each, as the old one was. What it shows
 * and the chips it places are dropped: they were shown already. `shown` is how much it showed.
 */
export function refedHider(make: () => CitationHider, fed: readonly unknown[], said: readonly string[]): { hider: CitationHider; shown: number } {
  const hider = make();
  for (const value of fed) hider.addToolResult(value);
  let shown = 0;
  for (const text of said) {
    shown += hider.push(text).length;
    hider.drainEntries();
    shown += hider.flush().length;
    hider.drainEntries();
  }
  return { hider, shown };
}

/**
 * Whether a cut request may be sent again within the question's ceilings (E24): the cut attempt
 * was paid (`paid`, as a request without usage is counted) and the retry costs `again` (as the
 * meter counts it now); a tool turn also keeps one request, and the room, for the answer's request
 * after it (`closing`), as `spent()` does before each tool turn.
 */
export function resendFits(given: { answering: boolean; paid: number; again: number; requests: number; maxRequests?: number | undefined; spent: number; ceiling: number; closing: number }): boolean {
  const kept = given.answering ? 0 : 1;
  if (given.maxRequests !== undefined && given.requests + 2 + kept > given.maxRequests) return false;
  if (!(given.ceiling < Number.POSITIVE_INFINITY)) return true;
  return given.spent + given.paid + given.again + (given.answering ? 0 : given.closing) <= given.ceiling;
}
