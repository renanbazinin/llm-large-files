// What talk of lines is left in a shown answer, split into harmless and harmful (CIT-6): counts
// and hashes only, never text of the answer or the files. Ported from the review's line-talk.mjs,
// which is its specification. New in 0.99.14. Since 0.99.17 a row of a workbook is called wrong
// only by the text of the file: not when that text is not in hand, and not when the sentence names
// no cell of the row or of the text line of that number. A row of a CSV is called shifted by the
// text of the file too, or by its wrapped lines, which the metadata tells.
import { createHash } from "node:crypto";
import type { DocumentFormat } from "./types.js";
import type { LineTalk } from "./sources.js";
import { ROW_PREFIX_NO_SPACE, rowNumberOf } from "./workbook-lines.js";

/** A file of the question as the count reads it: its line `n` from `lineAt`, or "" when its text is not in hand. */
export type LineTalkFile = { id: string; name: string; format: DocumentFormat; lines: number; wrappedLines: number; lineAt?: (line: number) => string | undefined };

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const NUMBER = String.raw`\d{1,6}`;
const more = (separator: string) => String.raw`((?:\s*(?:${separator})\s*L?${NUMBER})*)`;
const FORMS: Array<{ word: "L" | "line" | "row" | "שורה" | "copy"; pattern: RegExp }> = [
  { word: "L", pattern: new RegExp(String.raw`(?<![\p{L}\p{N}_])[Ll] ?(${NUMBER})${more(String.raw`[-–—־,]|and|ו-?`)}(?![\p{L}\p{N}_])`, "gu") },
  { word: "line", pattern: new RegExp(String.raw`(?<![\p{L}\p{N}_])lines?\s+(?:no\.?\s*|number\s*)?(${NUMBER})${more(String.raw`[-–—,]|to|and`)}`, "giu") },
  { word: "row", pattern: new RegExp(String.raw`(?<![\p{L}\p{N}_])rows?\s+(?:no\.?\s*|number\s*)?(${NUMBER})${more(String.raw`[-–—,]|to|and`)}`, "giu") },
  { word: "שורה", pattern: new RegExp(String.raw`(?<![\p{L}\p{N}_])[בלמוהכש]{0,2}שור(?:ה|ות)\s+(?:(?:מס['׳"]?|מספר)\s*)?(${NUMBER})${more(String.raw`[-–—־,]|עד|ו-?|ל-?`)}`, "gu") },
  { word: "copy", pattern: /^\s*(\d{1,6})\|\s()/gmu },
];
const normalized = (text: string) => text.normalize("NFC").replace(/[‎‏‪-‮֑-ׇ]/g, "").replace(/(?<=\d),(?=\d{3})/g, "");
/** The cells of a line that name something: a number of 2 digits or more, or several words. */
const cellsOf = (line: string | undefined) => (line ?? "").replace(ROW_PREFIX_NO_SPACE, "").split(/[|,]/).map((cell) => normalized(cell.trim())).filter((cell) => cell.length >= 2 && (/\d{2,}/.test(cell) || /\s/.test(cell)));

type Kind = keyof LineTalk["left"]["harmless"] | keyof LineTalk["left"]["harmful"];

/**
 * The line and row numbers left in `text`, judged against `files`. `needs` is told each workbook or
 * CSV a number of which was judged without its text, because that text is not in hand.
 */
