// The citations in a whole-file read's notes (CIT-13, new in 0.99.17). Since 0.99.17 a note cites
// with a mark, "[[L49]]", "[[L49-L52]]", "[[L96, L106]]", read by the one reader of marks
// (src/citation-marks.ts), and each line it names is checked against the parts the notes cover. A
// citation into another part, a part that could not be read or past the end of the file is taken
// out and counted; a note that cites its own whole part gets the part's words. Used on part notes,
// merge replies and the read's answer. A line told in words ("שורה 49", "line 49") is not read:
// it stays as the note wrote it.

import { MarkReader, markWritten, scanMarks, type MarkPlace } from "./citation-marks.js";

/** The lines notes may cite: the parts they cover, each with the heading line it was shown first. */
export type NoteScope = {
  parts: ReadonlyArray<{ from: number; to: number; heading?: number }>;
  /** The line ranges of the read's parts that could not be read. */
  failed: ReadonlyArray<readonly [number, number]>;
  /** The lines of the file. */
  lineCount: number;
  /** The words for lines `from` to `to`, a run of whole parts, in the note's language. */
  words: (from: number, to: number, language: "he" | "en") => string | Promise<string>;
  /** The file's name: a mark of its notes may carry it ("[[contract.docx:L49]]"), or none. */
  name?: string;
};

/** What became of the citations of some notes: those kept, those taken out by why, and those put into the words of their part. */
export type NotesChecked = { kept: number; dropped: { otherPart: number; failedPart: number; pastEnd: number }; converted: number };

export const noneChecked = (): NotesChecked => ({ kept: 0, dropped: { otherPart: 0, failedPart: 0, pastEnd: 0 }, converted: 0 });

/** Adds the counts of `one` to `sum`. */
export function countInto(sum: NotesChecked, one: NotesChecked): void {
  sum.kept += one.kept;
  sum.dropped.otherPart += one.dropped.otherPart;
  sum.dropped.failedPart += one.dropped.failedPart;
  sum.dropped.pastEnd += one.dropped.pastEnd;
  sum.converted += one.converted;
}

/** The reader of a file's notes: the notes are of that one file, named in a mark or not. */
const readerOf = (name: string | undefined): MarkReader => new MarkReader([{ id: "", name: name ?? "" }]);

/** The line ranges the marks of `text` name, in order: the notes of a file called `name`. */
export function noteCitations(text: string, name?: string): Array<[number, number]> {
  return scanMarks(text, readerOf(name)).flatMap((piece) => ("mark" in piece ? piece.mark.places.filter((place) => place.form === "line").map((place): [number, number] => [place.from, place.to]) : []));
}

/** `text` with the file's name in each of its marks: "[[L49]]" as "[[contract.docx:L49]]", as the question's model is asked to cite. */
export function marksWithFile(text: string, name: string): string {
  return scanMarks(text, readerOf(name)).map((piece) => ("text" in piece ? piece.text : piece.before + markWritten(piece.mark, name))).join("");
}

type Verdict = "kept" | "otherPart" | "failedPart" | "pastEnd";

/** Notes in Hebrew or English, by their letters. */
function languageOf(text: string): "he" | "en" {
  const hebrew = (text.match(/\p{Script=Hebrew}/gu) ?? []).length;
  const latin = (text.match(/\p{Script=Latin}/gu) ?? []).length;
  return hebrew > latin ? "he" : "en";
}

/**
 * `text` with each of its marks checked against `scope`, and what became of them. A line the notes
 * cover stays, written as "[[L49]]" with no file; one that is in another part, in a part that could
 * not be read, or past the end of the file goes, with the mark when nothing of it is left. A mark
 * that names one run of whole parts ("[[L1-L92]]", the part itself) is put into the words of that
 * place. A mark of rows names no line, and stays as written.
 */
export async function convertNoteCitations(text: string, scope: NoteScope): Promise<{ text: string; checked: NotesChecked }> {
  const parts = [...scope.parts].sort((left, right) => left.from - right.from);
  /** The covered lines as ranges, those that touch made one. */
  const covered: Array<[number, number]> = [];
  for (const part of parts) {
    const last = covered.at(-1);
    if (last && part.from <= last[1] + 1) last[1] = Math.max(last[1], part.to);
    else covered.push([part.from, part.to]);
  }
  /** A range that starts at the heading line a part was shown, read from the part's first line. */
  const fromHeading = (from: number, to: number): [number, number] => {
    if (covered.some(([start, end]) => from >= start && from <= end)) return [from, to];
    const part = parts.find((one) => one.heading === from && to >= one.from);
    return part ? [part.from, to] : [from, to];
  };
  const verdictOf = (place: MarkPlace): Verdict => {
    if (place.from < 1 || place.to > scope.lineCount) return "pastEnd";
    if (place.from === place.to && parts.some((part) => part.heading === place.from)) return "kept";
    const [from, to] = fromHeading(place.from, place.to);
    if (covered.some(([start, end]) => from >= start && to <= end)) return "kept";
    if (scope.failed.some(([start, end]) => place.from <= end && place.to >= start)) return "failedPart";
    return "otherPart";
  };
  /** The lines of a run of whole parts that the range names, if it names one. */
  const wholeParts = (place: MarkPlace): [number, number] | undefined => {
    const [from, to] = fromHeading(place.from, place.to);
    const first = parts.findIndex((part) => part.from === from);
    if (first === -1) return undefined;
    for (let index = first; index < parts.length; index++) {
      if (index > first && parts[index]!.from !== parts[index - 1]!.to + 1) return undefined;
      if (parts[index]!.to === to) return [from, to];
      if (parts[index]!.to > to) return undefined;
    }
    return undefined;
  };

  const checked = noneChecked();
  let language: "he" | "en" | undefined;
  let out = "";
  /** A mark was just taken out whole: of two separators left around its place, one goes ("A [[L5]], [[L250]], B" is "A [[L5]], B"). */
  let dropped = false;
  for (const piece of scanMarks(text, readerOf(scope.name))) {
    if ("text" in piece) {
      out += dropped && /[,;][ \t]*$/u.test(out) ? piece.text.replace(/^[ \t]*[,;]/u, "") : piece.text;
      dropped = false;
      continue;
    }
    dropped = false;
    const { mark } = piece;
    if (mark.places[0]!.form === "row") {
      out += piece.before + mark.written;
      continue;
    }
    const kept: MarkPlace[] = [];
    for (const place of mark.places) {
      const verdict = verdictOf(place);
      if (verdict === "kept") kept.push(place);
      else checked.dropped[verdict]++;
    }
    checked.kept += kept.length;
    // The part itself, cited whole, says nothing of where in it: the words of its place.
    const self = mark.places.length === 1 && kept.length === 1 ? wholeParts(kept[0]!) : undefined;
    if (self) {
      checked.converted++;
      out += `${piece.before}(${await scope.words(self[0], self[1], (language ??= languageOf(text)))})`;
    } else if (kept.length > 0) {
      out += piece.before + markWritten({ places: kept });
    } else {
      dropped = true;
    }
  }
  return { text: out, checked };
}
