// The list of sources under an answer (0.99.19): each file once, with the places cited in it and
// the chips that open each. Browser-safe: types, and `sourceCard`.
import type { CitedSource } from "../sources.js";
import type { AnswerCitation } from "./answer-pieces.js";
import { sourceCard, type SourceCard } from "./source-card.js";

/** A file in a list of sources, with the places an answer cites in it. New in 0.99.19. */
export type SourcesListFile = {
  /** The document. Absent for the citations whose file could not be decided: one entry holds them all. */
  documentId?: string;
  /** The file's name; "" when it is not known. */
  title: string;
  /** True when the file is not part of the chat any more. */
  removed: boolean;
  /**
   * Each source of the file once, in the order the answer first cites them: the source, what its
   * card says (`sourceCard`), and the numbers of the chips that open it, in order.
   */
  places: Array<{ source: CitedSource; card: SourceCard; labels: number[] }>;
};

/**
 * The sources of an answer as a list to show under it: the files in the order the answer first
 * cites them, each with its places. A source that several chips open is listed once, with the
 * number of each chip. From `RunView.citations`, or `citationsOf(result)` for a stored answer.
 * New in 0.99.19.
 */
export function sourcesList(citations: readonly AnswerCitation[], language: "he" | "en" = "en"): SourcesListFile[] {
  const files = new Map<string, SourcesListFile>();
  const places = new Map<string, SourcesListFile["places"][number]>();
  for (const { anchor, sources } of citations ?? []) {
    for (const source of sources) {
      let place = places.get(source.key);
      if (!place) {
        const card = sourceCard(source, language);
        const id = source.documentId ?? "";
        let file = files.get(id);
        if (!file) {
          file = { ...(source.documentId !== undefined ? { documentId: source.documentId } : {}), title: card.title, removed: source.removed === true, places: [] };
          files.set(id, file);
        }
        place = { source, card, labels: [] };
        places.set(source.key, place);
        file.places.push(place);
      }
      if (!place.labels.includes(anchor.label)) place.labels.push(anchor.label);
    }
  }
  for (const place of places.values()) place.labels.sort((left, right) => left - right);
  return [...files.values()];
}
