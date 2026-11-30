// The sources and anchors of one question (CIT-2): the citations the hider took out or put in
// words become chips, each with where it points to in the original file. Nothing here changes what
// is sent to the model. New in 0.99.14.
import { attributedCitations, type HiderEntry } from "./citations.js";
import { locatorInWords } from "./describe-locator.js";
import type { Evidence } from "./evidence.js";
import { lineTalkOf, type LineTalkFile } from "./line-talk.js";
import { aggregateSideOf, claimAround, deriveLocatorTables, fieldLinesOf, resolveCitation, sheetIndexOf, sheetNamesOf, type AggregateSide, type LocatorTables, type ResolvedLocation } from "./locators.js";
import type { ModelToolRound } from "./model.js";
import type { CitationAnchor, CitedSource, LineTalk, SourceLocator, SourceSeen } from "./sources.js";
import { TOOL_NAMES } from "./tools.js";
import type { DocumentMeta } from "./types.js";
import { versionToken } from "./version-token.js";
import { ROW_PREFIX, rowNumberOf, SHEET_HEADING_START } from "./workbook-lines.js";
import { showsRows, withoutContinuedMark } from "./workbook-view.js";

/** The longest quote a source carries. */
export const QUOTE_CHARACTERS = 300;
/** The deferred step before `run.finish`: at most this long, for the documents whose text was not in hand. */
export const DEFERRED_MS = 1_000;
/** A document whose text is larger than this is not read for its locators: its chips stay coarse. */
export const LOCATOR_TEXT_BYTES = 16 * 1024 * 1024;

/** What the tracker can ask of the library: a document's stored text. */
export type LocatorTextReader = (id: string, signal?: AbortSignal) => Promise<string | undefined>;

/** The line of each "--- Page N ---" marker that counts up from 1, as the text index finds them. */
export function pageStartsOf(lines: readonly string[]): number[] {
  const starts: number[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.startsWith("--- Page ") && line === `--- Page ${starts.length + 1} ---`) starts.push(index + 1);
  }
  return starts;
}

/** An anchor still waiting for its line to end (its claim and its file may come after it). */
type Waiting = { entry: HiderEntry; requestId: string; at: number; label: number };

/**
 * A line the model was sent, of a document: its text, and whether the result was one `onToolResult`
 * replaced. `placed`: a workbook line shown without "N|", whose line is known by its place in the
 * result (since 0.99.17).
 */
type SentLine = { text: string; redacted: boolean; placed?: true };

const LINE_PREFIX = /^\s*(\d{1,9})\| ?(.*)$/;

export type SourceTrackerOptions = {
  documents: readonly DocumentMeta[];
  /** The evidence of the question, as it grows. */
  evidence: readonly Evidence[];
  /** The workbooks the model was shown as rows without line numbers, by document ID, as the set grows (decision 61). */
  shownAsRows: ReadonlySet<string>;
  /** Whether words the hider adds are in Hebrew when the answer has no words of its own there: the chat's language. */
  hebrew: () => boolean;
  /** Sends a `citation` event (sources on, and an event listener). */
  onCitation?: (anchor: CitationAnchor, sources: CitedSource[]) => void;

  /** How much of the answer was shown so far: a chip is told once the text that holds its place was. */
  shownLength: () => number;
  signal?: AbortSignal;
};

export class SourceTracker {
  private readonly metas = new Map<string, DocumentMeta>();
  private readonly names: Record<string, string> = {};
  private readonly formats: Record<string, DocumentMeta["format"]> = {};
  private readonly tables = new Map<string, LocatorTables>();
  private readonly lines = new Map<string, string[]>();
  private readonly loading = new Map<string, Promise<void>>();
  /** The documents whose text cannot be had: a read of it gave none or failed, or it is too large to read. Asked for once. */
  private readonly unread = new Set<string>();
  /** The documents a stored round read before there was a reader: read once there is one. */
  private readonly wanted = new Set<string>();
  private readonly sent = new Map<string, Map<number, SentLine>>();
  private readonly aggregates: AggregateSide[] = [];
  /** The line numbers the results gave in their fields, by document: how an L-number on a workbook shown as rows is read (decision 61). */
  private readonly fieldLines = new Map<string, Set<number>>();
  /** The documents a call of which `onToolResult` replaced or refused in this question. */
  private readonly redactedDocuments = new Set<string>();
  /** What the whole-file reads of each document noted, and the parts they could not read (CIT-9). */
  private readonly wholeReads = new Map<string, { noted: Array<[number, number]>; failed: Array<[number, number]> }>();
  private readonly waiting: Waiting[] = [];
  private readonly removedSpans: Array<[number, number]> = [];
  readonly anchors: CitationAnchor[] = [];
  readonly sources = new Map<string, CitedSource>();
  private converted = 0;
  private ambiguous = 0;
  /** What each request added to `converted` and `ambiguous`: taken off when its text is taken back (0.99.17). */
  private readonly countedBy = new Map<string, { converted: number; ambiguous: number }>();
  /** The raw text of the question so far (`AskResult.modelText`). */
  private raw = "";
  private reader?: LocatorTextReader;

