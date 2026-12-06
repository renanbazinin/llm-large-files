// What a hover card says of a source (0.99.19): the file, the place in it as a person finds it
// there, and how sure that place is. The page words the states itself. Browser-safe: types, and
// `describeLocator`.
import { describeLocator } from "../describe-locator.js";
import type { CitedSource } from "../sources.js";

/**
 * How sure a source's place is:
 * - "ok": the place is decided;
 * - "removed": the file is not part of the chat any more (`CitedSource.removed`);
 * - "ambiguous": it may be one of several places (`CitedSource.candidates`);
 * - "unresolved": no file could be decided, or the cited lines are past the end of the file.
 * New in 0.99.19.
 */
export type SourceCardState = "ok" | "removed" | "ambiguous" | "unresolved";

/** The content of a source's hover card, as words and a state. New in 0.99.19. */
export type SourceCard = {
  /** The file's name; "" when no file could be decided. */
  title: string;
  /**
   * Where in the file, in words: "גיליון לקוחות · שורה 8", "page 3", "line 120". Several parts (a
   * range across sheets) are joined with "; ". "" when there is none to say: the file alone, a
   * removed file, a place that is only the file.
   */
  place: string;
  /** The title and the place as one label, "sales.xlsx, Sheet Customers · row 8": for an accessible name, or a line of a list of sources. */
  label: string;
  state: SourceCardState;
  /** False when the model was not shown the cited lines in this question (`CitedSource.shown`): a page may say so. */
  shown: boolean;
  /** The cited lines as the model was sent them, when the source has its quote: on the server, never in what `sseMessageOf` sends. */
  quote?: string;
};

/**
 * The content of the hover card of a source, in Hebrew or English: its file, its place
 * (`describeLocator` of each part) and its state. Text to put into the page as text, never as
 * HTML: a file's name is the user's. The lines themselves come from the preview route
 * (`fetchSourceLines`). New in 0.99.19.
 */
export function sourceCard(source: CitedSource | Omit<CitedSource, "quote">, language: "he" | "en" = "en"): SourceCard {
  const title = typeof source.name === "string" ? source.name : "";
  const removed = source.removed === true;
  const place = removed ? "" : (source.locators ?? []).map((locator) => describeLocator(locator, language)).filter(Boolean).join("; ");
  const state: SourceCardState = removed
    ? "removed"
    : (source.candidates?.length ?? 0) > 0
      ? "ambiguous"
      : source.documentId === undefined || source.seen === "past_end"
        ? "unresolved"
        : "ok";
  const quote = "quote" in source && typeof source.quote === "string" && source.quote ? source.quote : undefined;
  return { title, place, label: [title, place].filter(Boolean).join(", "), state, shown: source.shown === true, ...(quote !== undefined ? { quote } : {}) };
}
