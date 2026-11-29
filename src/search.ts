import { createContext, Script, type Context } from "node:vm";
import { GroupCounter, type GroupBy, type GroupResult } from "./groups.js";
import { pause } from "./pause.js";
import { FormList, HebrewNeedle, NumberNeedle, wordAround, type FormsReport } from "./search-forms.js";
import { PASSAGE_CHARACTERS, PASSAGE_MAX_LINES, positionOf } from "./text-index.js";
import { composed, foldCase, LineIndex, sliceWhole } from "./text.js";
import type { DocumentMeta, StoredDocument } from "./types.js";

export const MAX_OCCURRENCES_PER_TERM = 200_000;
/**
 * Past this many matching lines, an exact search goes on counting them within the time of a regex
 * search (`REGEX_TIME_LIMIT_MS`, or the search's own `timeLimitMs`), and stops when that is up. It
 * keeps no more of them than before: the lines it shows, and the last one. Until 0.10.0 it stopped
 * here, and a count of 1,200,000 lines read 1,000,000, a lower bound.
 */
const MAX_EXACT_MATCHES = 1_000_000;
const MAX_PHRASE_PASSAGES = 10_000;
/** The most time one regex search may spend matching. */
export const REGEX_TIME_LIMIT_MS = 3_000;
/**
 * The most time one exact search with `wholeWord` or `groupBy` may spend. Exact search takes time in
 * proportion to the text, but of a file of 100 MB, a whole-word search for "a" inside long words
 * took 17 seconds, and a count of a million lines by message shape 10: it stops, as a regex search
 * does. A plain exact search has no such limit: it pauses, and its count stays whole.
 */
const EXACT_TIME_LIMIT_MS = 3_000;
/**
 * A regex scan runs in slices of this length, and other work gets a turn between two slices. A
 * line that takes two whole slices is a pattern that backtracks without end on it: the search
 * stops there, long before its time limit.
 */
const REGEX_SLICE_MS = 250;
/**
 * A regex scan records the lines it found after this many, within its time slice (see `scanRegex`).
 * Each batch is one run of the time limit, which costs about 0.3 ms to set up.
 */
const REGEX_BATCH = 1 << 16;
/** An exact scan of a piece lets other work run after this much time, and goes on after. */
const EXACT_SLICE_MS = 15;
/** A scan of a document held in memory lets other work run between two pieces after this much time, as a scan of a document read by range does. */
const YIELD_AFTER_MS = 15;
/** About this many characters of a document held in memory are scanned as one piece. */
const PIECE_CHARACTERS = 1 << 20;
const SHOWN_LINE_CHARACTERS = 400;

const STOPWORDS = new Set([
  "the", "and", "for", "are", "was", "with", "that", "this", "what", "how", "why", "when", "where", "who",
  "from", "into", "about", "does", "did", "have", "has", "had", "you", "your", "can", "all", "any", "not",
  "של", "את", "על", "עם", "מה", "איך", "למה", "מתי", "איפה", "מי", "זה", "זאת", "גם", "או", "אם", "כל", "יש", "אין",
]);

/**
 * A piece of a document's text: whole lines, in order. A document is scanned in pieces of whole
 * passages, whether it is read by range or held in memory.
 */
export type TextChunk = {
  /** The document line of the piece's first line. */
  firstLine: number;
  /** Where the piece starts in the whole text, in UTF-16 units. */
  startCharacter: number;
  text: string;
  lines: LineIndex;
  /** `text` lowercased with `foldCase`: the same length, so offsets match. */
  lower(): string;
};

/** A document the tools can read and search: held whole in memory, or read by range from the store. */
export interface DocumentSource {
  readonly meta: DocumentMeta;
  readonly lineCount: number;
  /** The length of the whole text, in UTF-16 units. */
  readonly characters: number;
  /** The first line of each passage (keyword search). */
  readonly passageStarts: ArrayLike<number>;
  /** Memory this object holds, for the cache. */
  readonly memoryBytes: number;
  /** Set when the stored text turned out not to match what this object knows of it: open it again. */
  readonly broken?: boolean;
  pageOfLine(line: number): number | undefined;
  pagesOfLines(from: number, to: number): string | undefined;
  /** Lines `from` to `to`, clamped to the document. */
  readLines(from: number, to: number): Promise<string[]>;
  readText(): Promise<string>;
  /** The whole text in pieces of whole lines, in order. */
  chunks(signal?: AbortSignal): AsyncIterable<TextChunk>;
  /**
   * Optional: feeds the pieces in order to `feed` until it returns true, sharing one pass over the
   * text with other scans of the same document where it can.
   */
  scan?(feed: ScanFeed, signal?: AbortSignal): Promise<void>;
}

/**
 * What a scan does with a piece of the text. True: it has all it needs, so nothing more is read.
 * "again": it stopped part-way through the piece to let other work run, and wants the same piece
 * once more.
 */
export type ScanFeed = (chunk: TextChunk) => boolean | void | "again";

export { pause };

/** Feeds a document's text, a piece at a time, to `feed` until it returns true or the text ends. */
export async function scanSource(source: DocumentSource, feed: ScanFeed, signal?: AbortSignal): Promise<void> {
  if (source.scan) return source.scan(feed, signal);
  for await (const chunk of source.chunks(signal)) {
    let more = feed(chunk);
    while (more === "again") {
      await pause();
      signal?.throwIfAborted();
      more = feed(chunk);
    }
    if (more === true) break;
  }
}

/** Lines as the tools show them: "12| text", one a line. */
export function numberLines(lines: readonly string[], from: number): string {
  return lines.map((text, index) => `${from + index}| ${text}`).join("\n");
}

/** The pages a range of lines is on, as "12" or "12-14", from the first line of each page. */
export function pagesOfLines(pageStarts: ArrayLike<number>, from: number, to: number): string | undefined {
  const page = (line: number) => (pageStarts.length === 0 || line < pageStarts[0]! ? undefined : positionOf(pageStarts, line));
  const last = page(to);
  if (last === undefined) return undefined;
  const first = page(from) ?? 1;
  return first === last ? String(last) : `${first}-${last}`;
}

/** A stored document held whole in memory, with lazily built search structures. */
export class SearchableDocument implements DocumentSource {
  readonly meta: DocumentMeta;
  readonly text: string;
  readonly lines: LineIndex;
  private passageStartList?: number[];
  private pageStarts?: number[];
  /** The first and the last line of each piece a search scans (see `pieces`). */
  private pieceLines?: Array<readonly [number, number]>;
  /** Each piece lowercased with `foldCase`, once a search has needed it. */
  private readonly lowerPieces: Array<string | undefined> = [];
  /** Each piece's text and line table, made once: a search of a document of short lines rebuilt every table. */
  private readonly madePieces: Array<{ text: string; lines: LineIndex } | undefined> = [];

  constructor(document: StoredDocument) {
    this.meta = document.meta;
    this.text = document.text;
    this.lines = new LineIndex(document.text);
  }

  get lineCount(): number {
    return this.lines.lineCount;
  }

  get characters(): number {
    return this.text.length;
  }

  /**
   * Memory this document takes once it has been searched: the text, its lowercased copy (a piece
   * at a time), and the line index with each piece's copy of it. A text of ASCII only is held at
   * one byte a character, any other at two.
   */
  get memoryBytes(): number {
    const ascii = this.meta.textBytes !== undefined && this.meta.textBytes === this.text.length;
    return this.text.length * (ascii ? 1 : 2) * 2 + this.lines.lineCount * 8 + 1_024;
  }

  /** First line of each passage: groups of lines up to about 1,500 characters. */
  get passages(): number[] {
    if (!this.passageStartList) {
      const starts: number[] = [];
      let line = 1;
      while (line <= this.lines.lineCount) {
        starts.push(line);
        let characters = 0;
        let count = 0;
        while (line <= this.lines.lineCount && count < PASSAGE_MAX_LINES && characters < PASSAGE_CHARACTERS) {
          characters += this.lines.endOf(line) - this.lines.startOf(line) + 1;
          count++;
          line++;
        }
      }
      this.passageStartList = starts;
    }
    return this.passageStartList;
  }

  get passageStarts(): ArrayLike<number> {
    return this.passages;
  }

  /**
   * The page a line is on, from the "--- Page N ---" lines the PDF extractor writes. Undefined for
   * a text without them, and for lines above the first one. Only markers that count up from 1 are
   * used, so a line of the document that happens to read "--- Page 7 ---" is not taken for one.
   */
  pageOfLine(line: number): number | undefined {
    const starts = this.pageLines();
    return starts.length === 0 || line < starts[0]! ? undefined : positionOf(starts, line);
  }

  /** The pages a range of lines is on, as "12" or "12-14". Undefined for a text without page lines. */
  pagesOfLines(from: number, to: number): string | undefined {
    return pagesOfLines(this.pageLines(), from, to);
  }

  async readLines(from: number, to: number): Promise<string[]> {
    const out: string[] = [];
    for (let line = Math.max(1, from); line <= Math.min(to, this.lines.lineCount); line++) out.push(this.lines.line(line));
    return out;
  }

  async readText(): Promise<string> {
    return this.text;
  }

  /**
   * The whole text as one piece, for a caller that reads every line of it. Its lowercased copy is
   * not kept: searches lowercase the text a piece at a time (see `pieces`).
   */
  wholeChunk(): TextChunk {
    return { firstLine: 1, startCharacter: 0, text: this.text, lines: this.lines, lower: () => foldCase(this.text) };
  }

  /**
   * The text in pieces of whole passages, about 1M characters each (one passage at least), as a
   * document read by range is scanned. A search scans them one at a time, and other work runs
   * between them (see `scan`): a search of 100 MB held as one piece kept the server from all
   * other work for up to 17 seconds. Each piece is lowercased the first time a search needs it.
   */
  *pieces(): Generator<TextChunk> {
    const ranges = this.pieceRanges();
    for (let index = 0; index < ranges.length; index++) {
      const [firstLine, lastLine] = ranges[index]!;
      const { text, lines } = (this.madePieces[index] ??= this.lines.piece(firstLine, lastLine));
      yield { firstLine, startCharacter: this.lines.startOf(firstLine), text, lines, lower: () => (this.lowerPieces[index] ??= foldCase(text)) };
    }
  }

  async *chunks(): AsyncGenerator<TextChunk> {
    yield* this.pieces();
  }

  /**
   * Feeds the pieces in order to `feed` until it returns true or the text ends, and lets other
   * work run between two pieces every 15 ms or so, and whenever `feed` asks for a piece again.
   */
  async scan(feed: ScanFeed, signal?: AbortSignal): Promise<void> {
    let slice = performance.now();
    for (const chunk of this.pieces()) {
      signal?.throwIfAborted();
      let more = feed(chunk);
      // A scan that asks for the same piece again has stopped part-way to let other work run.
      while (more === "again") {
        await pause();
        signal?.throwIfAborted();
        slice = performance.now();
        more = feed(chunk);
      }
      if (more === true) return;
      if (performance.now() - slice > YIELD_AFTER_MS) {
        await pause();
        slice = performance.now();
      }
    }
  }