  constructor(private readonly options: SourceTrackerOptions) {
    for (const meta of options.documents) {
      this.metas.set(meta.id, meta);
      this.names[meta.id] = meta.name;
      this.formats[meta.id] = meta.format;
    }
  }

  /** Marks a document redacted for its sources: a hook changed its card (CARD-HOOK, since 0.99.17). */
  markRedacted(documentId: string): void {
    if (this.metas.has(documentId)) this.redactedDocuments.add(documentId);
  }

  /**
   * The reader of the documents' stored text: the tool set's, once there is one. The documents the
   * stored rounds read are read at once, before the model is asked: a follow-up answered with no
   * tool call has their tables when its text comes, as a question that calls a tool has.
   */
  read(reader: LocatorTextReader | undefined): void {
    if (this.reader || !reader) return;
    this.reader = reader;
    for (const id of this.wanted) void this.load(id);
    this.wanted.clear();
  }

  /** Whether a document's lines were sent without "N|", and are known by their place in a result: a workbook (decision 57). */
  private placed(id: string): boolean {
    const format = this.formats[id];
    return format !== undefined && showsRows({ format });
  }

  /**
   * Lines `from`, … of a document, as shown without "N|", known by their place: only when there are
   * exactly `count` of them, the lines the result says it shows. A hook that dropped or added a line
   * leaves no line to quote from that result (fail closed, decision 57).
   */
  private addPlaced(id: string, shown: string, from: number, count: number, redacted: boolean): void {
    const texts = shown.split("\n");
    if (!(count >= 1 && from >= 1 && texts.length === count)) return;
    const lines = this.sentOf(id);
    texts.forEach((text, index) => {
      if (!lines.has(from + index)) lines.set(from + index, { text: withoutContinuedMark(text), redacted, placed: true });
    });
  }

  /** The text of a file sent whole, as the model had it: its lines can be quoted, and its locators derived from them when they are all there. */
  addWhole(meta: DocumentMeta, block: string): void {
    const lines = this.sentOf(meta.id);
    const inner = block.split("\n").slice(1, -1);
    // A workbook without "N|": every line between the frame lines, in order (decision 57).
    if (this.placed(meta.id) && !inner.every((line) => LINE_PREFIX.test(line))) this.addPlaced(meta.id, inner.join("\n"), 1, meta.lines, false);
    else for (const line of block.split("\n")) {
      const match = LINE_PREFIX.exec(line);
      if (match) lines.set(Number(match[1]), { text: match[2]!, redacted: false });
    }
    if (this.tables.has(meta.id) || lines.size !== meta.lines) return;
    const texts: string[] = [];
    for (let line = 1; line <= meta.lines; line++) {
      const found = lines.get(line);
      if (!found) return;
      texts.push(found.text);
    }
    this.derive(meta, texts);
  }

  private derive(meta: DocumentMeta, lines: string[]): void {
    this.lines.set(meta.id, lines);
    this.tables.set(meta.id, deriveLocatorTables({ meta, text: lines.join("\n"), pageStarts: pageStartsOf(lines) }));
  }

  /** A round as the model was sent it (after `onToolResult` and fitting): its lines, and the totals `aggregate_table` computed. */
  addRound(round: ModelToolRound): void {
    for (const { call, result } of round.answers) {
      const id = typeof call.args.document_id === "string" ? call.args.document_id : undefined;
      if (!id || !this.metas.has(id) || !result || typeof result !== "object") continue;
      const redacted = (result as { redacted?: unknown }).redacted === true;
      if (redacted) this.redactedDocuments.add(id);
      if (typeof (result as { error?: unknown }).error === "string") continue;
      const given = this.fieldLines.get(id) ?? new Set<number>();
      for (const line of fieldLinesOf(result)) given.add(line);
      this.fieldLines.set(id, given);
      // A result cut to the room as a fragment of JSON gives no quote: it has no whole lines.
      if (typeof (result as { truncated?: unknown }).truncated !== "undefined" && typeof (result as { partial?: unknown }).partial === "string") continue;
      // The notes of a whole-file read are the model's own words, not the file's: only its items'
      // quotes, each checked to be on its line, as the read's result sent them.
      if (call.name === TOOL_NAMES.analyze) {
        const items = (result as { items?: unknown }).items;
        const lines = this.sentOf(id);
        if (Array.isArray(items)) for (const item of items as Array<{ line?: unknown; quote?: unknown }>) {
          if (typeof item?.line === "number" && Number.isInteger(item.line) && typeof item.quote === "string" && !lines.has(item.line)) lines.set(item.line, { text: item.quote, redacted });
        }
        continue;
      }
      if (call.name === TOOL_NAMES.aggregate) {
        const side = aggregateSideOf(call.id ?? "", id, result);
        if (side) this.aggregates.push(side);
        continue;
      }
      if (this.placed(id)) this.collectPlaced(id, call.name, result as Record<string, unknown>, redacted);
      else this.collect(id, result, redacted);
    }
    // The documents the round read: their tables are derived meanwhile, for the chips of the answer.
    for (const { call } of round.answers) if (typeof call.args.document_id === "string" && this.metas.has(call.args.document_id)) void this.load(call.args.document_id);
  }

