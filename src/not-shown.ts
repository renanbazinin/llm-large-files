// Where lines a search did not show are, in the user's units (NOT-READ-WORDS, decision 71, unit
// u3): clauses or headings in a document, a sheet's rows in a workbook, rows in a CSV file, pages
// in a PDF, slides in a deck. The words come from the locators of the stored text (src/locators.ts),
// so they say only what a chip would say, and nothing when no unit is certain: then a note gives
// the count alone, never the lines. A log's, a text's and a JSON file's notes keep their lines,
// which are the file's own (CIT-1). New in 0.99.16.
import { describeLocator } from "./describe-locator.js";
import { deriveLocatorTables, locatorOfLine, locatorsOfRange, numberingOf, type LocatorTables } from "./locators.js";
import type { DocumentSource } from "./search.js";
import type { SourceLocator } from "./sources.js";
import { sliceWhole } from "./text.js";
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
 *   with a number and the clauses between them run in order ("Payments · clauses 4–29"); ends under
 *   different headings, by those headings (the words "from", the first heading quoted, "to", the
 *   last one quoted), each cut to 80 characters as a hit's `section` is; one end under a heading
 *   and the other under none, no words.
 * The words of a range are those of `locatorsOfRange`; of a document, built from `locatorOfLine` of
 * its two ends, as `locatorsOfRange` builds them, but a number of one end only is not taken, nor a
 * range whose numbers restart, go back or change their kind between its ends.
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
  if (headingA !== undefined && headingB !== undefined && idA !== idB) return `from ${JSON.stringify(cutHeading(headingA))} to ${JSON.stringify(cutHeading(headingB))}`;
  // One end under a heading and the other under none: the gap crosses a heading the words cannot name.
  if ((headingA === undefined) !== (headingB === undefined)) return undefined;
  const heading = headingA !== undefined && idA === idB ? cutHeading(headingA) : undefined;
  const na = sectionA?.numbering;
  const nb = sectionB?.numbering;
  const numbering = na === undefined || nb === undefined ? undefined : from === to ? na : clausesInOrder(t, from, to) ? `${na}-${nb}` : undefined;
  if (heading === undefined && numbering === undefined) return undefined;
  return describeLocator({ kind: "section", ...(heading !== undefined ? { headings: [heading] } : {}), ...(numbering !== undefined ? { numbering } : {}) }, "en") || undefined;
}

/** The characters a heading keeps in the words, as a hit's `section` keeps (src/search-sections.ts). */
const HEADING_CHARACTERS = 80;
const cutHeading = (heading: string): string => sliceWhole(heading, HEADING_CHARACTERS);

/** How a clause number is written: in brackets "(2)", after "סעיף", or followed by ")" or ".". */
function numberStyleOf(line: string): string {
  const text = line.trimStart().replace(/^(?:#{1,6}\s+|[-*+]\s+)/, "");
  if (text.startsWith("(")) return "(";
  if (/^סעיף\s/u.test(text)) return "סעיף";
  return /^[^\s.)]+(?:\.[^\s.)]+)*\)/u.test(text) ? ")" : ".";
}

/** "4.2" as [4, 2]; undefined for a number that is not digits ("b", "iv", a Hebrew numeral). */
const numberParts = (numbering: string): number[] | undefined => (/^\d+(?:\.\d+)*$/.test(numbering) ? numbering.split(".").map(Number) : undefined);

const isAfter = (one: number[], other: number[]): boolean => {
  for (let at = 0; at < Math.max(one.length, other.length); at++) {
    const a = one[at] ?? -1;
    const b = other[at] ?? -1;
    if (a !== b) return a > b;
  }
  return false;
};

/**
 * Whether the clause numbers of lines `from` to `to` run in order: both ends written the same way
 * with digits, and each line between written that way has a number past the one before. A list
 * that restarts ("1. 2. 3." then "1. 2."), a number repeated, or ends written two ways ("2." and
 * "(b)") are not one range of clauses. Numbers written another way (sub-items "(a)" under "2.")
 * are not counted.
 */
function clausesInOrder(t: LocatorTables, from: number, to: number): boolean {
  if (!t.lines) return false;
  const style = numberStyleOf(t.lines[from - 1] ?? "");
  if (numberStyleOf(t.lines[to - 1] ?? "") !== style) return false;
  let previous: number[] | undefined;
  for (let line = from; line <= to; line++) {
    const text = t.lines[line - 1] ?? "";
    const numbering = numberingOf(text);
    if (numbering === undefined || numberStyleOf(text) !== style) continue;
    const parts = numberParts(numbering);
    if (!parts || (previous && !isAfter(parts, previous))) return false;
    previous = parts;
  }
  return true;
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
