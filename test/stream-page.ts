// A page that shows a question's events as the guide's generic `discardText` handler does
// (docs/guides/errors-and-reliability.md): text events add to the text, citation events place
// chips, and a notice with `discardText` keeps the first `keepChars` characters (all of it gone when
// absent) and drops the chips of its request. Used by the remark and cut-stream tests.
import type { AskEvent } from "llm-large-files";

export function pageView(events: readonly AskEvent[]): { text: string; chips: number[] } {
  let text = "";
  let chips: Array<{ at: number; requestId: string }> = [];
  for (const event of events) {
    if (event.type === "text") text += event.delta;
    else if (event.type === "citation") chips.push({ at: event.anchor.at, requestId: event.requestId });
    else if (event.type === "notice" && event.discardText) {
      const keep = event.keepChars ?? 0;
      text = text.slice(0, keep);
      chips = event.keepChars === undefined ? [] : chips.filter((chip) => chip.requestId !== event.requestId && chip.at <= keep);
    }
  }
  return { text, chips: chips.map((chip) => chip.at) };
}
