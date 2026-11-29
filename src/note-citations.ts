// The citations in a whole-file read's notes (CIT-13, new in 0.99.16): every form a note writes a
// line in, put in the one form the hider reads ("(L49)", "(L49–52)", "(L96, L106, L116)") and
// checked against the parts the notes cover. A citation into another part, a part that could not be
// read or past the end of the file is taken out and counted; a note that cites its own whole part
// gets the part's words. Used on part notes, merge replies and the read's answer.

import { CitationHider } from "./citations.js";

/** The lines notes may cite: the parts they cover, each with the heading line it was shown first. */
export type NoteScope = {
  parts: ReadonlyArray<{ from: number; to: number; heading?: number }>;
  /** The line ranges of the read's parts that could not be read. */
  failed: ReadonlyArray<readonly [number, number]>;
  /** The lines of the file. */
  lineCount: number;
  /** The words for lines `from` to `to`, a run of whole parts, in the note's language. */
  words: (from: number, to: number, language: "he" | "en") => string | Promise<string>;
  /**
   * The file is a workbook or a CSV file: there "שורה" is the word for a row of the sheet, and the
   * part's words are rows too. A Hebrew "שורה N" is then left as written, unless it names a run of
   * whole parts (the lines the part was sent as). Review round 1 of 0.99.16 (F27, F28).
   */
  sheetRows?: boolean;
};

/** What became of the citations of some notes: those kept, those taken out by why, and those written in another form. */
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

const EDGE_AFTER = String.raw`(?![\p{L}\p{N}_])`;
/** A line number, with thousands after commas read as the hider reads them ("1,200"). */
const NUMBER = String.raw`(\d{1,3}(?:,\d{3}){1,2}|\d{1,9})`;
const RANGE_END = String.raw`(?:\s*[-–—־]\s*|\s+(?:to|עד)\s+)`;
const LETTER = String.raw`[Ll][  ]?`;