  private sentOf(id: string): Map<number, SentLine> {
    let lines = this.sent.get(id);
    if (!lines) this.sent.set(id, (lines = new Map()));
    return lines;
  }

  /**
   * The lines of a result of a workbook shown without "N|": a read's text and each passage's at
   * the lines their `lines` give, an overview's first lines from line 1 and its last lines up to its
   * `lines`, each only when it shows exactly that many lines; `{ line, text }` matches as before. A
   * text still numbered (a round stored as it was) is read by its numbers.
   */
  private collectPlaced(id: string, tool: string, result: Record<string, unknown>, redacted: boolean): void {
    const numbered = (text: string) => text.split("\n").every((line) => LINE_PREFIX.test(line));
    const range = (value: unknown): [number, number] | undefined => {
      const match = typeof value === "string" ? /^(\d+)-(\d+)$/.exec(value) : null;
      return match && Number(match[2]) >= Number(match[1]) ? [Number(match[1]), Number(match[2])] : undefined;
    };
    const ranged = (lines: unknown, text: unknown) => {
      if (typeof text !== "string" || text === "") return;
      if (numbered(text)) return this.collect(id, text, redacted);
      const shown = range(lines);
      if (shown) this.addPlaced(id, text, shown[0], shown[1] - shown[0] + 1, redacted);
    };
    if (tool === TOOL_NAMES.read) ranged(result.lines, result.text);
    else if (tool === TOOL_NAMES.search && Array.isArray(result.passages)) {
      for (const passage of result.passages as Array<Record<string, unknown> | null>) if (passage && typeof passage === "object") ranged(passage.lines, passage.text);
    } else if (tool === TOOL_NAMES.overview && typeof result.lines === "number" && Number.isInteger(result.lines)) {
      // The overview shows its first 30 lines, or 10, and its last 20, or 5, when it has more than 30.
      const total = result.lines;
      const { first_lines: first, last_lines: last } = result;
      if (typeof first === "string" && first !== "") {
        if (numbered(first)) this.collect(id, first, redacted);
        else {
          const count = first.split("\n").length;
          if (count === Math.min(30, total) || count === Math.min(10, total)) this.addPlaced(id, first, 1, count, redacted);
        }
      }
      if (typeof last === "string" && last !== "" && total > 30) {
        if (numbered(last)) this.collect(id, last, redacted);
        else {
          const count = last.split("\n").length;
          if (count === 20 || count === 5) this.addPlaced(id, last, total - count + 1, count, redacted);
        }
      }
    }
    // Matches with their lines, which never had "N|"; no text is read by its numbers here.
    this.collect(id, { ...result, text: undefined, passages: undefined, first_lines: undefined, last_lines: undefined }, redacted, false);
  }

  /** Every line of a result the model was sent: "N| text" in its strings (unless `numbers` is false), and `{ line, text }` matches with their lines before and after. */
  private collect(id: string, value: unknown, redacted: boolean, numbers = true): void {
    const lines = this.sentOf(id);
    const walk = (item: unknown): void => {
      if (typeof item === "string") {
        if (!numbers || !item.includes("| ")) return;
        for (const line of item.split("\n")) {
          const match = LINE_PREFIX.exec(line);
          if (match && !lines.has(Number(match[1]))) lines.set(Number(match[1]), { text: match[2]!, redacted });
        }
      } else if (Array.isArray(item)) for (const one of item) walk(one);
      else if (item !== null && typeof item === "object") {
        const record = item as Record<string, unknown>;
        if (typeof record.line === "number" && Number.isInteger(record.line) && typeof record.text === "string") {
          const line = record.line;
          if (!lines.has(line)) lines.set(line, { text: record.text, redacted });
          // The lines around a match, as the stored lines: without the "N| " the search writes (its own
          // line's number only), and, shown as rows, without a piece's mark (review F15 of 0.99.16).
          const around = (text: unknown, at: number) => {
            if (typeof text !== "string" || lines.has(at)) return;
            const numbered = LINE_PREFIX.exec(text);
            if (numbered && Number(numbered[1]) === at) lines.set(at, { text: numbered[2]!, redacted });
            else if (!numbers) lines.set(at, { text: withoutContinuedMark(text), redacted, placed: true });
            else lines.set(at, { text, redacted });
          };
          if (Array.isArray(record.before)) record.before.forEach((text, index, all) => around(text, line - all.length + index));
          if (Array.isArray(record.after)) record.after.forEach((text, index) => around(text, line + 1 + index));
        }
        for (const [key, one] of Object.entries(record)) if (key !== "outline" && key !== "cite" && !key.endsWith("note")) walk(one);
      }
    };
    walk(value);
  }