export function lineTalkOf(text: string, files: readonly LineTalkFile[], needs?: (file: LineTalkFile) => void): Pick<LineTalk, "verdict" | "left"> {
  const left: LineTalk["left"] = {
    mentions: 0,
    numbers: 0,
    harmfulMentions: 0,
    harmless: { logLine: 0, excelRow: 0, csvRow: 0 },
    harmful: { wrongWorkbookRow: 0, workbookTextLine: 0, documentLine: 0, csvShifted: 0, outOfRange: 0, unattributed: 0 },
    hashes: [],
  };
  const answer = sha(text);
  const plainText = normalized(text);
  const lineAt = (file: LineTalkFile, line: number) => file.lineAt?.(line) ?? "";
  // The first line of a CSV that starts inside a quoted field: rows and lines part from there.
  // With no text to look at there is none, as with a reader that gives no line: a row is called
  // shifted only by the text of the file, as a row of a workbook is called wrong (0.99.17).
  const breaks = new Map<string, number>();
  const firstBreak = (file: LineTalkFile) => {
    let at = breaks.get(file.id);
    if (at !== undefined) return at;
    at = Infinity;
    if (!file.lineAt) needs?.(file);
    else {
      let open = false;
      for (let line = 1; line <= file.lines; line++) {
        if (open) {
          at = line;
          break;
        }
        if (((lineAt(file, line).match(/"/g) ?? []).length) % 2) open = !open;
      }
    }
    breaks.set(file.id, at);
    return at;
  };
  // The text line of a row of a workbook: 0 when its text has no such row, and -1 when no line of
  // its text is in hand (no reader of its lines, or one that gives none), so that no row is looked for.
  const rowLines = new Map<string, number>();
  const lineOfRow = (file: LineTalkFile, row: number) => {
    const key = `${file.id}|${row}`;
    let at = rowLines.get(key);
    if (at !== undefined) return at;
    at = -1;
    for (let line = 1; file.lineAt && line <= file.lines; line++) {
      const stored = lineAt(file, line);
      if (rowNumberOf(stored) === row) {
        at = line;
        break;
      }
      if (stored) at = 0;
    }
    if (at < 0) needs?.(file);
    rowLines.set(key, at);
    return at;
  };
  let offset = 0;
  for (const line of plainText.split("\n")) {
    const taken: Array<[number, number]> = [];
    for (const { word, pattern } of FORMS) {
      pattern.lastIndex = 0;
      for (const match of line.matchAll(pattern)) {
        const start = match.index;
        const end = start + match[0].length;
        if (taken.some(([from, to]) => start < to && from < end)) continue;
        taken.push([start, end]);
        const numbers = [Number(match[1]), ...[...(match[2] ?? "").matchAll(/\d{1,6}/g)].map((found) => Number(found[0]))];
        // The file: one named on the line, the nearest; else the only file; else the only one the numbers fit.
        const named = files
          .map((file) => {
            const places = [file.name, file.id].map((name) => line.indexOf(name)).filter((index) => index >= 0);
            return places.length ? { file, distance: Math.min(...places.map((index) => Math.abs(index - start))) } : undefined;
          })
          .filter((found): found is { file: LineTalkFile; distance: number } => found !== undefined)
          .sort((one, other) => one.distance - other.distance);
        let file = named[0]?.file ?? (files.length === 1 ? files[0] : undefined);
        if (!file) {
          const fit = files.filter((one) => numbers.every((number) => number <= one.lines));
          if (fit.length === 1) file = fit[0];
        }
        left.mentions++;
        left.numbers += numbers.length;
        left.hashes.push(sha(`${answer}|${offset + start}|${word}`));
        const verdicts: Kind[] = numbers.map((number): Kind => {
          if (!file) return "unattributed";
          if (number < 1 || number > file.lines) return "outOfRange";
          if (file.format === "log") return file.wrappedLines ? "documentLine" : "logLine";
          if (file.format === "csv") return file.wrappedLines || number >= firstBreak(file) ? "csvShifted" : "csvRow";
          if (file.format === "xlsx") {
            if (word === "L" || word === "line" || word === "copy") return "workbookTextLine";
            const rowLine = lineOfRow(file, number);
            // With no text to look at, the row cannot be called wrong.
            if (rowLine < 0) return "excelRow";
            if (!rowLine) return "wrongWorkbookRow";
            const sentence = `${line.slice(0, start)} ${line.slice(end)}`;
            const asLine = cellsOf(lineAt(file, number)).filter((cell) => sentence.includes(cell)).length;
            const asRow = cellsOf(lineAt(file, rowLine)).filter((cell) => sentence.includes(cell)).length;
            // A sentence that names no cell of either line says nothing against the row, whatever
            // the word. One that names as many of each is a tie: "Row" is the library's own word
            // for Excel's row, and "שורה" may as well be a line of the text.
            return asRow > asLine || (asRow === asLine && (word === "row" || asRow === 0)) ? "excelRow" : "wrongWorkbookRow";
          }
          return "documentLine";
        });
        const bad = verdicts.filter((verdict): verdict is keyof LineTalk["left"]["harmful"] => verdict in left.harmful);
        if (bad.length) {
          left.harmfulMentions++;
          for (const verdict of new Set(bad)) left.harmful[verdict]++;
        } else for (const verdict of new Set(verdicts)) left.harmless[verdict as keyof LineTalk["left"]["harmless"]]++;
      }
    }
    offset += line.length + 1;
  }
  return { verdict: left.harmfulMentions ? "harmful" : left.mentions ? "harmless" : "none", left };
}
