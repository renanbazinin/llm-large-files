// The room of a question (E3, E5; decisions 92 and 94, new in 0.99.17): the order in which old
// tool results are shortened, and the size stored rounds are planned at. Pure: `askWithFiles`
// holds the conversation and the meter, and asks these.
//
// Results are shortened in an order (results a later read covers, then the oldest, the whole
// reads the history policy keeps last), and stored rounds are planned at their stand-ins' size.
import { stubResult } from "./evidence.js";
import type { ModelMessage, ModelToolRound, ToolAnswer } from "./model.js";
import { TOOL_NAMES } from "./tool-names.js";
import type { ToolResult } from "./types.js";

/** Where a result is: the index of its round in the conversation, and of its answer in the round. */
export type Spot = { message: number; answer: number };

const isRound = (message: ModelMessage): message is ModelToolRound => message.role === "tools";

/** The lines a read result shows in full, [from, to], or undefined (not a read, a stand-in, a pointer, an error, a cut line). */
function linesShown(answer: ToolAnswer): [number, number] | undefined {
  const { call, result } = answer;
  if (call.name !== TOOL_NAMES.read || typeof result.error === "string" || result.dropped === true || result.already_shown === true || result.text_cut === true) return undefined;
  const found = /^(\d+)-(\d+)$/.exec(typeof result.lines === "string" ? result.lines : "");
  return found ? [Number(found[1]), Number(found[2])] : undefined;
}

/**
 * The results of `messages` before index `before`, in the order they are shortened (E5): `free`
 * are the reads whose lines a later read of the same document shows in full (covered), then every
 * other result, oldest first; `guarded`, the results of `protect` (the whole reads the history
 * policy keeps), oldest first, shortened only when nothing else is left.
 */
export function shrinkOrder(messages: readonly ModelMessage[], before: number, protect: ReadonlySet<ToolResult>): { free: Spot[]; guarded: Spot[] } {
  const reads: Array<{ spot: Spot; document: unknown; lines: [number, number] }> = [];
  messages.forEach((message, index) => {
    if (!isRound(message)) return;
    message.answers.forEach((answer, position) => {
      const lines = linesShown(answer);
      if (lines) reads.push({ spot: { message: index, answer: position }, document: answer.call.args.document_id, lines });
    });
  });
  const covered = new Set<string>();
  reads.forEach((read, at) => {
    if (reads.slice(at + 1).some((later) => later.document === read.document && later.lines[0] <= read.lines[0] && later.lines[1] >= read.lines[1])) covered.add(`${read.spot.message}:${read.spot.answer}`);
  });
  const first: Spot[] = [];
  const rest: Spot[] = [];
  const guarded: Spot[] = [];
  messages.slice(0, Math.max(0, before)).forEach((message, index) => {
    if (!isRound(message)) return;
    message.answers.forEach((answer, position) => {
      const spot = { message: index, answer: position };
      if (protect.has(answer.result)) guarded.push(spot);
      else if (covered.has(`${index}:${position}`)) first.push(spot);
      else rest.push(spot);
    });
  });
  return { free: [...first, ...rest], guarded };
}

/**
 * The rounds of `messages` as planning counts them (E3): each result at its stand-in's
 * size, but those of `keep` (the whole reads the history policy keeps), which stay whole. Copies;
 * a round with nothing to shorten is the one given.
 */
export function atStandInSize(messages: readonly ModelMessage[], keep: ReadonlySet<ToolResult>): ModelMessage[] {
  return messages.map((message) => {
    if (!isRound(message)) return message;
    let touched = false;
    const answers = message.answers.map((answer): ToolAnswer => {
      if (keep.has(answer.result)) return answer;
      const stub = stubResult(answer.call, answer.result, (answer.files?.length ?? 0) > 0);
      if (!stub) return answer;
      touched = true;
      return { call: answer.call, result: stub };
    });
    return touched ? { ...message, answers } : message;
  });
}