  /** The first and the last line of each piece of `pieces`: whole passages, about `PIECE_CHARACTERS` each. */
  private pieceRanges(): Array<readonly [number, number]> {
    if (!this.pieceLines) {
      const starts = this.passages;
      const ranges: Array<readonly [number, number]> = [];
      for (let passage = 0; passage < starts.length;) {
        const start = this.lines.startOf(starts[passage]!);
        let next = passage + 1;
        while (next < starts.length && this.lines.startOf(starts[next]!) - start < PIECE_CHARACTERS) next++;
        ranges.push([starts[passage]!, next < starts.length ? starts[next]! - 1 : this.lines.lineCount]);
        passage = next;
      }
      this.pieceLines = ranges;
    }
    return this.pieceLines;
  }

  private pageLines(): number[] {
    if (!this.pageStarts) {
      const starts: number[] = [];
      const marker = "--- Page ";
      for (let at = this.text.indexOf(marker); at !== -1; at = this.text.indexOf(marker, at + marker.length)) {
        if (at > 0 && this.text[at - 1] !== "\n") continue;
        const found = this.lines.lineAt(at);
        if (this.lines.line(found) === `--- Page ${starts.length + 1} ---`) starts.push(found);
      }
      this.pageStarts = starts;
    }
    return this.pageStarts;
  }
}

/**
 * A matching line. `running_header` is true on a line of a running header or footer (FMT-31): it
 * is not counted in `totalMatchingLines`, but in `GrepResult.running`. New in 0.99.15.
 */
export type LineMatch = { line: number; text: string; before?: string[]; after?: string[]; running_header?: true };

export type GrepResult = {
  totalMatchingLines: number;
  /** True when the scan stopped early (too many matches, or the time limit). */
  stoppedEarly: boolean;
  /** The first `maxResults` matching lines. */
  matches: LineMatch[];
  /**
   * The last matching line of the document, when it is not among `matches`. Undefined when the
   * scan stopped early: the last line it found need not be the last of the document.
   */
  last?: LineMatch;
  /** With `order: "last"`: the first matching line, when it is not among `matches` (without the lines around it). */
  first?: LineMatch;
  /** With `groupBy`: the matching lines counted by group. `matches` is then empty. */
  groups?: GroupResult;
  /**
   * The matching lines that are a running header or footer (`GrepOptions.runningLines`), counted
   * apart: how many, and the first of them, marked `running_header`. None of them is in
   * `totalMatchingLines`, `matches`, `last`, `first` or `groups`. Absent when there are none. New in 0.99.15 (FMT-31).
   */
  running?: { count: number; first: LineMatch };
  /**
   * Exact mode: the forms of the needle found (src/search-forms.ts), new in 0.99.15. A whole-word
   * search for a Hebrew word: always, with the lines of each form and the counts. A plain exact
   * search for a Hebrew word: when a form with a prefix was counted. A number: when it was found
   * written another way.
   */
  forms?: FormsReport;
};

export type GrepOptions = {
  regex?: boolean;
  caseSensitive?: boolean;
  maxResults: number;
  contextLines: number;
  /** The most time the scan may take, in either mode. Defaults to 3 seconds of scanning. */
  timeLimitMs?: number;
  /** Regex mode only: the time spent matching is added to `usedMs`, for a caller that keeps a budget over several searches. */
  regexClock?: { usedMs: number };
  /** Only lines from this one on are looked at (1-based). */
  fromLine?: number;
  /** Only lines up to this one are looked at. */
  toLine?: number;
  /** "last": `matches` are the last `maxResults` matching lines, and `first` the first one. Defaults to "first". */
  order?: "first" | "last";
  /** Count the matching lines by group, and show none (see `GroupBy`). */
  groupBy?: GroupBy;
  /** Exact mode: only where the text is a whole word, not part of a longer one. Letters of every script count. */
  wholeWord?: boolean;
  /**
   * The lines of a running header or footer (`DocumentMeta.runningLines`, a PDF's): the matches on
   * them are counted apart, in `GrepResult.running`, so that a line repeated at the top of every
   * page does not count once a page (FMT-31). New in 0.99.15.
   */
  runningLines?: readonly number[];
  /**
   * Exact mode, `wholeWord`, a Hebrew word: count the prefixed forms decisions 6 and 36 list and
   * leave out (ועד for עד, מספר for ספר). `include_prefixed`, since 0.99.15.
   */
  includePrefixed?: boolean;
  /** Exact mode, `wholeWord`: false finds the bare word only, as before 0.99.15, with no forms. `allow_prefixes`, since 0.99.15. Defaults to true. */
  allowPrefixes?: boolean;
  /** Exact mode, a needle that is a number: the separator of a CSV file, whose cells are read one by one (TOOLS-12). Since 0.99.15. */
  csvSeparator?: string;
};

function clip(line: string, column: number): string {
  if (line.length <= SHOWN_LINE_CHARACTERS) return line;
  let start = Math.max(0, Math.min(column - SHOWN_LINE_CHARACTERS / 2, line.length - SHOWN_LINE_CHARACTERS));
  // Never inside a character outside the basic plane (an emoji): half of one is refused by Claude's API.
  const code = line.charCodeAt(start);
  if (start > 0 && code >= 0xdc00 && code <= 0xdfff) start++;
  const end = start + SHOWN_LINE_CHARACTERS;
  return `${start > 0 ? "…" : ""}${sliceWhole(line, end).slice(start)}${end < line.length ? "…" : ""}`;
}

const RUN_SCAN = new Script("scan()");
let scanSandbox: { scan: () => void } | undefined;
let scanContext: Context | undefined;

/**
 * Runs `scan` and stops it after `milliseconds`, returning false if it was stopped.
 *
 * A check between lines cannot interrupt one regex match, and a pattern such as `(a|a)+$` can
 * take longer than the age of the universe on a single 40-character line. Node's `vm` timeout
 * can: V8 checks for it while a regex backtracks, even in a function called from the script.
 */
function withinTimeLimit(scan: () => void, milliseconds: number): boolean {
  scanSandbox ??= { scan };
  scanContext ??= createContext(scanSandbox);
  scanSandbox.scan = scan;
  try {
    RUN_SCAN.runInContext(scanContext, { timeout: Math.max(1, Math.ceil(milliseconds)) });
    return true;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return false;
    throw error;
  } finally {
    scanSandbox.scan = () => undefined;
  }
}