  /** A whole-file read of a document: the lines its notes cite inside each part, and the parts it could not read. */
  noteWholeRead(documentId: string, lines: { noted: Array<[number, number]>; failed: Array<[number, number]> } | undefined): void {
    const known = this.wholeReads.get(documentId) ?? { noted: [], failed: [] };
    if (lines) {
      known.noted.push(...lines.noted);
      known.failed.push(...lines.failed);
    }
    this.wholeReads.set(documentId, known);
  }

  /**
   * Loads a document's text and derives its locator tables, once. A document whose text cannot be
   * had is kept in `unread`, whoever asked for it: a read that gave none or failed, and a text too
   * large to read. Before there is a reader, the document is kept for `read`.
   */
  load(id: string): Promise<void> {
    if (this.tables.has(id) || this.unread.has(id)) return Promise.resolve();
    let pending = this.loading.get(id);
    if (pending) return pending;
    const meta = this.metas.get(id);
    if (!meta) return Promise.resolve();
    const read = this.reader;
    if (!read) {
      this.wanted.add(id);
      return Promise.resolve();
    }
    if (meta.textBytes > LOCATOR_TEXT_BYTES) {
      this.unread.add(id);
      return Promise.resolve();
    }
    pending = read(id, this.options.signal)
      .then((text) => {
        if (typeof text === "string") this.derive(meta, text.split("\n"));
        else this.unread.add(id);
      })
      .catch(() => void this.unread.add(id));
    this.loading.set(id, pending);
    return pending;
  }

  /**
   * The words for a citation the answer needs, where it stood: its place in the file ("שורה 8
   * בגיליון לקוחות") when one locator is certain from what is in hand, else its lines ("שורה 8",
   * "lines 2–3"), in the answer's language, or the chat's when the answer has no words yet.
   */
  describe = (place: { ids: string[]; numbers: Array<{ from: number; to: number; form: "line" | "row" }>; hebrew: boolean; span?: [number, number] }): string | undefined => {
    const hebrew = place.hebrew || this.options.hebrew();
    const language = hebrew ? "he" : "en";
    const ids = place.ids.length > 0 ? place.ids : this.metas.size === 1 ? [...this.metas.keys()] : [];
    if (place.numbers.length === 0) return undefined;
    if (ids.length === 1) {
      // The claim is the line before the citation: what follows it is not written yet.
      const before = place.span ? this.raw.slice(this.raw.lastIndexOf("\n", place.span[0] - 1) + 1, place.span[0]) : "";
      const group = place.numbers.map((number) => ({ documentId: ids[0]!, ids, ...number }));
      const locators: SourceLocator[] = [];
      for (const citation of group) {
        const resolved = resolveCitation({ citation, claim: { before, after: "" }, group, tablesOf: (id) => this.tables.get(id), aggregates: this.aggregates, evidence: [...this.options.evidence], shownAsRows: this.options.shownAsRows, fieldLines: this.fieldLines });
        if (resolved === "pending" || resolved.status !== "resolved" || resolved.locators.length !== 1) {
          locators.length = 0;
          break;
        }
        locators.push(resolved.locators[0]!);
      }
      // A Markdown, text or HTML file's lines are its own: a section with no number reads better as its lines.
      const ownLines = ["markdown", "text", "html", "log", "json"].includes(this.metas.get(ids[0]!)?.format ?? "") && locators.every((one) => one.kind === "section" && !one.numbering);
      const words = locators.length === place.numbers.length && !ownLines ? joinedInWords(locators, language) : undefined;
      if (words) return words;
      // A workbook's lines are not its rows: no words that would read as rows.
      if (this.metas.get(ids[0]!)?.format === "xlsx") return undefined;
    }
    const many = place.numbers.length > 1 || place.numbers.some((number) => number.to !== number.from);
    const spans = place.numbers.map((number) => (number.to !== number.from ? `${number.from}\u2013${number.to}` : String(number.from)));
    const list = spans.length > 1 ? `${spans.slice(0, -1).join(", ")}${hebrew ? " ו-" : " and "}${spans.at(-1)}` : spans[0]!;
    return hebrew ? `${many ? "שורות" : "שורה"} ${list}` : `${many ? "lines" : "line"} ${list}`;
  };