/** The first line a note cites in a run: "L12", "L12-14", "line 12", "lines 12 to 14", "בשורה 12", "שורות מס' 12–14". */
const HEAD = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:${LETTER}${NUMBER}(?:${RANGE_END}(?:${LETTER})?${NUMBER})?|([בלמוהכש]{0,2})(שור(?:ה|ות)|[Ll]ines?)\s+(?:(?:מס['׳]?|מספר)\s*)?${NUMBER}(?:${RANGE_END}${NUMBER})?)${EDGE_AFTER}`,
  "gu",
);
/** A later number of a list: ", 106", ", L106", ", 106-108". */
const NEXT = new RegExp(String.raw`\s*,\s*(${LETTER})?${NUMBER}(?:${RANGE_END}(?:${LETTER})?${NUMBER})?${EDGE_AFTER}`, "uy");
/** The clause of the label form "**שורה 97 (סעיף 95):**", after its line. */
const LABEL_TAIL = /^ \(((?:סעיף|סעיפים|clauses?|sections?)\s+[\d.]+(?:\s*[-–]\s*[\d.]+)?)\)(:?)\*\*(:?)/u;
/** Words in Hebrew that a prefix letter of "בשורה" can stand before. */
const HEBREW_NOUN = /^(?:סעיף|סעיפים|שורה|שורות|עמוד|עמודים|גיליון|שקופית|שקופיות|חלק|חלקים|פרק)(?![\p{L}])/u;

/**
 * After a line word, what makes it no line of the file (review round 1 of 0.99.16, F27, F28): a row
 * of a sheet ("שורה 128 בגיליון", the converter's own "שורות 44–88 בגיליון מכירות"), a line of
 * something else ("line 12 of the contract").
 */
const NOT_A_FILE_LINE_AFTER = /^[ \t]+(?:[בלמוהכש]{0,2}גיליון|של[ \t]+ה?גיליון|of[ \t])/u;
/** Before a line word, a form's line: "Form 1040, line 11", "בטופס 106 בשורה 158". */
const FORM_BEFORE = /(?:(?<![\p{L}\p{N}_])(?:[Ff]orm|[Ss]chedule)|(?<!\p{L})[בלמוהכש]{0,2}טופס)[ \t]+[\p{L}\p{N}-]+,?[ \t]*$/u;
/** The words a bracket may hold with a citation and nothing else: "(see L250)", "(ראו שורה 250)". */
const LEAD_IN = /^(?:see(?: also)?|cf\.?|at|in|on|from|per|source:?|found in|ראו|ראה|ר['׳]|מקור:?|לפי|עיינו)$/iu;
/** A list item or a line that starts with a citation and a colon: "- L250: …", "L250: …". */
const LINE_LABEL_BEFORE = /^[ \t]*(?:(?:[-*+•]|\d+[.)])[ \t]+)?$/u;

const numberOf = (written: string) => Number(written.replaceAll(",", ""));
/** After a number: a time or a decimal ("13:00", "2.5"); the end of a list (a bracket, a comma, the end of a sentence or a line). */
const TIME = /[:.]\d/uy;
const LIST_END = /[ \t]*(?:[)\],;\n]|\.(?!\d)|$)/uy;
const sticky = (pattern: RegExp, text: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};

/** A line or range of a run, and where it is written (with the separator before it, for a later number of a list). */
type Item = { from: number; to: number; letter: boolean; start: number; end: number };
type Run = { start: number; end: number; items: Item[]; prefix: string; word: string | undefined };

/** The runs of line citations in `text`: a first line and the later numbers of its list. */
function runsIn(text: string): Run[] {
  const runs: Run[] = [];
  HEAD.lastIndex = 0;
  for (let match = HEAD.exec(text); match; match = HEAD.exec(text)) {
    const word = match[4];
    const first = numberOf(word === undefined ? match[1]! : match[5]!);
    const secondText = word === undefined ? match[2] : match[6];
    const second = secondText === undefined ? first : numberOf(secondText);
    const items: Item[] = [{ from: Math.min(first, second), to: Math.max(first, second), letter: word === undefined, start: match.index, end: match.index + match[0].length }];
    let end = match.index + match[0].length;
    for (;;) {
      NEXT.lastIndex = end;
      const next = NEXT.exec(text);
      if (!next) break;
      const at = next.index + next[0].length;
      const letter = next[1] !== undefined;
      // Not a time or a decimal; after an L, a bare number only where the list ends.
      if (!letter && (sticky(TIME, text, at) || (word === undefined && !sticky(LIST_END, text, at)))) break;
      const a = numberOf(next[2]!);
      const b = next[3] === undefined ? a : numberOf(next[3]);
      items.push({ from: Math.min(a, b), to: Math.max(a, b), letter, start: next.index, end: at });
      end = next.index + next[0].length;
    }
    runs.push({ start: match.index, end, items, prefix: match[3] ?? "", word });
    HEAD.lastIndex = end;
  }
  return runs;
}

/** Every line and range the notes cite, in order, the later numbers of a list included. */
export function noteCitations(text: string): Array<[number, number]> {
  return runsIn(text).flatMap((run) => run.items.map((item): [number, number] => [item.from, item.to]));
}

type Verdict = "kept" | "otherPart" | "failedPart" | "pastEnd";

/** Notes in Hebrew or English, by their letters. */
function languageOf(text: string): "he" | "en" {
  // The letters of the citations themselves ("L12", "lines 3-5") do not count.
  const words = text.replace(/(?:[Ll]ines?\s+|[Ll][  ]?)(?=\d)/gu, "");
  const hebrew = (words.match(/\p{Script=Hebrew}/gu) ?? []).length;
  const latin = (words.match(/\p{Script=Latin}/gu) ?? []).length;
  return hebrew > latin ? "he" : "en";
}

/**
 * The citations of `text` in the one form the hider reads, each checked against `scope`, with what
 * became of them. A citation in L form whose numbers all stay is left as it was written.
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
  const verdictOf = (item: Item): Verdict => {
    if (item.from < 1 || item.to > scope.lineCount) return "pastEnd";
    if (item.from === item.to && parts.some((part) => part.heading === item.from)) return "kept";
    const [from, to] = fromHeading(item.from, item.to);
    if (covered.some(([start, end]) => from >= start && to <= end)) return "kept";
    if (scope.failed.some(([start, end]) => item.from <= end && item.to >= start)) return "failedPart";
    return "otherPart";
  };
  /** The lines of a run of whole parts that the range names, if it names one. */
  const wholeParts = (item: Item): [number, number] | undefined => {
    const [from, to] = fromHeading(item.from, item.to);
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
  let textLanguage: "he" | "en" | undefined;
  /** What is written so far, in pieces: joined once at the end. */
  const out: string[] = [];
  let cursor = 0;
  /** Takes spaces and tabs off the end of what is written. */
  const trimEnd = (): string => {
    while (out.length) {
      const last = out[out.length - 1]!;
      const trimmed = last.replace(/[ \t]+$/u, "");
      if (trimmed) {
        out[out.length - 1] = trimmed;
        return trimmed;
      }
      out.pop();
    }
    return "";
  };
  /** The spaces and tabs at `at`, and with `separator` a comma or semicolon among them. */
  const SPACES = /[ \t]*/uy;
  const SEPARATOR = /[ \t]*[,;][ \t]*/uy;
  const skip = (pattern: RegExp, at: number): number => {
    pattern.lastIndex = at;
    return pattern.exec(text) ? pattern.lastIndex : at;
  };
  /** A separator at a place, with the spaces before it; the end of a sentence, a bracket or a line. */
  const SEPARATOR_AHEAD = /[ \t]*[,;]/uy;
  const SENTENCE_END = /[ \t]*(?:[.!?)\]\n]|$)/uy;
  const BRACKET_AHEAD = /[ \t]*[,;][ \t]*[([][ \t]*/uy;
  /**
   * After a citation taken out, up to `at`: takes spaces off the end of what is written, and leaves
   * one separator where there were two (review round 1 of 0.99.16, F29). At the start of a line,
   * the spaces and a separator after `at` go; after a separator, a separator after `at` goes, or the
   * one written at the end of a sentence; after words, a separator after `at` goes when the next
   * citation follows it in its own bracket ("מוזג (L7), (L150)" → "מוזג (L150)").
   */
  const spaceAround = (at: number, nextStart?: number): number => {
    const last = trimEnd();
    if (last === "" || last.endsWith("\n")) return skip(SEPARATOR, skip(SPACES, at));
    if (/[,;]$/u.test(last)) {
      if (sticky(SEPARATOR_AHEAD, text, at)) return skip(SEPARATOR_AHEAD, at);
      if (sticky(SENTENCE_END, text, at)) out[out.length - 1] = last.slice(0, -1);
      return at;
    }
    if (nextStart !== undefined && skip(BRACKET_AHEAD, at) === nextStart) return skip(SEPARATOR_AHEAD, at);
    return at;
  };
  /** Takes a separator off the end of what is written, or skips the one after `at`. */
  const separatorAround = (at: number): number => {
    const last = out.length ? out[out.length - 1]! : "";
    const trimmed = last.replace(/[ \t]+$/u, "");
    if (/[,;]$/u.test(trimmed)) {
      out[out.length - 1] = trimmed.slice(0, -1);
      return at;
    }
    return skip(SEPARATOR, at);
  };
  /** The brackets open at each place, read once from the start of the text: a line closes them all. */
  let scanned = 0;
  let depth = 0;
  let open = -1;
  let lineStart = 0;
  const bracketsAt = (at: number): { depth: number; open: number; lineStart: number } => {
    for (; scanned < at; scanned++) {
      const char = text[scanned]!;
      if (char === "\n") {
        depth = 0;
        open = -1;
        lineStart = scanned + 1;
      } else if (char === "(" || char === "[") {
        if (depth === 0) open = scanned;
        depth++;
      } else if ((char === ")" || char === "]") && depth > 0) {
        depth--;
      }
    }
    return { depth, open, lineStart };
  };

  const runs = runsIn(text);
  /** Whether a run in line words names no line of the file, and stays as written (F27, F28). */
  const wordStays = (run: Run, lineStart: number): boolean => {
    if (run.word === undefined) return false;
    const after = text.slice(run.end, run.end + 80).split("\n", 1)[0]!;
    const lineBefore = text.slice(Math.max(lineStart, run.start - 60), run.start);
    if (NOT_A_FILE_LINE_AFTER.test(after) || FORM_BEFORE.test(lineBefore)) return true;
    const hebrew = /\p{Script=Hebrew}/u.test(run.word);
    return hebrew && scope.sheetRows === true && !(run.items.length === 1 && verdictOf(run.items[0]!) === "kept" && wholeParts(run.items[0]!) !== undefined);
  };
  /**
   * A citation of a group as the hider reads it: a line of a run, a line the hider reads and the
   * runs do not (a bare number after "and": "(L120 and 250)"), or a citation that names no line
   * and stays as written ("Row 5"), in `text` (review round 3 of 0.99.16, R3-wholeread-1, R3-wholeread-2).
   */
  type Entry = { start: number; end: number; item: Item; text?: undefined } | { start: number; end: number; item?: undefined; text: string };
  /**
   * The bracket opened at `openAt`, from the run `first` on, when the hider reads it as a citation
   * group and a citation in it is taken out: its runs, its citations in order and where it closes.
   * Undefined for a bracket not closed on its line, with a bracket inside it, with line words that
   * stay, or with no citation taken out (R2-wholeread-1).
   */
  const groupAt = (first: number, openAt: number, lineStart: number): { runs: Run[]; entries: Entry[]; close: number } | undefined => {
    const lineEnd = text.indexOf("\n", openAt);
    const limit = Math.min(lineEnd === -1 ? text.length : lineEnd, openAt + 2_000);
    const closeAfter = text.slice(openAt + 1, limit).search(/[()[\]]/u);
    if (closeAfter === -1) return undefined;
    const close = openAt + 1 + closeAfter;
    if (text[close] !== (text[openAt] === "(" ? ")" : "]")) return undefined;
    const inGroup: Run[] = [];
    for (let index = first; index < runs.length && runs[index]!.start < close; index++) {
      if (runs[index]!.end > close || wordStays(runs[index]!, lineStart)) return undefined;
      inGroup.push(runs[index]!);
    }
    const read = CitationHider.citationGroupItems(text.slice(openAt + 1, close));
    if (!read) return undefined;
    const runItems = inGroup.flatMap((one) => one.items);
    const used = new Set<Item>();
    const entries: Entry[] = [];
    /** Whether the list read last is of lines, so that a bare number after it is a line too. */
    let lines = false;
    for (const one of read) {
      const start = openAt + 1 + one.start;
      const end = openAt + 1 + one.end;
      const mine = runItems.find((item) => item.start < end && start < item.end);
      if (mine) {
        // Read otherwise by the two ("L100", a direction mark, "–200"): the bracket is read run by run.
        if (mine.from !== one.from || mine.to !== one.to) return undefined;
        if (!used.has(mine)) entries.push({ start: mine.start, end: mine.end, item: mine });
        used.add(mine);
        if (!one.listed) lines = true;
        continue;
      }
      if (!one.listed) lines = one.form === "line";
      if (lines) entries.push({ start, end, item: { from: one.from, to: one.to, letter: false, start, end } });
      else {
        // A row stays: as written, or a number of a row's list with its word ("Rows 5, 6" → "Row 6").
        const range = one.from === one.to ? `${one.from}` : `${one.from}–${one.to}`;
        entries.push({ start, end, text: one.listed ? `Row ${range}` : text.slice(start, end) });
      }
    }
    for (const item of runItems) if (!used.has(item)) entries.push({ start: item.start, end: item.end, item });
    entries.sort((left, right) => left.start - right.start);
    if (!entries.some((entry) => entry.item !== undefined && verdictOf(entry.item) !== "kept")) return undefined;
    return { runs: inGroup, entries, close };
  };

  for (const [runIndex, run] of runs.entries()) {
    if (run.start < cursor) continue;
    const brackets = bracketsAt(run.start);
    const before = text.slice(Math.max(brackets.lineStart, run.start - 8), run.start);
    const after = text.slice(run.end, run.end + 80).split("\n", 1)[0]!;
    const label = before.endsWith("**") ? LABEL_TAIL.exec(after) : null;
    const opening = /[([][ \t]*$/u.exec(before);
    const closing = /^[ \t]*[)\]]/u.exec(after);
    const enclosed = !label && opening !== null && closing !== null;
    const openAt = enclosed ? run.start - before.length + opening!.index : brackets.open;
    const inside = !label && !enclosed && brackets.depth > 0;
    const nextStart = runs[runIndex + 1]?.start;

    // Line words that name no line of the file stay as written, and are not counted (F27, F28): a
    // row of a sheet, a line of something else, a form's line; in a workbook, a Hebrew "שורה N"
    // unless it names the part's own lines.
    if (wordStays(run, brackets.lineStart)) continue;

    // A bracket the hider reads as a citation group, with a citation of another part in it (review
    // round 2 of 0.99.16, R2-wholeread-1): "(L120 and L250)" → "(L120)", "(L250 or L260)" goes whole.
    // Read once, at the group's first run; a bracket of the answer's own words is read run by run below.
    if (!label && !enclosed && brackets.depth === 1 && openAt >= cursor && !(runIndex > 0 && runs[runIndex - 1]!.start > openAt)) {
      const group = groupAt(runIndex, openAt, brackets.lineStart);
      if (group) {
        const keptEntries: Entry[] = [];
        for (const entry of group.entries) {
          if (entry.item === undefined) {
            keptEntries.push(entry);
            continue;
          }
          const verdict = verdictOf(entry.item);
          if (verdict === "kept") {
            checked.kept++;
            keptEntries.push(entry);
          } else checked.dropped[verdict]++;
        }
        const kept = keptEntries.flatMap((entry) => (entry.item === undefined ? [] : [entry.item]));
        const nextAfter = runs[runIndex + group.runs.length]?.start;
        if (keptEntries.length === 0) {
          // A Hebrew prefix letter on the bracket goes with it ("ו(L250 או L260)").
          out.push(text.slice(cursor, openAt).replace(/(?<![\p{L}\p{N}_])[בלמוהכש]{1,2}-?$/u, ""));
          cursor = spaceAround(group.close + 1, nextAfter);
          continue;
        }
        const self = keptEntries.length === 1 && kept.length === 1 ? wholeParts(kept[0]!) : undefined;
        checked.converted += self !== undefined ? 1 : kept.filter((item) => !item.letter).length;
        let list: string;
        if (self) {
          const word = group.runs.find((one) => one.items.includes(kept[0]!))?.word;
          const language = word !== undefined && /\p{Script=Hebrew}/u.test(word) ? "he" : (textLanguage ??= languageOf(text));
          list = await scope.words(self[0], self[1], language);
        } else {
          list = keptEntries
            .map(({ item, text: written }) => (item === undefined ? written : item.from === item.to ? `L${item.from}` : `L${item.from}–${item.to}`))
            .join(", ");
        }
        // The words before the first citation ("(see ") and after the last (" etc.)") stay.
        out.push(text.slice(cursor, group.entries[0]!.start), list, text.slice(group.entries.at(-1)!.end, group.close + 1));
        cursor = group.close + 1;
        continue;
      }
    }

    const verdicts = run.items.map(verdictOf);
    const keptItems = run.items.filter((_, index) => verdicts[index] === "kept");
    /** How a run whose every number is taken out goes, when it is not enclosed in its own bracket (F29). */
    let drop: "boldLabel" | "lineLabel" | "colon" | "separator" | "prefix" | "bracket" | "cut" | "leave" | undefined;
    let dropEnd = run.end;
    if (keptItems.length === 0 && !label && !enclosed) {
      const boldTail = before.endsWith("**") ? /^(?::\*\*|\*\*:)[ \t]*/u.exec(after) : null;
      const colonTail = /^[ \t]*:[ \t]*/u.exec(after);
      if (boldTail) {
        drop = "boldLabel";
        dropEnd = run.end + boldTail[0].length;
      } else if (colonTail && run.start - brackets.lineStart <= 16 && LINE_LABEL_BEFORE.test(text.slice(brackets.lineStart, run.start))) {
        drop = "lineLabel";
        dropEnd = run.end + colonTail[0].length;
      } else if (inside) {
        // Bounded, so that a long answer on one line stays one pass.
        const bracket = text.slice(openAt, Math.max(run.end, openAt + 2_000)).split("\n", 1)[0]!;
        const closeAfter = bracket.slice(run.end - openAt).search(/[)\]]/u);
        const closeAt = closeAfter === -1 ? -1 : run.end - openAt + closeAfter;
        const bracketText = closeAt === -1 ? bracket : bracket.slice(0, closeAt + 1);
        const rest = (bracketText.slice(1, run.start - openAt) + bracketText.slice(run.end - openAt, closeAt === -1 ? undefined : -1)).trim();
        const atStart = /^[([][ \t]*$/u.test(text.slice(openAt, run.start));
        if (atStart && colonTail) {
          // At the bracket's start before a colon: "(L8: קנס יומי)" → "(קנס יומי)".
          drop = "colon";
          dropEnd = run.end + colonTail[0].length;
        } else if (/[,;][ \t]*$/u.test(text.slice(openAt, run.start)) || /^[ \t]*[,;]/u.test(after)) drop = "separator";
        else if (/(?<![\p{L}\p{N}_])[בלמוהכש]{1,2}-$/u.test(before)) drop = "prefix";
        else if (closeAt !== -1 && LEAD_IN.test(rest)) {
          drop = "bracket";
          dropEnd = openAt + closeAt + 1;
        } else drop = run.word === undefined ? "leave" : "cut";
      } else {
        // An L with no bracket in a sentence is no citation, as the hider reads it ("the L2 cache", "cell L12").
        drop = run.word === undefined ? "leave" : "cut";
      }
      if (drop === "leave") continue;
    }
    for (const verdict of verdicts) {
      if (verdict === "kept") checked.kept++;
      else checked.dropped[verdict]++;
    }
    const self = !label && run.items.length === 1 && keptItems.length === 1 ? wholeParts(run.items[0]!) : undefined;
    const changed = label !== null || self !== undefined || keptItems.length < run.items.length || run.items.some((item) => !item.letter);
    checked.converted += keptItems.filter((item) => label !== null || self !== undefined || !item.letter).length;
    if (!changed) continue;

    const inner = keptItems.map((item) => (item.from === item.to ? `L${item.from}` : `L${item.from}–${item.to}`)).join(", ");
    if (label) {
      out.push(text.slice(cursor, run.start - 2));
      const colon = label[2] || label[3];
      out.push(keptItems.length ? `**${label[1]}** (${inner})${colon}` : `**${label[1]}**${colon}`);
      cursor = run.end + label[0].length;
      continue;
    }
    if (self) {
      const language = run.word !== undefined && /\p{Script=Hebrew}/u.test(run.word) ? "he" : (textLanguage ??= languageOf(text));
      const words = await scope.words(self[0], self[1], language);
      const bracket = enclosed || inside ? text.slice(openAt).split("\n", 1)[0]! : "";
      const closeAt = bracket.search(/[)\]]/u);
      const bracketText = closeAt === -1 ? bracket : bracket.slice(0, closeAt);
      if (inside && bracketText.replace(text.slice(run.start, run.end), "").includes(words)) {
        // The bracket already says it: the range goes, with its separator.
        out.push(text.slice(cursor, run.start));
        cursor = separatorAround(run.end);
        continue;
      }
      out.push(text.slice(cursor, run.start));
      out.push(run.prefix && HEBREW_NOUN.test(words) ? `${run.prefix}${words}` : words);
      cursor = run.end;
      continue;
    }
    if (keptItems.length) {
      out.push(text.slice(cursor, run.start));
      out.push(enclosed || inside ? inner : `(${inner})`);
      cursor = run.end;
      continue;
    }
    // Every number of the run is taken out.
    if (enclosed) {
      // A Hebrew prefix letter on the bracket goes with it ("ו(שורה 250)").
      out.push(text.slice(cursor, openAt).replace(/(?<![\p{L}\p{N}_])[בלמוהכש]{1,2}-?$/u, ""));
      cursor = spaceAround(run.end + closing![0].length, nextStart);
    } else if (drop === "boldLabel") {
      out.push(text.slice(cursor, run.start - 2));
      cursor = dropEnd;
    } else if (drop === "lineLabel" || drop === "colon") {
      out.push(text.slice(cursor, run.start));
      cursor = dropEnd;
    } else if (drop === "bracket") {
      out.push(text.slice(cursor, openAt).replace(/(?<![\p{L}\p{N}_])[בלמוהכש]{1,2}-?$/u, ""));
      cursor = spaceAround(dropEnd, nextStart);
    } else if (drop === "prefix") {
      out.push(text.slice(cursor, run.start).replace(/[ \t]*[בלמוהכש]{1,2}-$/u, ""));
      cursor = run.end;
    } else if (drop === "separator") {
      out.push(text.slice(cursor, run.start));
      cursor = separatorAround(run.end);
    } else {
      out.push(text.slice(cursor, run.start));
      cursor = spaceAround(run.end, nextStart);
    }
  }
  out.push(text.slice(cursor));
  return { text: out.join(""), checked };
}
