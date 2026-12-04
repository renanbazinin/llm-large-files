// The answer stream's take-back (0.99.17): a remark, text a model wrote in a request that went on
// to call tools (LOOP-2, E16). Under `remarks: "hide"` the text shown before that request stays
// (`keepChars`) and the rest is taken back. Nothing here changes what is sent to the model.
import type { ScannerMemory } from "./citation-marks.js";
import type { ModelReply } from "./model.js";
import type { RemarksMode } from "./types.js";

/** The remark notice, under "show": the text stays. */
export const REMARK_SHOWN = "The model wrote this before it called a tool: it is a remark, not the answer.";
/** The remark notice, under "hide": the page takes it back. */
export const REMARK_HIDDEN = "The model wrote this before it called a tool: it is a remark, not the answer, and is taken out of it.";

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
  /** Where the scanner of citation marks stood (since 0.99.17): how much it had read, and the file of its last mark. */
  marks?: ScannerMemory;
};