  /** Text the model wrote, as it came (`modelText`). */
  pushRaw(delta: string): void {
    this.raw += delta;
  }

  /** Chips the hider placed: each removed or converted citation, at `at` in the shown text, becomes an anchor once its line ends. */
  addAnchors(chips: ReadonlyArray<{ entry: HiderEntry; at: number; label: number }>, requestId: string): void {
    for (const { entry, at, label } of chips) {
      if (entry.kind === "removed") this.removedSpans.push(entry.span);
      else {
        this.converted++;
        this.countOf(requestId).converted++;
      }
      this.waiting.push({ entry, requestId, at, label });
    }
  }

  /** Anchors whose line has ended in the raw text (or all, at `final`) are resolved and told. */
  settle(final = false, silent = false): void {
    while (this.waiting.length > 0) {
      const next = this.waiting[0]!;
      if (!final && (!this.raw.includes("\n", next.entry.span[1]) || next.at > this.options.shownLength())) return;
      if (!final && !this.ready(next)) return;
      this.waiting.shift();
      this.resolve(next, silent, final);
    }
  }

  /**
   * Whether every document an anchor may name has its tables, or cannot get them. A document whose
   * text nothing has asked for yet is read now: one that no round read, as in an answer from the
   * card alone. The anchor waits while a read is on its way, whoever began it. Once the read has
   * given no text (`unread`), the anchor waits no longer, and is resolved without it.
   */
  private ready(waiting: Waiting): boolean {
    let ready = true;
    for (const id of this.idsOf(waiting.entry)) {
      if (this.tables.has(id) || this.unread.has(id)) continue;
      void this.load(id);
      if (this.loading.has(id) && !this.unread.has(id)) ready = false;
    }
    return ready;
  }

  /** The documents a citation may be of: those named inside it, else those checkCitations' name rule gives, else the only one. */
  private idsOf(entry: HiderEntry): string[] {
    if (entry.ids?.length) return entry.ids;
    const found = this.attributed().find((one) => one.start >= entry.span[0] && one.end <= entry.span[1] && one.ids?.length);
    if (found?.ids) return found.ids;
    return this.metas.size === 1 ? [...this.metas.keys()] : [];
  }

  private attributedCache?: { length: number; list: ReturnType<typeof attributedCitations> };
  private attributed(): ReturnType<typeof attributedCitations> {
    if (this.attributedCache?.length !== this.raw.length) this.attributedCache = { length: this.raw.length, list: attributedCitations(this.raw, this.names, this.formats) };
    return this.attributedCache.list;
  }

  /** The documents of the anchors still waiting, to read before `run.finish`. */
  waitingDocuments(): string[] {
    const ids = new Set<string>();
    for (const waiting of this.waiting) for (const id of this.idsOf(waiting.entry)) if (!this.tables.has(id)) ids.add(id);
    return [...ids];
  }

  private resolve({ entry, requestId, at, label }: Waiting, silent: boolean, final: boolean): void {
    const ids = this.idsOf(entry);
    const claim = claimAround(this.raw, entry.span[0], entry.span[1], this.removedSpans.map(([rawStart, rawEnd]) => ({ rawStart, rawEnd })));
    // How each number was written ("Row 7": Excel's row 7), from the citations read in the span.
    const inSpan = this.attributed().filter((one) => one.start >= entry.span[0] && one.end <= entry.span[1]);
    const group = entry.numbers.map((number) => {
      const read = inSpan.find((one) => one.from === number.from && one.to === number.to);
      return { ...(ids.length === 1 ? { documentId: ids[0]! } : {}), ids, ...number, ...(read ? { written: this.raw.slice(read.start, read.end) } : {}) };
    });
    // A document whose text cannot be had, and at the end one whose text was not read in time, is
    // known by its metadata alone: the same chip whether the text streams or not.
    const tablesOf = (id: string) => this.tables.get(id) ?? ((final || this.unread.has(id)) && this.metas.has(id) ? deriveLocatorTables({ meta: this.metas.get(id)! }) : undefined);
    const keys: string[] = [];
    let status: CitationAnchor["status"] = "resolved";
    for (const citation of group) {
      const found = resolveCitation({ citation, claim, group, tablesOf, documents: [...this.metas.keys()], aggregates: this.aggregates, evidence: [...this.options.evidence], shownAsRows: this.options.shownAsRows, fieldLines: this.fieldLines });
      const resolved: ResolvedLocation = found === "pending" ? { ...(citation.documentId ? { documentId: citation.documentId } : {}), locators: [{ kind: "document" }], status: "unresolved", reason: "document_not_in_hand", basis: "none", shown: false } : found;
      const documentId = resolved.documentId;
      const key = `${documentId ?? "?"}:${citation.from}-${citation.to}${this.sheetKeyOf(documentId, citation.sheet)}`;
      keys.push(key);
      if (resolved.status === "ambiguous") status = "ambiguous";
      else if (resolved.status === "unresolved" && status === "resolved") status = "unresolved";
      if (this.sources.has(key)) continue;
      const meta = documentId ? this.metas.get(documentId) : undefined;
      const seen = this.seenOf(documentId, citation.from, citation.to, citation.form, resolved);
      const quote = documentId ? this.quoteFor(documentId, citation, resolved) : undefined;
      const source: CitedSource = {
        key,
        ...(documentId ? { documentId } : {}),
        ...(meta ? { name: meta.name, version: versionToken(meta), textVersion: meta.textVersion ?? 1 } : {}),
        from: citation.from,
        to: citation.to,
        form: citation.form,
        locators: resolved.locators,
        basis: resolved.basis,
        shown: seen === "shown",
        seen,
        reason: resolved.reason,
        ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
        ...(quote ? { quote: quote.text } : {}),
        // The hook changed what the model was sent of this file: the quote is cut from its copy, or there is none.
        ...(quote?.redacted || (!quote && documentId !== undefined && this.redactedDocuments.has(documentId)) ? { redacted: true as const } : {}),
      };
      this.sources.set(key, source);
    }
    if (status === "ambiguous") {
      this.ambiguous++;
      this.countOf(requestId).ambiguous++;
    }
    const anchor: CitationAnchor = { at, requestId, sources: keys, status, label, kind: entry.kind === "converted" ? "converted" : "removed" };
    this.anchors.push(anchor);
    if (!silent) this.options.onCitation?.(anchor, keys.map((key) => this.sources.get(key)!));
  }