/** A group that holds a quantifier and is repeated itself: `(a+)+`, `(\d{1,3}\.){3}`. Group 1 is its body. */
const NESTED_QUANTIFIER = /\(((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*)\)\s*[+*{]/g;
/** An atom of a pattern, as `regexAtoms` splits it: an escape, a class, or one character. */
const REGEX_ATOM = /\\[pPu]\{[^}]*\}|\\x[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\.|\[(?:[^\]\\]|\\.)*\]|\{\d*,?\d*\}|[\s\S]/gu;
/** Escapes that stand for many characters, not for one. */
const CLASS_ESCAPE = /^\\[dDwWsSbBpP]/;
const QUANTIFIER = /^(?:[+*?]|\{\d*,?\d*\})$/;

/**
 * Whether a repeated group cannot backtrack without end: its body ends in a literal character that
 * none of the quantified atoms before it can match, and has no alternation. Each repeat then ends at
 * the next such character, so the match takes time in proportion to the line. `(\d{1,3}\.){3}`,
 * `(\w+\.)+com` and `(\d+-)+\d+` pass; `(a+)+`, `(\w+\s?)+`, `(.+x)+` and `(\d+\d)+` do not.
 */
function separatedRepeat(body: string): boolean {
  const atoms: string[] = body.match(REGEX_ATOM) ?? [];
  if (atoms.includes("|")) return false;
  const last = atoms.at(-1);
  if (last === undefined) return false;
  // The separator: one character, written plainly or escaped, not a class, a dot or a quantifier.
  let separator: string;
  if (last.startsWith("\\")) {
    if (last.length !== 2 || CLASS_ESCAPE.test(last) || /^\\[0-9ck]$/.test(last)) return false;
    separator = last[1]!;
  } else {
    if (last.length !== 1 || ".?*+{}()[]|^$".includes(last)) return false;
    separator = last;
  }
  for (let index = 0; index < atoms.length - 1; index++) {
    const next = atoms[index + 1]!;
    if (!QUANTIFIER.test(next) || QUANTIFIER.test(atoms[index]!)) continue;
    try {
      if (new RegExp(`^(?:${atoms[index]})$`, "iu").test(separator)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * A quick refusal for the most common catastrophic shape, a nested quantifier such as (a+)+.
 * A repeated group whose repeats are separated by a literal character none of its quantified parts
 * matches, as in an IPv4 address or a domain, is linear, and passes (see `separatedRepeat`). It does
 * not catch every slow pattern; the time limit in `grep` is what bounds the search.
 */
export function unsafeRegexReason(given: string): string | null {
  if (given.length > 300) return "Regex is longer than 300 characters.";
  // Checked as it is compiled (`compileRegex`): composed. As typed, `(\p{L}+e` and a combining
  // acute `)+$` ends in a mark that \p{L} does not match, and passed; composed, it ends in "é",
  // and backtracks without end.
  const pattern = composed(given);
  for (const [, body] of pattern.matchAll(NESTED_QUANTIFIER)) {
    // Checked with \\w and \\W as the pattern is compiled, for letters of every script: (\\w+é)+ is
    // not separated, though é is not an ASCII word character.
    if (!separatedRepeat(unicodeWordPattern(body!, false) ?? body!)) return "Regex has a nested quantifier like (a+)+, which can hang on large files. Simplify it.";
  }
  try {
    new RegExp(pattern);
    // \p{…}, \P{…} and \u{…} mean a property or a code point only with the `u` flag. Without it
    // they are the text "p{…}", and `compileRegex` runs a pattern that is not valid with the flag
    // without it: \p{Hebrew} (for \p{Script=Hebrew}) then matched no line of a file of Hebrew, and
    // the search answered 0 matching lines. Such a pattern is refused, with the error of the flag.
    if (hasUnicodeEscape(pattern)) new RegExp(pattern, "u");
  } catch (error) {
    return `Invalid regex: ${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
}

/** Whether a pattern has an escape that only the `u` flag reads: `\p{`, `\P{` or `\u{`, also inside a class. Not `\\p{`, an escaped backslash before the text "p{". */
function hasUnicodeEscape(pattern: string): boolean {
  for (let at = pattern.indexOf("\\"); at !== -1 && at + 2 < pattern.length; at = pattern.indexOf("\\", at + 2)) {
    const next = pattern[at + 1]!;
    if ((next === "p" || next === "P" || next === "u") && pattern[at + 2] === "{") return true;
  }
  return false;
}

/** A letter, a mark or a digit of any script, or "_": as a class, what `\w` means inside a class of a pattern compiled here. */
const WORD_CLASS = "\\p{L}\\p{M}\\p{N}_";
/**
 * Marks that belong to a symbol, not to a letter: the variation selectors (U+FE0F makes "⚠" an
 * emoji, and an ideograph's variant is chosen with one from U+E0100) and the enclosing marks (the
 * keycap U+20E3 of "1️⃣"). They are not word characters: "Warning" in "⚠️Warning" is a whole word.
 */
const SYMBOL_MARKS = "\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}\\p{Me}";
/** A word character, with the `u` flag: a letter, a mark or a digit of any script, or "_", but not a mark of `SYMBOL_MARKS`. What `\w` means outside a class. */
const WORD_PATTERN = `(?:(?![${SYMBOL_MARKS}])[${WORD_CLASS}])`;
/** A character that is not one of `WORD_PATTERN`: what `\W` means. */
const NOT_WORD_PATTERN = `(?:[${SYMBOL_MARKS}]|[^${WORD_CLASS}])`;

/**
 * The pattern with `\w`, `\W`, `\b` and `\B` meaning letters of every script, not only ASCII:
 * in JavaScript, `\bחוזה\b` matches nothing and `\w+` stops at "é". Undefined when the pattern
 * cannot be rewritten that way (`\W` inside a class): it is then compiled as it is. Inside a class,
 * `\w` keeps every mark: a class cannot leave some out.
 *
 * `exact` false is for `unsafeRegexReason`, which splits a pattern into atoms: `\w` and `\W` are
 * each one class there, of what they may match and more, and `\b` and `\B` are left as they are.
 */
export function unicodeWordPattern(pattern: string, exact = true): string | undefined {
  let out = "";
  let inClass = false;
  for (let at = 0; at < pattern.length; at++) {
    const character = pattern[at]!;
    if (character === "\\") {
      const next = pattern[at + 1];
      if (next === undefined) return undefined;
      at++;
      if (inClass) {
        if (next === "w") out += WORD_CLASS;
        else if (next === "W") return undefined;
        else out += `\\${next}`;
      } else if (next === "w") {
        out += exact ? WORD_PATTERN : `[${WORD_CLASS}]`;
      } else if (next === "W") {
        out += exact ? NOT_WORD_PATTERN : "[^\\p{L}\\p{N}_]";
      } else if (next === "b" && exact) {
        out += `(?:(?<=${WORD_PATTERN})(?!${WORD_PATTERN})|(?<!${WORD_PATTERN})(?=${WORD_PATTERN}))`;
      } else if (next === "B" && exact) {
        out += `(?:(?<=${WORD_PATTERN})(?=${WORD_PATTERN})|(?<!${WORD_PATTERN})(?!${WORD_PATTERN}))`;
      } else {
        out += `\\${next}`;
      }
      continue;
    }
    if (character === "[" && !inClass) inClass = true;
    else if (character === "]" && inClass) inClass = false;
    out += character;
  }
  return out;
}

/**
 * The pattern as a regular expression. With the Unicode flag when the pattern allows it, so that
 * `\p{L}` means a letter, a character outside the basic plane is one character, and `\w` and `\b`
 * know the letters of every script (see `unicodeWordPattern`); without it for a pattern that is
 * only valid the old way (`[\w-.]`, `\-`). The pattern is composed (NFC) first, as the text is.
 */
function compileRegex(given: string, flags: string): RegExp {
  const pattern = composed(given);
  const unicode = unicodeWordPattern(pattern);
  if (unicode !== undefined) {
    try {
      return new RegExp(unicode, `${flags}u`);
    } catch {
      // Below: as it is.
    }
  }
  try {
    return new RegExp(pattern, `${flags}u`);
  } catch {
    return new RegExp(pattern, flags);
  }
}

/** A letter, mark, digit or "_" of any script, but not a mark of a symbol: what a whole word is made of (see `WORD_PATTERN`). */
const WORD_CHARACTER = new RegExp(`^${WORD_PATTERN}`, "u");
/**
 * A word character but "_", for the pattern a whole-word search finds its candidates with in the
 * lowercased text, where "＿" is "_": a candidate next to "_" is checked as written (`scanExact`).
 */
const WORD_BUT_LOW_LINE = `(?:(?![${SYMBOL_MARKS}])[\\p{L}\\p{M}\\p{N}])`;

/** Whether the character that ends just before `at` is a word character. */
function wordBefore(text: string, at: number): boolean {
  if (at <= 0) return false;
  const low = text.charCodeAt(at - 1);
  const from = low >= 0xdc00 && low <= 0xdfff && at >= 2 ? at - 2 : at - 1;
  return WORD_CHARACTER.test(text.slice(from, at));
}

/** Whether the character that starts at `at` is a word character. */
function wordAt(text: string, at: number): boolean {
  if (at >= text.length) return false;
  return WORD_CHARACTER.test(String.fromCodePoint(text.codePointAt(at)!));
}

const newlinesIn = (text: string) => text.split("\n").length - 1;

/**
 * The text of the `keep` lines before a piece, with their line breaks, and the number of its
 * first line: what a needle across lines may start in.
 */
function carried(recent: ReadonlyArray<readonly [number, string]>, keep: number): { text: string; firstLine: number } | undefined {
  const lines = recent.slice(-keep);
  if (lines.length === 0) return undefined;
  return { text: lines.map(([, text]) => `${text}\n`).join(""), firstLine: lines[0]![0] };
}

/** The lines read last, for lines shown before a hit and for needles across lines. */
function remember(recent: Array<readonly [number, string]>, chunk: TextChunk, keep: number): Array<readonly [number, string]> {
  if (keep === 0) return recent;
  const count = chunk.lines.lineCount;
  const fresh: Array<readonly [number, string]> = [];
  for (let local = Math.max(1, count - keep + 1); local <= count; local++) fresh.push([chunk.firstLine + local - 1, chunk.lines.line(local)]);
  return [...recent, ...fresh].slice(-keep);
}

/**
 * An exact scan of one piece, as it goes: the text searched (lowercased, unless the search is
 * case-sensitive), the same text as written, both with the lines carried from the piece before
 * for a needle across lines, and where the next occurrence starts.
 */
type ExactScan = { chunk: TextChunk; text: string; written: string; lines: LineIndex; firstLine: number; start: number; at: number };

/**
 * Lines that contain `query` (exact text) or match it (regex), counted over a whole document fed
 * a piece at a time. The pieces must come in order. Given the whole text as one piece, it does
 * what `grep` always did; given it in pieces, it finds the same lines.
 */
class LineSearch {
  private readonly hits: Array<{ line: number; column: number; text: string }> = [];
  /** The latest matching line past the first `maxResults`: the last one of the document, once the scan is over. */
  private last?: { line: number; column: number; text: string };
  /** The lines around `last`, by number, kept from the pieces as they are read: they need not be read again. */
  private readonly aroundLast = new Map<number, string>();
  /** The line of the match whose lines `aroundLast` holds. */
  private aroundLine = 0;
  /** True once the lines around `last` are among the lines to show. */
  private lastShown = false;
  private total = 0;
  stoppedEarly = false;
  /** True once nothing more is to be found or counted: the rest of the text need not be read. */
  done = false;
  private readonly context: number;
  /** Lines shown around the hits, by number: undefined until their piece has been read. */
  private readonly shown = new Map<number, string | undefined>();
  private unfilled = 0;
  private recent: Array<readonly [number, string]> = [];
  private readonly keep: number;
  private readonly needle: string = "";
  private readonly newlines: number = 0;
  /** Exact mode: where the next match may start in the whole text, as the scan of one string skips past each match. */
  private nextAllowed = 0;
  private lastLine = 0;
  private readonly pattern?: RegExp;
  private timeLeft: number;
  /** Regex mode: the piece whose scan stopped at the end of a time slice, and the next line of it to look at. */
  private unfinished?: { chunk: TextChunk; next: number };
  /** Regex mode: the line that took a whole slice without being finished. A second such slice ends the search. */
  private stuck?: number;
  /** Regex mode: the lines of a piece found in a slice, before they are recorded, by line of the piece; their columns, and their groups with `groupBy`. */
  private batch?: { lines: Int32Array; columns: Int32Array; keys: Array<string | undefined> };
  /** Exact mode: the scan of the piece that stopped at the end of a time slice. */
  private exactLeft?: ExactScan;
  /** Exact mode: true once `MAX_EXACT_MATCHES` lines were counted, and the scan goes on within a time limit. */
  private pastCap = false;
  /** The lines looked at: matches outside them are neither counted nor shown. */
  private readonly fromLine: number;
  private readonly toLine: number;
  /** `order: "last"`: the matches are the last ones, and this is the first. */
  private readonly lastOnes: boolean;
  private firstHit?: { line: number; column: number; text: string };
  /** `order: "last"`: whether the lines around the matches kept have been put among the lines to show. */
  private lastOnesShown = false;
  private readonly groups?: GroupCounter;
  /** Exact mode, `wholeWord`: whether the needle starts and ends with a word character, where a word must start and end. */
  private readonly wordStart: boolean = false;
  private readonly wordEnd: boolean = false;
  /** Exact mode, `wholeWord`: the needle where no word character but "_" touches it, a pattern that finds the candidates (see `find`). */
  private readonly wholeWords?: RegExp;
  /** The lines of running headers and footers, whose matches are counted apart (FMT-31). */
  private readonly running?: ReadonlySet<number>;
  private runningCount = 0;
  private runningFirst?: { line: number; column: number; text: string };
  /** Exact mode, `wholeWord`, a Hebrew word: its forms with the letters written before a word (TOOLS-6). */
  private readonly hebrew?: HebrewNeedle;
  /** Exact mode without `wholeWord` or `groupBy`, a Hebrew word: the words counted are listed when one has a prefix. */
  private readonly plainHebrew?: HebrewNeedle;
  /** Exact mode, a number: its written forms (TOOLS-12). */
  private readonly number?: NumberNeedle;
  /** The forms found, with `hebrew`, `plainHebrew` or `number`. */
  private readonly forms?: FormList;
  /** `plainHebrew`: set once a word counted had a prefix. */
  private prefixedSeen = false;
  /** `number`, plain exact: where the next occurrence of the needle as written starts in the text scanned (its length when there is none). */
  private substring?: { chunk: TextChunk; at: number };

  constructor(query: string, private readonly settings: GrepOptions, private readonly lineCount: number) {
    if (!query) throw new Error("The search query is empty.");
    if (settings.regex) {
      const problem = unsafeRegexReason(query);
      if (problem) throw new Error(problem);
      this.pattern = compileRegex(query, settings.caseSensitive ? "" : "i");
    } else {
      // Composed, as the text is at ingest (`composed`): "café" typed either way finds both.
      const needle = composed(query);
      this.needle = settings.caseSensitive ? needle : foldCase(needle);
      this.newlines = newlinesIn(this.needle);
      // A number is found in its written forms, a Hebrew word with its prefixes (src/search-forms.ts).
      const number = this.newlines === 0 ? NumberNeedle.of(needle) : undefined;
      if (number) {
        this.number = number;
        this.forms = new FormList(number.written);
      } else if (settings.wholeWord && settings.allowPrefixes !== false) {
        this.hebrew = HebrewNeedle.of(needle, settings.includePrefixed === true);
        if (this.hebrew) this.forms = new FormList(needle);
      } else if (!settings.wholeWord && !settings.groupBy) {
        this.plainHebrew = HebrewNeedle.of(needle);
        if (this.plainHebrew) this.forms = new FormList(needle);
      }
      if (settings.wholeWord && !number) {
        // As written, as the text is checked (`scanExact`): lowercased, "＿" is "_", a word character.
        this.wordStart = wordAt(needle, 0);
        this.wordEnd = wordBefore(needle, needle.length);
        const pattern = this.needle.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
        // A Hebrew word may have prefix letters before it: the candidates are checked one by one there (`HebrewNeedle.formAt`).
        const start = this.wordStart && !this.hebrew;
        if (start || this.wordEnd) this.wholeWords = new RegExp(`${start ? `(?<!${WORD_BUT_LOW_LINE})` : ""}${pattern}${this.wordEnd ? `(?!${WORD_BUT_LOW_LINE})` : ""}`, "gu");
      }
    }
    // A plain exact search runs to the end, in slices with pauses: its time follows the text, and its
    // count must be whole. Only the work that grows with each occurrence (a whole-word check, a group
    // key) has a limit, as a regex search does; and the lines past `MAX_EXACT_MATCHES` (`scanExact`).
    this.timeLeft = settings.timeLimitMs ?? (settings.regex ? REGEX_TIME_LIMIT_MS : settings.wholeWord || settings.groupBy ? EXACT_TIME_LIMIT_MS : Number.POSITIVE_INFINITY);
    this.lastOnes = settings.order === "last";
    if (settings.groupBy) {
      if (settings.groupBy === "capture" && !settings.regex) throw new Error("group_by \"capture\" counts by the first group of a regex: use mode \"regex\" with a group, as in PAY-(\\d+).");
      this.groups = new GroupCounter(settings.groupBy);
    }
    // Lines around matches are not shown when no match is.
    this.context = this.groups ? 0 : Math.max(0, Math.min(5, settings.contextLines));
    this.keep = this.context + this.newlines;
    if (settings.runningLines && settings.runningLines.length > 0) this.running = new Set(settings.runningLines);
    this.fromLine = Math.max(1, Math.trunc(settings.fromLine ?? 1));
    this.toLine = Math.min(lineCount, Math.trunc(settings.toLine ?? lineCount));
    if (this.toLine < this.fromLine) this.done = true;
  }

  /** Scans a piece to its end, without a pause: for a caller that cannot wait. See `addSome`. */
  add(chunk: TextChunk): void {
    while (!this.addSome(chunk)) {
      // The next slice of the scan.
    }
  }

  /**
   * Scans a piece, or goes on scanning it. False means that the scan reached the end of a time
   * slice with text of this piece still to look at: let other work run, then call this again with
   * the same piece.
   */
  addSome(chunk: TextChunk): boolean {
    if (this.done) return true;
    const chunkEnd = chunk.firstLine + chunk.lines.lineCount - 1;
    // A needle across lines that starts on `toLine` ends in the piece after it, when `toLine` is the
    // last line of a piece: that piece is scanned for it, with the lines carried before it.
    if (chunk.firstLine - this.newlines > this.toLine) {
      this.done = true;
      return true;
    }
    // A piece that ends before the lines searched is not scanned; its last lines are still kept,
    // for lines shown before a match and for a needle across lines.
    if (chunkEnd < this.fromLine) {
      this.recent = remember(this.recent, chunk, this.keep);
      return true;
    }
    if (!(this.pattern ? this.scanRegex(chunk) : this.scanExact(chunk))) return false;
    if (this.unfilled > 0) {
      const last = chunk.firstLine + chunk.lines.lineCount - 1;
      for (const [line, text] of this.shown) {
        if (text !== undefined) continue;
        const found = line >= chunk.firstLine && line <= last
          ? chunk.lines.line(line - chunk.firstLine + 1)
          : this.recent.find(([number]) => number === line)?.[1];
        if (found !== undefined) this.fill(line, found);
      }
    }
    if (this.last && this.context > 0) this.keepAroundLast(chunk);
    this.recent = remember(this.recent, chunk, this.keep);
    return true;
  }

  /** Keeps the lines around `last` that are in this piece or in the lines read just before it. */
  private keepAroundLast(chunk: TextChunk): void {
    const { line } = this.last!;
    if (this.aroundLine !== line) {
      this.aroundLast.clear();
      this.aroundLine = line;
    }
    const end = chunk.firstLine + chunk.lines.lineCount - 1;
    for (let other = Math.max(1, line - this.context); other <= Math.min(this.lineCount, line + this.context); other++) {
      if (other === line || this.aroundLast.has(other)) continue;
      const found = other >= chunk.firstLine && other <= end
        ? chunk.lines.line(other - chunk.firstLine + 1)
        : this.recent.find(([number]) => number === other)?.[1];
      if (found !== undefined) this.aroundLast.set(other, found);
    }
  }

  /**
   * Lines to show that were not in the pieces read: those of a scan that stopped early, and those
   * around the last match, which is known only once the scan is over. Read them and `fill` them.
   */
  missing(): number[] {
    if (this.lastOnes && !this.lastOnesShown) {
      this.lastOnesShown = true;
      for (const hit of this.hits) this.showAround(hit.line);
    }
    if (this.last && !this.lastShown && !this.stoppedEarly) {
      this.lastShown = true;
      this.showAround(this.last.line);
      if (this.aroundLine === this.last.line) for (const [line, text] of this.aroundLast) this.fill(line, text);
    }
    if (this.unfilled === 0) return [];
    return [...this.shown].filter(([, text]) => text === undefined).map(([line]) => line).sort((left, right) => left - right);
  }

  fill(line: number, text: string): void {
    if (this.shown.get(line) !== undefined || !this.shown.has(line)) return;
    this.shown.set(line, text);
    this.unfilled--;
  }

  /** The forms to report: always for a whole-word Hebrew search, once one was counted with a prefix for a plain one, once a number was found written another way. */
  private formsReport(): { forms?: FormsReport } {
    const forms = this.forms;
    if (!forms || forms.empty) return {};
    if (this.hebrew) return { forms: forms.report(true) };
    if (this.plainHebrew ? this.prefixedSeen : forms.other) return { forms: forms.report(false) };
    return {};
  }

  result(): GrepResult {
    const lineText = (line: number) => this.shown.get(line) ?? "";
    const show = ({ line, column, text }: { line: number; column: number; text: string }): LineMatch => {
      const match: LineMatch = { line, text: clip(text, column) };
      if (this.context > 0) {
        match.before = [];
        match.after = [];
        for (let other = Math.max(1, line - this.context); other < line; other++) match.before.push(`${other}| ${clip(lineText(other), 0)}`);
        for (let other = line + 1; other <= Math.min(this.lineCount, line + this.context); other++) match.after.push(`${other}| ${clip(lineText(other), 0)}`);
      }
      return match;
    };
    // The matches on running headers and footers, counted apart, with the first of them (shown without the lines around it).
    const runningFirst = this.runningFirst;
    const running = runningFirst ? { running: { count: this.runningCount, first: { line: runningFirst.line, text: clip(runningFirst.text, runningFirst.column), running_header: true as const } } } : {};
    const forms = this.formsReport();
    if (this.groups) return { totalMatchingLines: this.total, stoppedEarly: this.stoppedEarly, matches: [], groups: this.groups.result(), ...running, ...forms };
    if (this.lastOnes) {
      // The first match comes without the lines around it, which were not read: shown as the matches
      // are, it came with a blank line for each of them ("2| "), as if the file had blank lines there.
      const first = this.firstHit && this.firstHit.line < (this.hits[0]?.line ?? 0) ? { first: { line: this.firstHit.line, text: clip(this.firstHit.text, this.firstHit.column) } } : {};
      return { totalMatchingLines: this.total, stoppedEarly: this.stoppedEarly, matches: this.hits.map(show), ...first, ...running, ...forms };
    }
    const last = this.last && !this.stoppedEarly ? { last: show(this.last) } : {};
    return { totalMatchingLines: this.total, stoppedEarly: this.stoppedEarly, matches: this.hits.map(show), ...last, ...running, ...forms };
  }

  /**
   * A matching line. Lines outside `fromLine`-`toLine` are left out, and the first past `toLine`
   * ends the search. `key`: with `groupBy`, the line's group, from `GroupCounter.keyOf`.
   */
  private record(line: number, column: number, text: string, key?: string): void {
    if (line < this.fromLine) return;
    if (line > this.toLine) {
      this.done = true;
      return;
    }
    // A running header or footer: counted apart, and not shown with the others (FMT-31).
    if (this.running?.has(line)) {
      this.runningCount++;
      this.runningFirst ??= { line, column, text };
      return;
    }
    this.total++;
    if (this.groups) {
      this.groups.addKey(line, key);
      return;
    }
    if (this.lastOnes) {
      // The last ones kept so far; the lines around them are known once the scan is over (`missing`).
      this.firstHit ??= { line, column, text };
      this.hits.push({ line, column, text });
      if (this.hits.length > this.settings.maxResults) this.hits.shift();
      return;
    }
    if (this.hits.length >= this.settings.maxResults) {
      this.last = { line, column, text };
      return;
    }
    this.hits.push({ line, column, text });
    this.showAround(line);
  }

  /** Puts the lines around a match among the lines to show. */
  private showAround(line: number): void {
    for (let other = Math.max(1, line - this.context); other <= Math.min(this.lineCount, line + this.context); other++) {
      if (other !== line && !this.shown.has(other)) {
        this.shown.set(other, undefined);
        this.unfilled++;
      }
    }
  }

  /** Ends the search before the end of the text: the counts are lower bounds. */
  private stop(): true {
    this.stoppedEarly = true;
    this.done = true;
    return true;
  }

  /**
   * One time slice of an exact scan of a piece. True when the piece is finished, or the search is
   * (out of time, or past `toLine`, or at the most matches counted); false when text of the piece
   * is left for the next slice. The time spent counts against the search's time limit: lowercasing
   * the piece, finding the occurrences, and recording the lines, by group too.
   */
  private scanExact(chunk: TextChunk): boolean {
    if (this.timeLeft <= 0) return this.stop();
    const slice = Math.min(this.timeLeft, EXACT_SLICE_MS);
    const started = performance.now();
    // Where to go on: in a piece that was left at the end of a slice, or at the start of a new one.
    const scan = this.exactLeft?.chunk === chunk ? this.exactLeft : this.startExact(chunk);
    this.exactLeft = undefined;
    const { needle } = this;
    const { text, written, lines, firstLine, start } = scan;
    let at = scan.at;
    let steps = 0;
    while (at !== -1) {
      // A look at the clock now and then: a step can record a line, by group too, which takes microseconds.
      if ((++steps & 63) === 0 && performance.now() - started >= slice) break;
      if (this.number) {
        // A line with the number's anchor is looked at once (the runs of digits around each anchor,
        // see `NumberNeedle`), and the scan goes on at the next line.
        const local = lines.lineAt(at);
        const line = firstLine + local - 1;
        const lineStart = lines.startOf(local);
        const next = lines.startOf(local + 1);
        const lineText = lines.line(local);
        // Plain exact: the next substring hit, found once for the lines after it too.
        let plainAt = -1;
        if (!this.settings.wholeWord) {
          if (this.substring?.chunk !== scan.chunk || this.substring.at < lineStart) this.substring = { chunk: scan.chunk, at: text.indexOf(needle, lineStart) };
          if (this.substring.at === -1) this.substring.at = text.length;
          if (this.substring.at < lineStart + lineText.length) plainAt = this.substring.at - lineStart;
        }
        const hit = this.number.matchLine(lineText, plainAt, needle.length, this.settings.csvSeparator);
        this.nextAllowed = start + next;
        if (hit && this.countLine(line, hit.column, lineText, hit.substring ? undefined : hit.form)) break;
        at = next >= text.length ? -1 : this.find(text, next);
        continue;
      }
      if (this.hebrew) {
        // A whole Hebrew word, bare or with prefix letters; each form found is listed, on every line.
        const form = this.hebrew.formAt(written, at, wordBefore);
        if (!form || (this.wordEnd && wordAt(written, at + needle.length))) {
          at = this.find(text, at + 1);
          continue;
        }
        const local = lines.lineAt(at);
        const line = firstLine + local - 1;
        if (line > this.toLine) {
          this.done = true;
          break;
        }
        const counted = this.hebrew.counts(form.prefix);
        // A running header's line is counted apart (FMT-31), so its forms are not listed either.
        if (!this.running?.has(line)) this.forms!.add(written.slice(form.start, at + needle.length), line, counted, form.prefix === "");
        this.nextAllowed = start + at + needle.length;
        if (counted && this.countLine(line, at - lines.startOf(local), lines.line(local))) break;
        at = this.find(text, at + needle.length);
        continue;
      }
      // Words are checked as written: lowercased, "＿" is "_", a word character, and "ID＿2041"
      // held no whole word "ID" for a search that ignores case, but did for one that does not.
      if ((this.wordStart && wordBefore(written, at)) || (this.wordEnd && wordAt(written, at + needle.length))) {
        // Part of a longer word: the next occurrence may be a whole one, on this line too. Past a
        // whole character: in the middle of an emoji, the pattern would start at the emoji again.
        at = this.find(text, at + (text.codePointAt(at)! > 0xffff ? 2 : 1));
        continue;
      }
      const local = lines.lineAt(at);
      const line = firstLine + local - 1;
      // A line is counted once, where an occurrence starts: the search goes on at the start of the
      // next line. Overlapping occurrences of a needle across lines ("a\na" in "a\na\na") each
      // count on their own line, and further occurrences on a counted line cost nothing.
      const next = lines.startOf(local + 1);
      this.nextAllowed = start + next;
      if (line > this.lastLine) {
        // A plain exact search for a Hebrew word lists the word each line was counted for.
        const around = this.plainHebrew ? wordAround(written, at, needle.length, wordBefore) : undefined;
        if (this.countLine(line, at - lines.startOf(local), lines.line(local), around?.word)) break;
        if (around?.prefixed && line <= this.toLine) this.prefixedSeen = true;
      }
      at = next >= text.length ? -1 : this.find(text, next);
    }
    this.timeLeft -= performance.now() - started;
    if (this.done || at === -1) return true;
    if (this.timeLeft <= 0) return this.stop();
    this.exactLeft = { ...scan, at };
    return false;
  }

  /**
   * Counts a matching line of an exact scan, once: past the lines counted so far. `form`: the form
   * it was found in, listed in `forms`. True when the search is over (past `toLine`).
   */
  private countLine(line: number, column: number, lineText: string, form?: string): boolean {
    if (line <= this.lastLine) return false;
    this.lastLine = line;
    this.record(line, column, lineText, this.groups?.keyOf(lineText, undefined));
    if (this.done) return true;
    if (form !== undefined && !this.running?.has(line)) this.forms?.add(form, line, true);
    if (this.total >= MAX_EXACT_MATCHES && !this.pastCap) {
      // The count goes on, within the time of a regex search from here: a plain exact search
      // has no limit of its own, and the lines past this many cost a step each.
      this.pastCap = true;
      this.timeLeft = Math.min(this.timeLeft, this.settings.timeLimitMs ?? REGEX_TIME_LIMIT_MS);
    }
    return false;
  }

  /** The start of an exact scan of a piece: its text, with the lines before it that a needle across lines may start in, and the first occurrence. */
  private startExact(chunk: TextChunk): ExactScan {
    const caseSensitive = this.settings.caseSensitive === true;
    let text = caseSensitive ? chunk.text : chunk.lower();
    let written = chunk.text;
    let lines = chunk.lines;
    let firstLine = chunk.firstLine;
    let start = chunk.startCharacter;
    const before = this.newlines > 0 ? carried(this.recent, this.newlines) : undefined;
    if (before) {
      written = before.text + chunk.text;
      text = caseSensitive ? written : foldCase(before.text) + text;
      lines = new LineIndex(written);
      firstLine = before.firstLine;
      start = chunk.startCharacter - before.text.length;
    }
    // An occurrence that starts before `fromLine` is not counted: the scan starts there.
    const from = Math.max(0, this.nextAllowed - start, this.fromLine > firstLine ? lines.startOf(this.fromLine - firstLine + 1) : 0);
    return { chunk, text, written, lines, firstLine, start, at: this.find(text, from) };
  }

  /**
   * Where the next occurrence of the needle at or after `from` starts, or -1. With `wholeWord`,
   * only one that no word character but "_" touches where the needle starts or ends with one: the
   * pattern goes past those inside longer words at the speed of the regex engine. Looked at one by
   * one, each cost a step, and a search for "a" in 100 MB of long words took 17 seconds.
   */
  private find(text: string, from: number): number {
    // A number: each line with its anchor is read (`NumberNeedle.matchLine`).
    if (this.number) return text.indexOf(this.number.anchor, from);
    const pattern = this.wholeWords;
    if (!pattern) return text.indexOf(this.needle, from);
    pattern.lastIndex = from;
    return pattern.exec(text)?.index ?? -1;
  }

  /**
   * One time slice of a regex scan of a piece. True when the piece is finished, or the search is
   * (out of time, or stopped at a line the pattern cannot get past); false when lines of the piece
   * are left for the next slice.
   */
  private scanRegex(chunk: TextChunk): boolean {
    // Where to go on: in a piece that was left at the end of a slice, or at the start of a new one.
    let next = this.unfinished?.chunk === chunk ? this.unfinished.next : 1;
    this.unfinished = undefined;
    if (this.timeLeft <= 0) return this.stop();
    const pattern = this.pattern!;
    const { lines, firstLine } = chunk;
    // Lines before those searched are not matched at all.
    if (firstLine + next - 1 < this.fromLine) next = this.fromLine - firstLine + 1;
    const from = next;
    const slice = Math.min(this.timeLeft, REGEX_SLICE_MS);
    const started = performance.now();
    const last = Math.min(lines.lineCount, this.toLine - firstLine + 1);
    // Only the matching runs inside the time limit, which can stop it anywhere: the lines found are
    // kept in a batch there, with their groups (by shape or time, microseconds a line), and
    // recorded after, so a stop never leaves a count or a list half done. A batch is a number of
    // lines, kept in typed arrays: then they are recorded, at a fraction of a microsecond each, and
    // the matching goes on within the slice. Kept as an object each for the whole slice, half a
    // million lines a slice made a scan twice as slow, as the garbage collector copied them; and
    // grouped after the slice, outside the time limit, they held the server for seconds. A line
    // found twice (the slice ended after it was put in the batch, before it was passed) is
    // recorded once.
    const batch = (this.batch ??= { lines: new Int32Array(REGEX_BATCH), columns: new Int32Array(REGEX_BATCH), keys: [] });
    const groups = this.groups;
    let finished = true;
    while (next <= last && !this.done) {
      const left = slice - (performance.now() - started);
      if (left <= 0) {
        finished = false;
        break;
      }
      let count = 0;
      finished = withinTimeLimit(() => {
        for (; next <= last && count < REGEX_BATCH; next++) {
          const text = lines.line(next);
          const match = pattern.exec(text);
          if (match) {
            batch.lines[count] = next;
            batch.columns[count] = match.index;
            if (groups) batch.keys[count] = groups.keyOf(text, match[1]);
            count++;
          }
        }
      }, left);
      for (let index = 0; index < count && !this.done; index++) {
        const local = batch.lines[index]!;
        const line = firstLine + local - 1;
        if (line <= this.lastLine) continue;
        this.lastLine = line;
        this.record(line, batch.columns[index]!, lines.line(local), groups ? batch.keys[index] : undefined);
      }
      if (!finished) break;
    }
    const spent = performance.now() - started;
    this.timeLeft -= spent;
    if (this.settings.regexClock) this.settings.regexClock.usedMs += spent;
    if (finished || this.done) return true;
    if (this.timeLeft <= 0) return this.stop();
    // The slice ended before line `next`, or in the middle of it. A whole slice without one line
    // finished can be a stall of the machine, once. Twice on the same line, it is the pattern.
    if (next === from && slice >= REGEX_SLICE_MS) {
      const line = firstLine + next - 1;
      if (this.stuck === line) return this.stop();
      this.stuck = line;
    }
    this.unfinished = { chunk, next };
    return false;
  }
}

/** Reads the given lines (sorted) from a document, a run of neighbouring lines at a time. */
async function readSome(source: DocumentSource, lines: number[], use: (line: number, text: string) => void): Promise<void> {
  for (let at = 0; at < lines.length;) {
    let end = at;
    while (end + 1 < lines.length && lines[end + 1]! <= lines[end]! + 1) end++;
    const texts = await source.readLines(lines[at]!, lines[end]!);
    texts.forEach((text, index) => use(lines[at]! + index, text));
    at = end + 1;
  }
}

/** Lines that contain `query` (exact text) or match it (regex), in a document held in memory. */
export function grep(document: SearchableDocument, query: string, options: GrepOptions): GrepResult {
  const search = new LineSearch(query, options, document.lines.lineCount);
  for (const chunk of document.pieces()) {
    if (search.done) break;
    search.add(chunk);
  }
  for (const line of search.missing()) search.fill(line, document.lines.line(line));
  return search.result();
}

/**
 * `grep` over any document: one held in memory, or one read from the store a piece at a time.
 * Other work gets a turn between two pieces, and between two time slices of a piece.
 */
export async function grepSource(source: DocumentSource, query: string, options: GrepOptions & { signal?: AbortSignal }): Promise<GrepResult> {
  const search = new LineSearch(query, options, source.lineCount);
  await scanSource(source, (chunk) => (search.addSome(chunk) ? search.done : "again"), options.signal);
  const missing = search.missing();
  if (missing.length) await readSome(source, missing, (line, text) => search.fill(line, text));
  return search.result();
}

/**
 * Hebrew points and cantillation marks, and the combining grapheme joiner that pointed texts put
 * between two points of a letter. Not the maqaf, paseq, sof pasuq or nun hafukha, which are
 * punctuation and split words.
 */
const HEBREW_POINT = "\\u0591-\\u05bd\\u05bf\\u05c1\\u05c2\\u05c4\\u05c5\\u05c7\\u034f";
const HEBREW_LETTER = "\\u05d0-\\u05ea";
/**
 * What splits a query into words: anything but letters, marks, digits and "_" (a mark stays with
 * its letter: Hindi, Thai, pointed Hebrew), except a geresh or a gershayim between two Hebrew
 * letters, folded to ' and ", as in the acronyms עו״ד and ש״ח, or in ג׳ורג׳. Split there, ש״ח gave
 * no term, as each part has one letter, and עו״ד gave only עו, which most lines with עוד have.
 */
const QUERY_SPLIT = new RegExp(`(?:(?!['"])[^\\p{L}\\p{M}\\p{N}_])+|(?<![${HEBREW_LETTER}][${HEBREW_POINT}]*)['"]|['"](?![${HEBREW_LETTER}])`, "u");
/** Two gereshes between two Hebrew letters: a gershayim as many keyboards type it (ש''ח). */
const DOUBLE_GERESH = new RegExp(`(?<=[${HEBREW_LETTER}][${HEBREW_POINT}]*)''(?=[${HEBREW_LETTER}])`, "gu");
/** Scripts written without spaces between words: a word of them is split by `Intl.Segmenter`. */
const WITHOUT_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** Han and kana: one character can be a word. */
const IDEOGRAPHS = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u;
let wordSegmenter: Intl.Segmenter | undefined | null;

/** The words of a run of a script written without spaces, or the run itself where Node has no word segmenter. */
function segmentWords(run: string): string[] {
  if (wordSegmenter === undefined) {
    try {
      wordSegmenter = new Intl.Segmenter("und", { granularity: "word" });
    } catch {
      wordSegmenter = null;
    }
  }
  if (!wordSegmenter) return [run];
  const words: string[] = [];
  for (const piece of wordSegmenter.segment(run)) if (piece.isWordLike) words.push(piece.segment);
  return words.length > 0 ? words : [run];
}

const codePoints = (text: string) => {
  let count = 0;
  for (const _ of text) count++;
  return count;
};

/** A word of Hebrew letters, with or without points, and with the geresh or gershayim of an acronym (folded to ' and "). */
const HEBREW_WORD = new RegExp(`^[${HEBREW_LETTER}${HEBREW_POINT}'"]+$`, "u");
const HEBREW_POINTS = new RegExp(`[${HEBREW_POINT}]`, "gu");
const HAS_HEBREW_LETTER = new RegExp(`[${HEBREW_LETTER}]`, "u");
/** A keyword search keeps this many terms of its query, at most. */
const MAX_TERMS = 12;
/** Letters that Hebrew writes before a word: and, the, in, as, to, from, that (ו ה ב כ ל מ ש). */
const HEBREW_PREFIXES = "והבכלמש";
/** Final letters, and the form each takes inside a longer word: כסף, כספים. */
const HEBREW_FINALS: Record<string, string> = { "ך": "כ", "ם": "מ", "ן": "נ", "ף": "פ", "ץ": "צ" };

/**
 * A query word, and the texts that count as hits of it. A Hebrew word loses its points (a model may
 * write them when the file does not), and is found with or without points in the text (`hebrew`);
 * one that ends in a final letter also matches with the plain form of that letter, as in a longer
 * word (כסף finds כספים). Search matches substrings, so other words need nothing more: "timeout"
 * finds "timeouts".
 */
type QueryTerm = { term: string; variants: string[]; hebrew?: true };

function hebrewVariants(word: string): string[] {
  const final = HEBREW_FINALS[word.at(-1)!];
  return final ? [word, word.slice(0, -1) + final] : [word];
}

/**
 * The terms of a keyword search: the words of the query, folded as the text is searched, without
 * stop words and words of one letter (a Han or kana word can be one character). A Hebrew word that
 * starts with prefix letters (בחוזה, והחוזה) also gives its stems without them (חוזה; החוזה and
 * חוזה) as terms of their own, one for each letter taken off, up to three, while at least 3 letters
 * are left: a stem finds the word with any prefix, and passages with the word as written still rank
 * first, as they hold every term. The letter before the geresh or gershayim of an acronym is never
 * a prefix: בש״ח gives ש״ח, and ב״ש stays as it is. At most `MAX_TERMS` terms are kept: all in the
 * order of the query when they fit, the words before the stems when they do not.
 */
export function searchTerms(query: string): QueryTerm[] {
  const terms = new Map<string, QueryTerm>();
  /** The terms that are only stems of words of the query, not words of it: how many prefix letters each has lost. */
  const stems = new Map<string, number>();
  const add = (term: string, variants: string[], hebrew = false, stripped = 0) => {
    if (!terms.has(term)) {
      terms.set(term, { term, variants, ...(hebrew ? { hebrew } : {}) });
      if (stripped > 0) stems.set(term, stripped);
    } else if (stripped === 0) {
      stems.delete(term);
    }
  };
  for (const word of foldCase(composed(query)).replace(DOUBLE_GERESH, "\"").split(QUERY_SPLIT)) {
    for (const piece of WITHOUT_SPACES.test(word) ? segmentWords(word) : [word]) {
      if (!piece || STOPWORDS.has(piece) || codePoints(piece) < (IDEOGRAPHS.test(piece) ? 1 : 2)) continue;
      if (!HEBREW_WORD.test(piece)) {
        add(piece, [piece]);
        continue;
      }
      const bare = piece.replace(HEBREW_POINTS, "");
      if (bare.length < 2 || STOPWORDS.has(bare)) continue;
      add(bare, hebrewVariants(bare), true);
      // Prefix letters before a quoted word (ה"ספק, ב"הסכם: a defined term of a contract): the word
      // itself is a term too, as the text may write it without the quote or the prefix.
      const quote = bare.search(/["']/);
      if (quote > 0 && quote <= 3 && [...bare.slice(0, quote)].every((letter) => HEBREW_PREFIXES.includes(letter)) && bare.length - quote - 1 >= 2) {
        const word = bare.slice(quote + 1);
        if (!/["']/.test(word)) add(word, hebrewVariants(word), true);
      }
      // Prefix letters are stripped while at least 3 letters are left (בש"ח gives ש"ח). An acronym
      // whose first letter is one (מע"מ) also gives a stem (ע"מ): its own term ranks its passages first.
      // Each letter taken off gives a stem. With only the shortest one, המשרד gave שרד alone: the
      // letter after the prefix is often the word's own (משרד, שכירות, מחיר), and a text that
      // writes משרד then ranked below every passage with שרד in another word.
      let stem = bare;
      for (let stripped = 1; stripped <= 3 && stem.length > 3 && HEBREW_PREFIXES.includes(stem[0]!) && !"'\"".includes(stem[1]!); stripped++) {
        stem = stem.slice(1);
        add(stem, hebrewVariants(stem), true, stripped);
      }
    }
  }
  const all = [...terms.values()];
  if (all.length <= MAX_TERMS) return all;
  // More than the terms kept: the words of the query come first, then the stems, those that lost
  // fewer letters first. In the order they were found, a stem after each word, a query of ten
  // Hebrew words lost its last four words.
  const words = all.filter(({ term }) => !stems.has(term));
  const others = all.filter(({ term }) => stems.has(term)).sort((left, right) => stems.get(left.term)! - stems.get(right.term)!);
  return [...words, ...others].slice(0, MAX_TERMS);
}

/**
 * A text to search for as a pattern that also finds it with points after its Hebrew letters, as a
 * pointed text writes them (a Bible, a prayer book, poetry, a book for children): the query loses
 * its points, and the text keeps them. A gershayim between two Hebrew letters is also found as two
 * gereshes.
 */
function pointedPattern(text: string): string {
  const characters = [...text];
  const hebrew = (character: string | undefined) => character !== undefined && character >= "א" && character <= "ת";
  let out = "";
  characters.forEach((character, index) => {
    if (character === "\"" && hebrew(characters[index - 1]) && hebrew(characters[index + 1])) out += "(?:\"|'')";
    else out += character.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
    if (hebrew(character) && index + 1 < characters.length) out += `[${HEBREW_POINT}]*`;
  });
  return out;
}

/** Finds a text in a piece: as it is, or, given a pattern, by the pattern (see `pointedPattern`). */
class Finder {
  /** The length of the occurrence found last. */
  length: number;
  private readonly pattern?: RegExp;

  constructor(private readonly text: string, pattern?: string) {
    this.length = text.length;
    if (pattern !== undefined) this.pattern = new RegExp(pattern, "g");
  }

  /** Where the first occurrence at or after `from` starts, or -1. */
  find(haystack: string, from: number): number {
    if (!this.pattern) return haystack.indexOf(this.text, from);
    this.pattern.lastIndex = from;
    const match = this.pattern.exec(haystack);
    if (!match) return -1;
    this.length = match[0].length;
    return match.index;
  }
}

/** The terms of a keyword search, as text. See `searchTerms`. */
export function queryTerms(query: string): string[] {
  return searchTerms(query).map(({ term }) => term);
}

export type RankedPassage = { from: number; to: number; score: number };

/**
 * What a ranking says besides its passages, in an object of the caller's (as `regexClock` is):
 * `terms`, the query terms the passages were ranked by though each was found `MAX_OCCURRENCES_PER_TERM`
 * times or more, as no rarer term of the query was found (see `PassageRank.result`). Empty otherwise.
 */
export type CommonTerms = { terms: string[] };

/**
 * The `count` entries of `scores` with the highest score, best first, of those `keep` keeps: what a
 * stable sort by score, then a slice, gives (of two equal scores, the one met first comes first),
 * with a heap of `count` entries in place of a sort of all of them. A keyword search of a large
 * file scores tens of thousands of passages and shows 10 at most. New in 0.10.0 (P9).
 */
export function topScored<K>(scores: Iterable<readonly [K, number]>, count: number, keep: (key: K) => boolean = () => true): Array<[K, number]> {
  const most = Math.max(0, Math.trunc(count));
  if (most === 0) return [];
  // A heap with the worst entry kept at its root: the lowest score, and of equal scores the one met last.
  const heap: Array<{ key: K; score: number; order: number }> = [];
  const worse = (left: (typeof heap)[number], right: (typeof heap)[number]) => left.score < right.score || (left.score === right.score && left.order > right.order);
  const swap = (at: number, other: number) => {
    const entry = heap[at]!;
    heap[at] = heap[other]!;
    heap[other] = entry;
  };
  let order = 0;
  for (const [key, score] of scores) {
    if (!keep(key)) continue;
    const entry = { key, score, order: order++ };
    if (heap.length < most) {
      heap.push(entry);
      for (let at = heap.length - 1; at > 0;) {
        const parent = (at - 1) >> 1;
        if (!worse(heap[at]!, heap[parent]!)) break;
        swap(at, parent);
        at = parent;
      }
      continue;
    }
    // An entry met later is worse than one met earlier with the same score: it takes the place of
    // the worst only with a higher score.
    if (!(score > heap[0]!.score)) continue;
    heap[0] = entry;
    for (let at = 0; ;) {
      const left = 2 * at + 1;
      const right = left + 1;
      let worst = at;
      if (left < heap.length && worse(heap[left]!, heap[worst]!)) worst = left;
      if (right < heap.length && worse(heap[right]!, heap[worst]!)) worst = right;
      if (worst === at) break;
      swap(at, worst);
      at = worst;
    }
  }
  return heap.sort((left, right) => right.score - left.score || left.order - right.order).map(({ key, score }) => [key, score]);
}

/** A term of a ranking: how it is found, how many of its occurrences were counted, and in which passages. */
type RankedTerm = { term: string; finders: Finder[]; seen: number; frequency: Map<number, number> };

/**
 * BM25 over fixed passages, computed at query time from substring hits, over a document fed a
 * piece at a time (pieces start at passage starts). No index to build or store, works for any
 * language, and a term also matches longer words ("timeout" → "timeouts").
 */
class PassageRank {
  private readonly terms: RankedTerm[];
  /** Passage lengths in characters, for the passages that have a hit. */
  private readonly lengths = new Map<number, number>();
  private readonly phrase?: { finder: Finder; newlines: number; passages: Set<number>; nextAllowed: number };
  private recent: Array<readonly [number, string]> = [];

  /**
   * `range`: the lines to rank passages of; a passage that has none of them is left out, one that
   * has some keeps all its lines. Only the hits on its lines count, phrases included.
   */
  constructor(query: string, private readonly source: Pick<DocumentSource, "passageStarts" | "lineCount" | "characters">, private readonly range?: { from: number; to: number }) {
    this.terms = searchTerms(query).map(({ term, variants, hebrew }) => ({
      term,
      finders: variants.map((variant) => new Finder(variant, hebrew ? pointedPattern(variant) : undefined)),
      seen: 0,
      frequency: new Map(),
    }));
    // Passages that contain the whole phrase rank above passages with scattered terms. A phrase
    // with Hebrew loses its points, as its terms do, and is found with or without them.
    const phrase = foldCase(composed(query.trim()));
    if (this.terms.length > 1 && phrase.length <= 200) {
      const hebrew = HAS_HEBREW_LETTER.test(phrase);
      const bare = hebrew ? phrase.replace(HEBREW_POINTS, "") : phrase;
      this.phrase = { finder: new Finder(bare, hebrew ? pointedPattern(bare) : undefined), newlines: newlinesIn(bare), passages: new Set(), nextAllowed: 0 };
    }
  }

  get empty(): boolean {
    return this.terms.length === 0;
  }

  /**
   * Counts the hits of a piece. True when the pieces after it have nothing to count: they are past
   * the lines ranked, and past the end of a phrase across lines that starts on one of them. Only
   * the lines ranked are looked at: a search of the last 100 lines of a file full of the terms
   * went through every occurrence of them in the file.
   */
  add(chunk: TextChunk): boolean {
    if (this.empty) return true;
    const range = this.range;
    const { lines, firstLine } = chunk;
    const chunkEnd = firstLine + lines.lineCount - 1;
    // The lines of this piece whose hits count.
    const first = range ? Math.max(1, range.from - firstLine + 1) : 1;
    const last = range ? Math.min(lines.lineCount, range.to - firstLine + 1) : lines.lineCount;
    if (first <= last) this.countTerms(chunk, lines.startOf(first), lines.endOf(last));
    const phrase = this.phrase;
    const phraseOpen = phrase !== undefined && phrase.passages.size < MAX_PHRASE_PASSAGES;
    if (phraseOpen && (!range || (chunkEnd >= range.from && firstLine - phrase.newlines <= range.to))) this.findPhrase(chunk);
    return range !== undefined && chunkEnd >= range.to + (phraseOpen ? phrase.newlines : 0);
  }

  /** Counts the occurrences of the terms in a piece that start from `from` to before `to`, up to the cap of each. */
  private countTerms(chunk: TextChunk, from: number, to: number): void {
    const haystack = chunk.lower();
    for (const entry of this.terms) {
      for (const finder of entry.finders) {
        for (let at = finder.find(haystack, from); at !== -1 && at < to && entry.seen < MAX_OCCURRENCES_PER_TERM; at = finder.find(haystack, at + finder.length)) {
          entry.seen++;
          const passage = this.passageOf(chunk.firstLine + chunk.lines.lineAt(at) - 1);
          entry.frequency.set(passage, (entry.frequency.get(passage) ?? 0) + 1);
          if (!this.lengths.has(passage)) this.lengths.set(passage, this.lengthOf(passage, chunk));
        }
      }
    }
  }

  /**
   * Finds the passages of a piece where the whole phrase starts, on a line ranked. A phrase across
   * lines may start in the lines carried from the piece before. Hits before the range no longer
   * fill the cap on passages, so that one in it still gets its boost.
   */
  private findPhrase(chunk: TextChunk): void {
    const phrase = this.phrase!;
    const range = this.range;
    let text = chunk.lower();
    let lines = chunk.lines;
    let firstLine = chunk.firstLine;
    let start = chunk.startCharacter;
    const before = phrase.newlines > 0 ? carried(this.recent, phrase.newlines) : undefined;
    if (before) {
      text = foldCase(before.text) + text;
      lines = new LineIndex(before.text + chunk.text);
      firstLine = before.firstLine;
      start = chunk.startCharacter - before.text.length;
    }
    const lastLine = range ? Math.min(lines.lineCount, range.to - firstLine + 1) : lines.lineCount;
    if (lastLine >= 1) {
      const from = range && range.from > firstLine ? lines.startOf(range.from - firstLine + 1) : 0;
      const to = lines.endOf(lastLine);
      const { finder } = phrase;
      for (let at = finder.find(text, Math.max(from, phrase.nextAllowed - start)); at !== -1 && at <= to && phrase.passages.size < MAX_PHRASE_PASSAGES; at = finder.find(text, at + finder.length)) {
        phrase.nextAllowed = start + at + finder.length;
        phrase.passages.add(this.passageOf(firstLine + lines.lineAt(at) - 1));
      }
    }
    this.recent = remember(this.recent, chunk, phrase.newlines);
  }

  result(topK: number, common?: CommonTerms): RankedPassage[] {
    if (this.empty) return [];
    const passageCount = this.source.passageStarts.length;
    const averageLength = Math.max(1, this.source.characters / passageCount);
    const scores = new Map<number, number>();
    const score = (terms: RankedTerm[]) => {
      for (const { frequency } of terms) {
        const df = frequency.size;
        if (df === 0) continue;
        const idf = Math.log(1 + (passageCount - df + 0.5) / (df + 0.5));
        for (const [passage, tf] of frequency) {
          const length = this.lengths.get(passage)!;
          const value = idf * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (length / averageLength)));
          scores.set(passage, (scores.get(passage) ?? 0) + value);
        }
      }
    };
    // A term found this often is in a large share of the passages, and tells little about any of
    // them; and it was counted only up to the cap, in the passages before it. Scored, it pushed
    // passages from the start of the file above better ones.
    const tooCommon = this.terms.filter(({ seen }) => seen >= MAX_OCCURRENCES_PER_TERM);
    score(this.terms.filter(({ seen }) => seen < MAX_OCCURRENCES_PER_TERM));
    // No rarer term was found: the passages are ranked by the common ones after all, in the part of
    // the file where they were counted. With no passage, a search of a large log for "error" was
    // answered as if the word were not in the file.
    if (scores.size === 0 && tooCommon.length > 0) {
      score(tooCommon);
      if (common) common.terms = tooCommon.map(({ term }) => term);
    }
    if (this.phrase) for (const passage of this.phrase.passages) scores.set(passage, (scores.get(passage) ?? 0) * 1.5 + 1);
    const range = this.range;
    const inRange = (passage: number) => {
      if (!range) return true;
      const { from, to } = this.rangeOf(passage);
      return to >= range.from && from <= range.to;
    };
    return topScored(scores, topK, inRange).map(([passage, score]) => ({ ...this.rangeOf(passage), score: Math.round(score * 100) / 100 }));
  }

  private passageOf(line: number): number {
    return positionOf(this.source.passageStarts, line) - 1;
  }

  private rangeOf(passage: number): { from: number; to: number } {
    const starts = this.source.passageStarts;
    return { from: starts[passage]!, to: (passage + 1 < starts.length ? starts[passage + 1]! : this.source.lineCount + 1) - 1 };
  }

  private lengthOf(passage: number, chunk: TextChunk): number {
    const { from, to } = this.rangeOf(passage);
    const first = from - chunk.firstLine + 1;
    const last = to - chunk.firstLine + 1;
    if (first < 1 || last > chunk.lines.lineCount) throw new Error("A piece of the text does not hold whole passages.");
    return chunk.lines.endOf(last) - chunk.lines.startOf(first) + 1;
  }
}

/**
 * Function words of a question ("is", "of", "much") that say nothing of the row it asks about. The
 * ranking keeps them as it did; `linesWithTerms` leaves them out, as "of" starts "Office" (since
 * review round 1 of 0.99.16).
 */
const ROW_FUNCTION_WORDS = new Set([
  "is", "of", "in", "on", "at", "to", "by", "an", "as", "be", "it", "or", "if", "do", "so", "we", "us", "me", "my",
  "our", "its", "his", "her", "much", "many", "which", "whose", "whom", "there", "their", "they", "them", "these",
  "those", "been", "were", "will", "would", "could", "should", "than", "then", "some", "also", "just", "very", "please",
]);
/** A letter, mark or digit: a term found after one is inside a word. */
const IN_WORD = /[\p{L}\p{M}\p{N}]/u;
/** A term of a script that writes spaces between words and puts no prefix letters on them: found only at the start of a word. */
const AT_WORD_START = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Georgian}\p{N}]/u;
const DIGIT = /\p{N}/u;
/** Letters, marks, digits and quotes: the part of a Hebrew word before a term found in it. */
const HEBREW_WORD_PART = /[\p{L}\p{M}\p{N}'"\u05F3\u05F4]/u;

/**
 * Whether `variant`, found at `at` in the folded line `lower` (`length` long), is a word of it, or
 * the start of one: a Latin, Cyrillic or Greek term (or a number) at the start of a word, a number
 * not followed by a digit (120 is not found in 1200), a Hebrew term after at most three prefix
 * letters. A term of another script (Han, Thai, Arabic) is found anywhere, as the ranking finds it.
 */
function isWordAt(variant: string, lower: string, at: number, length: number): boolean {
  if (DIGIT.test(variant.at(-1) ?? "") && DIGIT.test(lower.charAt(at + length))) return false;
  if (AT_WORD_START.test(variant)) return at === 0 || !IN_WORD.test(lower.charAt(at - 1));
  if (HAS_HEBREW_LETTER.test(variant)) {
    let start = at;
    while (start > 0 && HEBREW_WORD_PART.test(lower.charAt(start - 1))) start--;
    const before = lower.slice(start, at).replace(HEBREW_POINTS, "").replace(/['"\u05F3\u05F4]/g, "");
    return before.length <= 3 && [...before].every((letter) => HEBREW_PREFIXES.includes(letter));
  }
  return true;
}

/** Whether one of `finders` finds its term in the folded line `lower` as a word (`isWordAt`). */
function holdsWord(finders: ReadonlyArray<{ variant: string; finder: Finder }>, lower: string): boolean {
  for (const { variant, finder } of finders) {
    for (let at = finder.find(lower, 0); at !== -1; at = finder.find(lower, at + 1)) if (isWordAt(variant, lower, at, finder.length)) return true;
  }
  return false;
}

/** A column name the table profile makes up for an empty header cell ("Column 3"). */
const SYNTHESISED_NAME = /^Column \d+$/;
/** A column name the profile makes up for a sheet with no header: its letter ("A", "AB"). */
const SHEET_LETTER_NAME = /^[A-Z]{1,3}$/;
/**
 * Whether `names` may be a headerless sheet's letters, in the order of its columns ("A", "C",
 * "AA"). A real header of short codes may look the same ("ID", "QTY", "SKU"), so such names name
 * a header only as whole cells of it (`cellsOf`), never left out (since 0.99.16's review round 3).
 */
function mayBeSheetLetters(names: readonly string[]): boolean {
  const order = (name: string) => [...name].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
  return names.every((name, index) => SHEET_LETTER_NAME.test(name) && (index === 0 || order(name) > order(names[index - 1]!)));
}
/** The cells of the folded line `lower`: split at a pipe, comma, semicolon or tab, trimmed, a quote around a cell dropped. */
function cellsOf(lower: string): string[] {
  return lower.split(/[|,;\t]/).map((cell) => cell.trim().replace(/^"(.*)"$/s, "$1").trim()).filter((cell) => cell !== "");
}
/** The length the table profile cuts a column name to (`MAX_PROFILE_TEXT` of src/table-profile.ts). */
const PROFILE_NAME_LENGTH = 32;

/**
 * Whether the folded line `lower` holds the folded column name `name` as a name: not with a letter
 * or digit right before it, nor right after it unless the profile may have cut it there.
 */
function holdsName(lower: string, name: string): boolean {
  const first = IN_WORD.test(name.charAt(0));
  const last = name.length < PROFILE_NAME_LENGTH && IN_WORD.test(name.charAt(name.length - 1));
  for (let at = lower.indexOf(name); at !== -1; at = lower.indexOf(name, at + 1)) {
    if (first && at > 0 && IN_WORD.test(lower.charAt(at - 1))) continue;
    if (last && IN_WORD.test(lower.charAt(at + name.length))) continue;
    return true;
  }
  return false;
}

/**
 * The lines of a passage that hold what a keyword search of `query` looks for (U6, decision 81):
 * those that hold its whole phrase first, then those that hold every word of it, each in the
 * order of the text. A word is held when it, or one of its stems without prefix letters
 * (`searchTerms`), is found as a word (`isWordAt`), by the finders the ranking uses; function
 * words ("is", "of") are left out. `columns`, the column names of each table of the file: a word
 * that no line of the passage holds and that names a column ("amount") is held by every row, and a
 * line that holds every name of a table is its header, never marked; a question of only column
 * names marks none. When no line holds every word: when the words the passage holds include a
 * number or code (an order number), the lines that hold all of those; else those that hold the
 * most words, if that is two or more. `lines` are the passage's lines, the first of them line
 * `firstLine`. New in 0.99.16; words, numbers, columns and function words since its review.
 */
export function linesWithTerms(query: string, lines: readonly string[], firstLine: number, columns: ReadonlyArray<readonly string[]> = []): number[] {
  const all = searchTerms(query);
  const meant = all.filter(({ term }) => !ROW_FUNCTION_WORDS.has(term));
  const terms = meant.length > 0 ? meant : all;
  if (terms.length === 0) return [];
  const finderOf = ({ variants, hebrew }: QueryTerm) => variants.map((variant) => ({ variant, finder: new Finder(variant, hebrew ? pointedPattern(variant) : undefined) }));
  // A stem goes with the word it was taken from: the word's letters before it are prefix letters (or a quote).
  const stemOf = (stem: string, word: string) => word.length > stem.length && word.endsWith(stem) && [...word.slice(0, word.length - stem.length)].every((letter) => HEBREW_PREFIXES.includes(letter) || letter === "\"" || letter === "'");
  const words = terms.filter(({ term }) => !terms.some((other) => stemOf(term, other.term)));
  const groups = words.map((word) => [word, ...terms.filter(({ term }) => stemOf(term, word.term))].flatMap(finderOf));
  const phraseText = foldCase(composed(query.trim().replace(/[?!.,;:]+$/u, "")));
  const hebrew = HAS_HEBREW_LETTER.test(phraseText);
  const bare = hebrew ? phraseText.replace(HEBREW_POINTS, "") : phraseText;
  const phrase = terms.length > 1 && bare.length <= 200 ? new Finder(bare, hebrew ? pointedPattern(bare) : undefined) : undefined;
  const tables = columns.map((names) => names.map((name) => foldCase(composed(String(name).trim()))).filter((name) => name !== "")).filter((names) => names.length > 0);
  // The header of a table: a line that holds every name its header gives, each as a name (not
  // inside a word). "Column N" (an empty header cell, a pandas index), a name the profile makes up,
  // is left out (since 0.99.16's review round 2). Names that may be a headerless sheet's letters
  // ("A", "B"; or a real "ID", "QTY", "SKU") must each be a whole cell of the line, so a data row
  // holding the letters a, b, c is no header, and a real header of short codes is (round 3).
  const headers = columns.flatMap((given) => {
    const names = given.map((name) => String(name).trim()).filter((name) => name !== "");
    if (names.length === 0) return [];
    const real = names.filter((name) => !SYNTHESISED_NAME.test(name)).map((name) => foldCase(composed(name)));
    return real.length > 0 ? [{ real, single: names.length === 1, cells: mayBeSheetLetters(names) }] : [];
  });
  const isHeader = (lower: string) => headers.some(({ real, single, cells }) => {
    if (cells) {
      const held = cellsOf(lower);
      return real.every((name) => held.includes(name));
    }
    return single ? lower.trim() === real[0] : real.every((name) => holdsName(lower, name));
  });
  const rows: Array<{ line: number; lower: string }> = [];
  lines.forEach((line, index) => {
    const lower = foldCase(line);
    if (!isHeader(lower)) rows.push({ line: firstLine + index, lower });
  });
  const heldBy = rows.map(({ lower }) => new Set(groups.flatMap((finders, group) => (holdsWord(finders, lower) ? [group] : []))));
  const names = tables.flat();
  // A word no row of the passage holds, found in a column's name: every row has that column.
  const needed = groups.flatMap((finders, group) => (heldBy.some((held) => held.has(group)) || !names.some((name) => holdsWord(finders, name)) ? [group] : []));
  if (needed.length === 0) return [];
  const phraseLines = phrase ? rows.flatMap(({ line, lower }) => (phrase.find(lower, 0) !== -1 ? [line] : [])) : [];
  const holding = (wanted: readonly number[]) => rows.flatMap(({ line }, index) => (wanted.every((group) => heldBy[index]!.has(group)) ? [line] : []));
  let chosen = holding(needed);
  if (chosen.length === 0) {
    const present = needed.filter((group) => heldBy.some((held) => held.has(group)));
    // A number or code of the question names its row, whatever words the passage does not hold.
    if (present.length < needed.length && present.some((group) => DIGIT.test(words[group]!.term))) chosen = holding(present);
  }
  if (chosen.length === 0) {
    const counts = heldBy.map((held) => needed.filter((group) => held.has(group)).length);
    const most = Math.max(0, ...counts);
    if (most >= 2) chosen = rows.flatMap(({ line }, index) => (counts[index] === most ? [line] : []));
  }
  const out = [...phraseLines];
  for (const line of chosen) if (!out.includes(line)) out.push(line);
  return out;
}

/** BM25 passage ranking over a document held in memory. `range`: only passages with lines in it. */
export function rankPassages(document: SearchableDocument, query: string, topK: number, range?: { from: number; to: number }, common?: CommonTerms): RankedPassage[] {
  const rank = new PassageRank(query, document, range);
  for (const chunk of document.pieces()) if (rank.add(chunk)) break;
  return rank.result(topK, common);
}

/**
 * `rankPassages` over any document: one held in memory, or one read from the store a piece at a
 * time. Other work gets a turn between two pieces, and nothing past the lines ranked is read.
 */
export async function rankSource(source: DocumentSource, query: string, topK: number, signal?: AbortSignal, range?: { from: number; to: number }, common?: CommonTerms): Promise<RankedPassage[]> {
  const rank = new PassageRank(query, source, range);
  if (rank.empty) return [];
  await scanSource(source, (chunk) => rank.add(chunk), signal);
  return rank.result(topK, common);
}
