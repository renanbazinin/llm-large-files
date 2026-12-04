// The citations of an answer, checked against what the tools showed the model. New in 0.10.0.
// Since 0.99.17 an answer cites with marks, "[[app.log:L1203]]", read by src/citation-marks.ts:
// this file holds the check alone. The hider of 0.99.12 to 0.99.15 (`CitationHider`,
// `hideCitations`), which read citations written in prose and took them out of the shown text,
// and `attributedCitations`, are gone.
import { scanMarks } from "./citation-marks.js";
import { mergeRanges, type Evidence, type NumberRange } from "./evidence.js";
import type { DocumentFormat } from "./types.js";

/** What `checkCitations` found in an answer (`AskResult.citations`). New in 0.10.0. */
export type CitationCheck = {
  /** Citations matched to a file and a line. */
  checked: number;
  /** Of those, the ones inside what the tools showed. A file sent whole counts as shown. */
  supported: number;
  /** Citations read but not checked: a mark with no file to go with, or the row of a workbook. */
  unchecked: number;
  /** The citations of lines the tools did not show: the document's name, and the line. */
  unsupported: Array<{ document: string; line: number }>;
  /**
   * Every citation read, in the order of the answer, the unchecked ones too: for a list of sources
   * beside the answer, or when the answer is shown without them (`AskOptions.showCitations`).
   * `checkCitations` always gives it; optional so that a `CitationCheck` made by hand still
   * compiles. New in 0.99.12.
   */
  cited?: LineCitation[];
};

/** A citation of an answer, as `checkCitations` read it (`CitationCheck.cited`). New in 0.99.12. */
export type LineCitation = {
  /** The name of the file it is of, as the question names the file. None when its mark names no file and the question has several. */
  document?: string;
  /** The ID of that file. When two files of the question have the name, the one that shows the lines, else the first. */
  documentId?: string;
  /** The first and last line, or row, it names ("L12-L14": 12 and 14; "L12": 12 and 12). */
  from: number;
  to: number;
  /** "line" ("L12"), or "row" ("Row 12"). */
  form: "line" | "row";
  /**
   * "supported": the tools showed every line it names (a file sent whole shows all of its lines);
   * "unsupported": they did not; "unchecked": no file was found for it, or it names a row of a workbook.
   */
  status: "supported" | "unsupported" | "unchecked";
};

/** The index of the first item of `items`, in order of `key`, whose key is `value` or more: `items.length` when none is. */
function firstFrom<T>(items: T[], key: (item: T) => number, value: number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (key(items[middle]!) < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The first line of `from`-`to` that `shown` does not hold, or undefined when it holds them all.
 * `shown` is in order, its ranges apart and not touching (`mergeRanges`).
 */
function firstNotShown(shown: NumberRange[] | "whole", from: number, to: number): number | undefined {
  if (shown === "whole") return undefined;
  // The range that holds `from`, if any: the last one that starts at or before it.
  const holding = shown[firstFrom(shown, (range) => range[0], from + 1) - 1];
  if (!holding || holding[1] < from) return from;
  return holding[1] >= to ? undefined : holding[1] + 1;
}

/**
 * Finds the citation marks of `text` ("[[name:L12]]", "[[name:L12-L14]]", "[[name:Sheet:Row 8]]",
 * read by `src/citation-marks.ts`) and checks them against `evidence`. `names` gives each document
 * ID's file name, and `formats` its format. Before 0.99.17 it read citations written in prose
 * ("(name L12)", "line 12", "שורה 12"), which answers no longer hold: they are not read.
 *
 * A mark is of the file it names, by its name or its document ID. With one file it may name none;
 * with several, a mark that names none is of the file of the mark before it in the text. A list in
 * one mark ("[[name:L4, L9]]") is one citation per place. A citation is supported when every line
 * it names was shown, by the lines of an evidence entry of that document. An entry with `whole` (a
 * file read whole, or sent whole) and no lines shows every line; one with lines (`[[1, lines]]`)
 * shows those, so a line past the end of the file is not supported. Two documents of one name
 * support it by either. A row ("Row 12") of a workbook (XLSX) is unchecked: it is the row of a
 * sheet, not a line. So is a mark with no file to go with. Every citation read is listed in
 * `cited`, in order, with what was found of it (since 0.99.12). New in 0.10.0.
 */
export function checkCitations(text: string, evidence: Evidence[], names: Record<string, string>, formats?: Record<string, DocumentFormat>): CitationCheck {
  const cited: LineCitation[] = [];
  const check: CitationCheck = { checked: 0, supported: 0, unchecked: 0, unsupported: [], cited };
  if (typeof text !== "string" || !text) return check;
  // The name of each document: the one given, else the one its evidence says.
  const nameById = new Map<string, string>(Object.entries(names ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  for (const entry of evidence) if (typeof entry.document === "string" && !nameById.has(entry.documentId)) nameById.set(entry.documentId, entry.document);
  // What was shown of each document: its lines, or all of it.
  const shown = new Map<string, NumberRange[] | "whole">();
  for (const entry of evidence) {
    const before = shown.get(entry.documentId);
    if (before === "whole") continue;
    if (entry.whole === true && !Array.isArray(entry.lines)) shown.set(entry.documentId, "whole");
    else if (entry.lines?.length) shown.set(entry.documentId, mergeRanges([...before ?? [], ...entry.lines]));
  }
  const documents = [...nameById].map(([id, name]) => ({ id, name }));
  for (const piece of scanMarks(text, documents)) {
    if (!("mark" in piece)) continue;
    const ids = piece.mark.ids;
    for (const place of piece.mark.places) {
      const lines = { from: place.from, to: place.to, form: place.form };
      // A row of a workbook is a row of a sheet: there is no line to check it against.
      const lined = ids.filter((id) => place.form === "line" || formats?.[id] !== "xlsx");
      if (!lined.length) {
        check.unchecked++;
        const id = ids[0];
        cited.push({ ...(id !== undefined ? { document: nameById.get(id) ?? id, documentId: id } : {}), ...lines, status: "unchecked" });
        continue;
      }
      check.checked++;
      const missing = lined.map((id) => firstNotShown(shown.get(id) ?? [], place.from, place.to));
      const showing = missing.findIndex((line) => line === undefined);
      const id = lined[Math.max(0, showing)]!;
      cited.push({ document: nameById.get(id) ?? id, documentId: id, ...lines, status: showing >= 0 ? "supported" : "unsupported" });
      if (showing >= 0) check.supported++;
      else check.unsupported.push({ document: nameById.get(lined[0]!) ?? lined[0]!, line: missing[0]! });
    }
  }
  return check;
}