  /**
   * How far the model was shown lines `from`-`to` of a document: by a tool that showed them, or a
   * file sent whole ("shown"); else by a whole-file read, whose notes cite them inside their part
   * ("noted"), whose part with them failed ("part_failed"), or whose notes do not ("not_noted").
   */
  private seenOf(documentId: string | undefined, from: number, to: number, form: "line" | "row", resolved?: ResolvedLocation): SourceSeen {
    if (!documentId) return "not_shown";
    const meta = this.metas.get(documentId);
    if (form === "line" && meta && to > meta.lines) return "past_end";
    let excelRow = false;
    if (form === "row" && meta?.format === "xlsx") {
      // A row of a workbook: shown when a line the model was sent starts with it, in the sheet its
      // locator names, as for its quote (F8 of 0.99.16's review).
      const locator = resolved?.locators.length === 1 ? resolved.locators[0]! : undefined;
      const sheetIndex = locator && (locator.kind === "row" || locator.kind === "sheet") ? locator.sheetIndex : undefined;
      const inSheet = (line: number) => sheetIndex === undefined || !this.lines.has(documentId) || !this.tables.has(documentId) || sameSheet(this.lineSheet(documentId, line), sheetIndex);
      for (const [line, sent] of this.sent.get(documentId) ?? []) if (rowNumberOf(sent.text) === from && inSheet(line)) return "shown";
      // Read as Excel's row of a sheet: the text lines the tools showed say nothing of it.
      if (sheetIndex !== undefined && locator!.kind === "row" && EXCEL_ROW_READING.test(resolved!.reason)) excelRow = true;
    }
    const ranges: Array<[number, number]> = [];
    for (const entry of this.options.evidence) {
      if (entry.documentId !== documentId) continue;
      if (entry.tool === "inline") return "shown";
      // A whole-file read's entry holds every line: what it noted is told apart below.
      if (entry.tool === TOOL_NAMES.analyze || excelRow) continue;
      for (const range of entry.lines ?? []) ranges.push([range[0], range[1]]);
    }
    if (covered(ranges, from, to)) return "shown";
    const read = this.wholeReads.get(documentId);
    if (!read) return "not_shown";
    if (covered(read.noted, from, to)) return "noted";
    if (read.failed.some(([start, end]) => from <= end && to >= start)) return "part_failed";
    return "not_noted";
  }

  /**
   * What a citation's key adds for the sheet written in it, when that is a sheet of the workbook
   * ("@Costs", by the workbook's own name of it): "(x, Sales, Row 2)" and "(x, Costs, Row 2)" are
   * two sources, and so are "(x L4)" and "(x, Sales, Row 4)" (F1 of 0.99.16's review). Nothing
   * otherwise, so that a key is `${documentId}:${from}-${to}` as before.
   */
  private sheetKeyOf(documentId: string | undefined, sheet: string | undefined): string {
    if (documentId === undefined || sheet === undefined) return "";
    const meta = this.metas.get(documentId);
    const names = meta?.format === "xlsx" ? sheetNamesOf(meta) : undefined;
    const index = names ? sheetIndexOf(names, sheet) : undefined;
    return index === undefined ? "" : `@${names![index - 1]}`;
  }

