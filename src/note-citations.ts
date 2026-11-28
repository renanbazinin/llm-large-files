// The citations in a whole-file read's notes (CIT-13, new in 0.99.16): every form a note writes a
// line in, put in the one form the hider reads ("(L49)", "(L49–52)", "(L96, L106, L116)") and
// checked against the parts the notes cover. A citation into another part, a part that could not be
// read or past the end of the file is taken out and counted; a note that cites its own whole part
// gets the part's words. Used on part notes, merge replies and the read's answer (u4).

/** The lines notes may cite: the parts they cover, each with the heading line it was shown first. */
export type NoteScope = {
  parts: ReadonlyArray<{ from: number; to: number; heading?: number }>;
  /** The line ranges of the read's parts that could not be read. */
  failed: ReadonlyArray<readonly [number, number]>;
  /** The lines of the file. */
  lineCount: number;
  /** The words for lines `from` to `to`, a run of whole parts, in the note's language. */
  words: (from: number, to: number, language: "he" | "en") => string | Promise<string>;
};

/** What became of the citations of some notes: as `Evidence.notesChecked`. */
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

const numberOf = (written: string) => Number(written.replaceAll(",", ""));
/** After a number: a time or a decimal ("13:00", "2.5"); the end of a list (a bracket, a comma, the end of a sentence or a line). */
const TIME = /[:.]\d/uy;
const LIST_END = /[ \t]*(?:[)\],;\n]|\.(?!\d)|$)/uy;
const sticky = (pattern: RegExp, text: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};

type Item = { from: number; to: number; letter: boolean };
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
    const items: Item[] = [{ from: Math.min(first, second), to: Math.max(first, second), letter: word === undefined }];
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
      items.push({ from: Math.min(a, b), to: Math.max(a, b), letter });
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
  /** Takes spaces off the end of what is written; at the start of a line, the spaces after `at` instead. */
  const spaceAround = (at: number): number => {
    const last = trimEnd();
    return last === "" || last.endsWith("\n") ? skip(SPACES, at) : at;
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

  for (const run of runsIn(text)) {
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

    const verdicts = run.items.map(verdictOf);
    const keptItems = run.items.filter((_, index) => verdicts[index] === "kept");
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
      out.push(text.slice(cursor, openAt));
      cursor = spaceAround(run.end + closing![0].length);
    } else if (inside) {
      out.push(text.slice(cursor, run.start));
      cursor = separatorAround(run.end);
    } else {
      out.push(text.slice(cursor, run.start));
      cursor = spaceAround(run.end);
    }
  }
  out.push(text.slice(cursor));
  return { text: out.join(""), checked };
}
