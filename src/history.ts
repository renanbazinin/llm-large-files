// The history of a conversation as it goes back to the model (0.99.17). The pointer rule moved here
// from askWithFiles with no change of a byte, so that `boundHistory` (E1) applies the same rule to
// what it bounds. Pure: the messages given are not changed.
import type { ModelMessage, ModelToolRound, ToolAnswer } from "./model.js";
import { alreadyShown, TOOL_NAMES, toolCallKey } from "./tools.js";
import type { ToolResult } from "./types.js";

/** The note of a pointer whose result is no longer in the conversation in full. */
export const POINTER_DROPPED_NOTE = "Not run then: it repeated an earlier call whose result was later dropped from the conversation to make room. Call it again if you need it.";

const isRound = (message: ModelMessage): message is ModelToolRound => message.role === "tools";

/**
 * `alreadyShown`, but never a pointer to a result that `onToolResult` replaced (`redacted: true`):
 * it does not hold what the call would return.
 */
export function pointerTo(call: { name: string; args: Record<string, unknown> }, earlier: { call: { name: string; args: Record<string, unknown> }; result: ToolResult }, stored = false): ToolResult | undefined {
  return earlier.result.redacted === true ? undefined : alreadyShown(call, earlier, stored);
}

/**
 * A pointer ("already shown above") whose result is no longer in the conversation in full (it was
 * shortened to make room, here or in an earlier question) is made a stand-in that says so: the
 * model must not be told to use what it no longer has. Every round is looked at, the kept ones too.
 * With a provider that clears old tool results on its side (`canPoint` false), every pointer is. So
 * is a pointer to a read of one line made in an earlier question than the pointer: 0.5.0 cut such
 * reads without saying so, and `shownBefore` does not point to them either.
 *
 * `asked` is the number of messages of earlier questions and the question asked (those before it
 * are stored). Returns a new array: a round that changed is a copy (`raw` kept), every other message
 * is the one given.
 */
export function unpointed(messages: readonly ModelMessage[], canPoint: boolean, asked: number): ModelMessage[] {
  const out = [...messages];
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
      const key = toolCallKey(answer.call.name, answer.call.args);
      let now = answer;
      if (answer.result.already_shown === true) {
        const held = canPoint && ((key !== undefined && (inRound.has(key) || (answer.call.name !== TOOL_NAMES.read && shownKeys.has(key))))
          || (answer.call.name === TOOL_NAMES.read && (shownReads.get(answer.call.args.document_id) ?? [])
            .some((read) => pointerTo(answer.call, read.answer, read.index < asked && read.question !== question) !== undefined)));
        if (!held) {
          touched = true;
          now = {
            call: answer.call,
            result: {
              ...(typeof answer.result.document === "string" ? { document: answer.result.document } : {}),
              dropped: true,
              note: POINTER_DROPPED_NOTE,
            },
          };
        }
      } else if (key !== undefined && pointerTo(answer.call, answer) !== undefined) {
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
    out[index] = { ...message, answers };
  });
  return out;
}