  /**
   * The quote of a citation: its text lines, or for a row of a workbook the line of that Excel row,
   * when the model was sent it (a "Row N" form, or a "שורה N" read as Excel's row).
   */
  private quoteFor(documentId: string, citation: { from: number; to: number; form: "line" | "row" }, resolved: ResolvedLocation): { text: string; redacted: boolean } | undefined {
    const format = this.metas.get(documentId)?.format;
    if (format !== "xlsx" || citation.form === "line") {
      // A row form outside a workbook names text lines. A workbook line read as a line, by its locator.
      const asRow = format === "xlsx" && resolved.locators.length === 1 && resolved.locators[0]!.kind === "row" && resolved.reason.startsWith("hebrew_row_cells_match_excel_row");
      if (!asRow) return this.quoteOf(documentId, citation.from, citation.to);
    }
    const locator = resolved.locators.length === 1 ? resolved.locators[0]! : undefined;
    if (!locator || locator.kind !== "row" || locator.toRow !== undefined) return undefined;
    // The sent line of that row, in its sheet when the locator names one.
    const lines = this.lines.get(documentId);
    for (const [line, sent] of this.sent.get(documentId) ?? []) {
      if (rowNumberOf(sent.text) !== locator.row) continue;
      if (lines && locator.sheetIndex !== undefined) {
        const tables = this.tables.get(documentId);
        if (tables && !sameSheet(this.lineSheet(documentId, line), locator.sheetIndex)) continue;
      }
      return this.quoteOf(documentId, line, line);
    }
    return undefined;
  }

  /** The sheet of a text line of a workbook, by the nearest "## Sheet N:" heading above it in the stored text. */
  private lineSheet(documentId: string, line: number): number | undefined {
    const lines = this.lines.get(documentId);
    if (!lines) return undefined;
    for (let index = line - 1; index >= 0; index--) {
      const match = SHEET_HEADING_START.exec(lines[index] ?? "");
      if (match) return Number(match[1]);
    }
    return undefined;
  }

  /** The cited lines as the model was sent them, for people: no "N| " and no "Row R: ", at most 300 characters. */
  private quoteOf(documentId: string, from: number, to: number): { text: string; redacted: boolean } | undefined {
    const lines = this.sent.get(documentId);
    if (!lines || to - from > 50) return undefined;
    const parts: string[] = [];
    let redacted = false;
    const rows = this.tables.get(documentId)?.basis === "text" ? this.tables.get(documentId)!.rowOfLine : undefined;
    for (let line = from; line <= to; line++) {
      const found = lines.get(line);
      if (!found) return undefined;
      // A line known by its place that says it is another row than the stored line there: none (fail closed).
      if (found.placed && rows) {
        const written = rowNumberOf(found.text);
        if (written !== undefined && rows.get(line)?.row !== written) return undefined;
      }
      redacted ||= found.redacted;
      // The first line without the library's "Row R: ": the quote stays a piece of what was sent.
      const text = (line === from ? found.text.replace(ROW_PREFIX, "") : found.text).trim();
      if (text) parts.push(text);
    }
    const text = parts.join(" ").replace(/\s+/g, " ").trim();
    if (!text) return undefined;
    // Cut at 300 characters, never inside a character, with no mark added: a quote is a piece of what was sent.
    const cut = text.length > QUOTE_CHARACTERS ? text.slice(0, QUOTE_CHARACTERS - (/[\ud800-\udbff]/.test(text[QUOTE_CHARACTERS - 1] ?? "") ? 1 : 0)) : text;
    return { text: cut, redacted };
  }

