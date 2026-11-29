// Where lines a search did not show are, in the user's units (NOT-READ-WORDS, decision 71, unit
// u3): clauses or headings in a document, a sheet's rows in a workbook, rows in a CSV file, pages
// in a PDF, slides in a deck. The words come from the locators of the stored text (src/locators.ts),
// so they say only what a chip would say, and nothing when no unit is certain: then a note gives
// the count alone, never the lines. A log's, a text's and a JSON file's notes keep their lines,
// which are the file's own (CIT-1). New in 0.99.16.
import { describeLocator } from "./describe-locator.js";
import { deriveLocatorTables, locatorOfLine, locatorsOfRange, type LocatorTables } from "./locators.js";
import type { DocumentSource } from "./search.js";
import type { SourceLocator } from "./sources.js";
import type { DocumentFormat } from "./types.js";

/**
 * The longest stored text whose locator tables a tool set derives for its notes, in UTF-16 units.
 * A longer one is not read again for a note: its notes give the count alone.
 */
export const PLACES_TEXT_CHARACTERS = 4_000_000;

/** The formats whose search notes name places in words: the others keep their lines. */
const FORMATS_WITH_PLACES: ReadonlySet<DocumentFormat> = new Set(["markdown", "docx", "html", "xlsx", "csv", "pdf", "pptx"]);

/** Whether the search notes of a document of `format` name what they leave out in words. */
export const notesInPlaces = (format: DocumentFormat | undefined): boolean => format !== undefined && FORMATS_WITH_PLACES.has(format);

/** The words of the places of lines `from` to `to`, or undefined: see `placeOfRange`. */
export type PlaceOf = (from: number, to: number) => string | undefined;

type Section = Extract<SourceLocator, { kind: "section" }>;

/**
 * The place of text lines `from` to `to` in words, as `describeLocator` writes it in English, or
 * undefined when no unit is certain. Blank lines at either end belong to nothing and are left out.
 * - a workbook: each sheet the lines cross, with its rows ("Sheet Sales · rows 5–40"), joined by
 *   "; " (up to 4 sheets);
 * - a CSV file: its rows; a PDF: its pages, with their printed labels; a deck: its slides;
 * - a document: the heading the two ends share, and the clauses when both ends' own lines start
 *   with a number ("Payments · clauses 4–29"); ends under different headings, by those headings
 *   (the words "from", the first heading quoted, "to", the last one quoted).
 * The words of a range are those of `locatorsOfRange`; of a document, built from `locatorOfLine` of
 * its two ends, as `locatorsOfRange` builds them, but a number of one end only is not taken.
 */
export function placeOfRange(t: LocatorTables, from: number, to: number): string | undefined {
  if (!notesInPlaces(t.format)) return undefined;
  let first = from;
  let last = to;
  if (t.lines) {
    while (first <= last && !(t.lines[first - 1] ?? "").trim()) first++;
    while (last >= first && !(t.lines[last - 1] ?? "").trim()) last--;
  }
  if (first > last) return undefined;
  if (t.format === "markdown" || t.format === "docx" || t.format === "html") return sectionsInWords(t, first, last);
  const range = locatorsOfRange(t, first, last);
  if (range.unresolved || range.locators.some((locator) => locator.kind === "document")) return undefined;
  const words = range.locators.map((locator) => describeLocator(locator, "en"));
  return words.every(Boolean) ? words.join("; ") : undefined;
}

/** The place of lines `from` to `to` of a document with headings and numbered clauses, or undefined. */
function sectionsInWords(t: LocatorTables, from: number, to: number): string | undefined {
  const a = locatorOfLine(t, from);
  const b = locatorOfLine(t, to);
  const sectionA = a.locator.kind === "section" ? (a.locator as Section) : undefined;
  const sectionB = b.locator.kind === "section" ? (b.locator as Section) : undefined;
  const headingA = sectionA?.headings?.at(-1);
  const headingB = sectionB?.headings?.at(-1);
  const idA = a.headingIds?.at(-1);
  const idB = b.headingIds?.at(-1);
  if (headingA !== undefined && headingB !== undefined && idA !== idB) return `from ${JSON.stringify(headingA)} to ${JSON.stringify(headingB)}`;
  const heading = headingA !== undefined && idA === idB ? headingA : undefined;
  const na = sectionA?.numbering;
  const nb = sectionB?.numbering;
  const numbering = na !== undefined && nb !== undefined ? (na === nb ? na : `${na}-${nb}`) : undefined;
  if (heading === undefined && numbering === undefined) return undefined;
  return describeLocator({ kind: "section", ...(heading !== undefined ? { headings: [heading] } : {}), ...(numbering !== undefined ? { numbering } : {}) }, "en") || undefined;
}

/** The locator tables of the documents of one tool set, derived once each, for the notes of its searches. */
export type Places = {
  /**
   * The words for the lines of `document`, or undefined when its notes keep their lines (a log, a
   * text, a JSON file). A text too long to read again, or one that cannot be read, gives words for
   * no lines: its notes give the count alone, never the lines.
   */
  of(document: DocumentSource, signal?: AbortSignal): Promise<PlaceOf | undefined>;
};

/** The words of a document whose places are not known: none, so that a note gives the count alone. */
const NO_PLACE: PlaceOf = () => undefined;

/** `Places` for one tool set: the tables are kept for as long as the tool set is, and read once per document. */
export function createPlaces(): Places {
  const tables = new Map<string, Promise<LocatorTables | undefined>>();
  return {
    async of(document, signal) {
      if (!notesInPlaces(document.meta.format)) return undefined;
      const id = document.meta.id;
      let found = tables.get(id);
      if (!found) {
        found = document.characters > PLACES_TEXT_CHARACTERS
          ? Promise.resolve(undefined)
          : document.readText().then((text) => deriveLocatorTables({ meta: document.meta, text }), () => undefined);
        tables.set(id, found);
      }
      signal?.throwIfAborted();
      const derived = await found;
      return derived ? (from, to) => placeOfRange(derived, from, to) : NO_PLACE;
    },
  };
}