  /**
   * Every anchor still waiting is resolved: once the documents they need are read, within
   * `DEFERRED_MS`. The workbooks and CSVs that the talk of lines left in `shown`, the answer as it
   * was shown, is judged by are read with them when their text is not in hand, for `lineTalk`.
   */
  async finish(shown: string): Promise<void> {
    const ids = this.waitingDocuments();
    // Judged here with no file's text, to learn which files the judgement would read.
    lineTalkOf(shown, [...this.metas.values()], (file) => this.lines.has(file.id) || ids.includes(file.id) || ids.push(file.id));
    if (ids.length > 0 && !this.options.signal?.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, DEFERRED_MS)));
      try {
        await Promise.race([Promise.all(ids.map((id) => this.load(id))), timeout]);
      } finally {
        clearTimeout(timer);
      }
    }
    this.settle(true);
  }

  /** The talk of lines left in `shown`, with what the hider held. */
  lineTalk(shown: string, held: { characters: number; times: number }): LineTalk {
    const files: LineTalkFile[] = [...this.metas.values()].map((meta) => {
      const lines = this.lines.get(meta.id);
      return { id: meta.id, name: meta.name, format: meta.format, lines: meta.lines, wrappedLines: meta.wrappedLines, ...(lines ? { lineAt: (line: number) => lines[line - 1] } : {}) };
    });
    return { ...lineTalkOf(shown, files), kept: { count: this.converted }, held, ambiguous: { count: this.ambiguous } };
  }

  private countOf(requestId: string): { converted: number; ambiguous: number } {
    let counted = this.countedBy.get(requestId);
    if (!counted) this.countedBy.set(requestId, (counted = { converted: 0, ambiguous: 0 }));
    return counted;
  }

  /**
   * The text of one request was taken back (a remark under `remarks: "hide"`: `discardText` with
   * `keepChars`, 0.99.17): its anchors, told or still waiting, are
   * dropped, with the sources no other anchor opens, and the raw text goes back to `rawLength`, the
   * length it had when the request began. Every anchor of the request sits at or past `keepChars`;
   * those of earlier requests stay.
   */
  dropRequest(requestId: string, rawLength: number): void {
    const counted = this.countedBy.get(requestId);
    if (counted) {
      this.converted -= counted.converted;
      this.ambiguous -= counted.ambiguous;
      this.countedBy.delete(requestId);
    }
    const kept = this.anchors.filter((anchor) => anchor.requestId !== requestId);
    this.anchors.splice(0, this.anchors.length, ...kept);
    const waiting = this.waiting.filter((one) => one.requestId !== requestId);
    this.waiting.splice(0, this.waiting.length, ...waiting);
    const spans = this.removedSpans.filter(([start]) => start < rawLength);
    this.removedSpans.splice(0, this.removedSpans.length, ...spans);
    const opened = new Set(kept.flatMap((anchor) => anchor.sources));
    for (const key of [...this.sources.keys()]) if (!opened.has(key)) this.sources.delete(key);
    this.raw = this.raw.slice(0, rawLength);
    // Read again: the raw text may grow back to the same length with other words.
    this.attributedCache = undefined;
  }

  /** Every anchor and source dropped: the text they were in was taken back (`discardText`). */
  clear(): void {
    this.anchors.length = 0;
    this.sources.clear();
    this.waiting.length = 0;
  }
}

/** Whether `ranges` hold every line from `from` to `to`. */
function covered(ranges: ReadonlyArray<readonly [number, number]>, from: number, to: number): boolean {
  const sorted = [...ranges].sort((one, other) => one[0] - other[0]);
  let next = from;
  for (const [start, end] of sorted) {
    if (start > next) break;
    if (end >= next) next = end + 1;
    if (next > to) return true;
  }
  return next > to;
}

/** Locators of one kind, and one sheet, in words: "שורות 6 ו-8 בגיליון לקוחות", "pages 3 and 5"; one locator as `locatorInWords` says it. */
function joinedInWords(locators: readonly SourceLocator[], language: "he" | "en"): string | undefined {
  const first = locators[0]!;
  if (locators.length === 1) return locatorInWords(first, language);
  const hebrew = language === "he";
  const numberOf = (locator: SourceLocator): string | undefined => {
    switch (locator.kind) {
      case "row": return locator.toRow === undefined ? String(locator.row) : undefined;
      case "page": return locator.toPage === undefined ? String(locator.page) : undefined;
      case "slide": return locator.toSlide === undefined ? String(locator.slide) : undefined;
      case "line": return locator.line !== undefined && locator.toLine === undefined ? String(locator.line) : undefined;
      case "section": return locator.numbering;
      default: return undefined;
    }
  };
  const sheetOf = (locator: SourceLocator) => (locator.kind === "row" ? locator.sheet ?? locator.sheetIndex : undefined);
  if (!locators.every((one) => one.kind === first.kind && sheetOf(one) === sheetOf(first))) return undefined;
  const numbers = locators.map(numberOf);
  if (numbers.some((one) => one === undefined)) return undefined;
  const nouns: Record<string, [string, string]> = { row: ["שורות", "rows"], page: ["עמודים", "pages"], slide: ["שקופיות", "slides"], line: ["שורות", "lines"], section: ["סעיפים", "clauses"] };
  const noun = nouns[first.kind];
  if (!noun) return undefined;
  const list = `${numbers.slice(0, -1).join(", ")}${hebrew ? " ו-" : " and "}${numbers.at(-1)}`;
  const sheet = sheetOf(first);
  const words = `${hebrew ? noun[0] : noun[1]} ${list}`;
  return sheet === undefined ? words : hebrew ? `${words} בגיליון ${sheet}` : `${words} of sheet ${sheet}`;
}

const sameSheet = (found: number | undefined, wanted: number) => found === undefined || found === wanted;
/** The reasons of a workbook row read as Excel's row (not as a text line). */
const EXCEL_ROW_READING = /(?:^|\+)(?:row_in_written_sheet|english_row_is_excel_row|english_row_sheet_by_cells|hebrew_row_cells_match_excel_row)$/;
