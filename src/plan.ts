import { partialCardLine, partialFrameNote } from "./partial-read.js";
import { pageList } from "./quality.js";
import type { TimeSlicer } from "./pause.js";
import { numberLines } from "./search.js";
import { plural, sliceWhole, wellFormed } from "./text.js";
import { profileLines } from "./table-profile.js";
import type { Budget, DocumentFormat, DocumentMeta, DocumentPlan, LogProfile, OutlineEntry, PreparedContext, TableProfile, ToolName } from "./types.js";
import { ALL_UNITS_ON, type Units } from "./units.js";
import { piecesOf, presentWorkbookLines, showsRows } from "./workbook-view.js";

/** Formats whose documents may hold a table that `aggregate_table` reads. */
export const TABLE_FORMATS: ReadonlySet<DocumentFormat> = new Set<DocumentFormat>(["csv", "xlsx", "docx", "pptx", "pdf", "html", "markdown"]);

/** Bytes kept free for document cards, the tool declarations, and JSON framing. */
export const REQUEST_BYTES_MARGIN = 256 * 1024;
const CARD_HEAD_LINES = 25;
const CARD_OUTLINE_ENTRIES = 40;

/** The first lines and outline entries a card shows at most (u9, E4, since 0.99.17). */
export type CardCaps = { head: number; outline: number };
/** A card as it always was, then the two shorter steps a plan takes when the cards do not fit (u9, E4). */
export const CARD_STEPS: readonly CardCaps[] = [{ head: CARD_HEAD_LINES, outline: CARD_OUTLINE_ENTRIES }, { head: 10, outline: 10 }, { head: 5, outline: 0 }];

/**
 * How planning places documents besides their size (`planDocuments`). New in 0.10.0: without it,
 * the plan is that of 0.9.
 */
export type PlanOptions = {
  /** Count each document at its size with its lines numbered (`numberedSize`), as it is then sent. */
  numbered?: boolean;
  /**
   * The IDs of documents to place first, in this order, each while it fits. One that does not fit
   * is searched, and leaves its room to the others. `prepare` does not pass it.
   */
  pinned?: readonly string[];
  /** The IDs of documents that stay searched, whatever their size. `prepare` does not pass it. */
  cards?: readonly string[];
  /**
   * The size of each document's card, as rendered (`renderCard`). With it, the cards count against
   * the room of the request with the documents sent whole: a document becomes a card only for room
   * the move frees, so one whose card is no smaller than its text stays whole (within
   * `budget.inlineTokens`), a pinned one included. Without it, as in 0.9, the cards are not counted.
   * `prepare` does not pass it.
   */
  cardSizes?: ReadonlyMap<string, Size>;
  /**
   * The size of the text of documents sent whole as it was read and rendered (with 200 bytes for
   * its frame): a document is counted at the larger of this and its estimate (`inlineSize`).
   * `prepare` gives it for numbered text, which the estimate from metadata can count short.
   */
  measured?: ReadonlyMap<string, Size>;
};

type Size = { tokens: number; bytes: number };

const NO_SIZE: Size = { tokens: 0, bytes: 0 };

/**
 * Decides which documents go into the prompt in full and which the model reaches through
 * tools. Smaller documents are inlined first, so as many as possible are read in full. Since
 * 0.10.0, `options` can count them with their lines numbered or at their measured size, place some
 * first or keep some searched, and count the cards (`PlanOptions`). Both lists are in order of
 * size, smallest first, as before.
 */
export function planDocuments(
  documents: DocumentMeta[],
  budget: Budget,
  base: { tokens: number; bytes: number },
  options: PlanOptions = {},
): DocumentPlan {
  const contextRoom = budget.contextTokens - budget.reservedTokens - base.tokens;
  const tokenRoom = Math.min(budget.inlineTokens, contextRoom);
  const byteRoom = budget.maxRequestBytes - REQUEST_BYTES_MARGIN - base.bytes;
  const sorted = [...documents].sort((left, right) => left.estimatedTokens - right.estimatedTokens);
  const pinned = new Set(options.pinned ?? []);
  const cards = new Set((options.cards ?? []).filter((id) => !pinned.has(id)));
  const numbered = options.numbered === true;
  const cardSizes = options.cardSizes;
  const inline = new Set<string>();
  let tokens = 0;
  let bytes = 0;
  // With the cards counted: what the documents take of the request. A document not placed yet
  // counts at the smaller of its text and its card, and a card of an earlier question at its card.
  const used = { ...NO_SIZE };
  const sizeOf = (meta: DocumentMeta) => inlineSize(meta, numbered, options.measured?.get(meta.id));
  const lower = (meta: DocumentMeta) => {
    const size = sizeOf(meta);
    const card = cardSizes?.get(meta.id) ?? NO_SIZE;
    return { tokens: Math.min(size.tokens, card.tokens), bytes: Math.min(size.bytes, card.bytes) };
  };
  if (cardSizes) {
    for (const meta of documents) {
      const counted = cards.has(meta.id) ? cardSizes.get(meta.id) ?? NO_SIZE : lower(meta);
      used.tokens += counted.tokens;
      used.bytes += counted.bytes;
    }
  }
  const place = (meta: DocumentMeta) => {
    const size = sizeOf(meta);
    if (!cardSizes) {
      if (tokens + size.tokens <= tokenRoom && bytes + size.bytes <= byteRoom) {
        inline.add(meta.id);
        tokens += size.tokens;
        bytes += size.bytes;
      }
      return;
    }
    const card = cardSizes.get(meta.id) ?? NO_SIZE;
    const low = lower(meta);
    // A move to the cards that frees no room is not made.
    const whole = tokens + size.tokens <= budget.inlineTokens
      && (size.tokens <= card.tokens || used.tokens - low.tokens + size.tokens <= contextRoom)
      && (size.bytes <= card.bytes || used.bytes - low.bytes + size.bytes <= byteRoom);
    const taken = whole ? size : card;
    used.tokens += taken.tokens - low.tokens;
    used.bytes += taken.bytes - low.bytes;
    if (whole) {
      inline.add(meta.id);
      tokens += size.tokens;
      bytes += size.bytes;
    }
  };
  const byId = new Map(documents.map((meta) => [meta.id, meta]));
  for (const id of pinned) {
    const meta = byId.get(id);
    if (meta) place(meta);
  }
  for (const meta of sorted) if (!pinned.has(meta.id) && !cards.has(meta.id)) place(meta);
  return {
    inline: sorted.filter((meta) => inline.has(meta.id)),
    searchable: sorted.filter((meta) => !inline.has(meta.id)),
    inlineTokens: tokens,
    inlineBytes: bytes,
  };
}

/**
 * What a document sent whole takes of the request, as planning counts it: its tokens, and its
 * bytes with 200 for its frame. `numbered` counts its line numbers too (`numberedSize`), rounded up.
 * `measured` is the size of its text as rendered, when it is known: the larger of the two counts.
 */
export function inlineSize(meta: DocumentMeta, numbered: boolean, measured?: Size): Size {
  let size: Size;
  if (numbered) {
    const counted = numberedSize(meta);
    size = { tokens: Math.ceil(counted.tokens), bytes: Math.ceil(counted.bytes) + 200 };
  } else {
    size = { tokens: meta.estimatedTokens, bytes: (meta.jsonBytes ?? Math.ceil(meta.textBytes * 1.08)) + 200 };
  }
  return measured ? { tokens: Math.max(size.tokens, measured.tokens), bytes: Math.max(size.bytes, measured.bytes) } : size;
}

/** The digits of the numbers 1 to `count`, written out: what the line numbers of a text take. */
function digitsUpTo(count: number): number {
  let digits = 0;
  for (let width = 1, first = 1; first <= count; width++, first *= 10) digits += (Math.min(count, first * 10 - 1) - first + 1) * width;
  return digits;
}

/**
 * The size of a document's text with its lines numbered (`12345| `), as the tools show it and as
 * `numberInline` sends it, from its metadata alone: about 1.2 tokens a digit and one for the bar,
 * and half a token more for each line's estimate, which is rounded up; in bytes, the digits and
 * four more a line. About 8% to 16% more tokens than the text alone: 15.5% for a CSV of short
 * rows, 9.4% for a service log, 8.4% for Hebrew prose. It can count short: a line that starts with
 * 16 spaces costs about 2 tokens more with its number (the bar, the space, and a token for the run
 * of 17 spaces). So `prepare` measures the numbered text it reads, and plans again when it is
 * larger (`PlanOptions.measured`). New in 0.10.0.
 */
export function numberedSize(meta: Pick<DocumentMeta, "estimatedTokens" | "lines" | "textBytes" | "jsonBytes">): { tokens: number; bytes: number } {
  const lines = Math.max(1, meta.lines);
  const digits = digitsUpTo(lines);
  return {
    tokens: meta.estimatedTokens + 1.2 * digits + 1.5 * lines,
    bytes: (meta.jsonBytes ?? meta.textBytes * 1.08) + digits + 4 * lines,
  };
}

/**
 * About how many parts a whole-document read of a document takes, from its metadata alone:
 * counting them exactly means reading the whole text. In the prompt every line carries its number
 * (`numberedSize`). A part ends at the end of a line, so it is short of full by half a line on
 * average. On logs, prose, tables and blank-heavy text this lands within a few percent of the count.
 */
export function estimateParts(meta: Pick<DocumentMeta, "estimatedTokens" | "lines" | "textBytes" | "jsonBytes">, budget: Budget): number {
  const lines = Math.max(1, meta.lines);
  const { tokens, bytes } = numberedSize(meta);
  const room = (limit: number, size: number) => Math.max(1, limit - size / lines / 2);
  const maxBytes = Math.floor(budget.maxRequestBytes * 0.8);
  return Math.max(1, Math.ceil(Math.max(tokens / room(budget.mapChunkTokens, tokens), bytes / room(maxBytes, bytes))));
}

/**
 * Whether a whole-document read of a document is within `maxMapChunks`, as far as its metadata
 * tells. The estimate runs a few percent high, so a file just over the limit by it is let through:
 * the read counts its parts, and refuses with the reason if they are too many after all.
 */
export function canBeReadWhole(meta: Pick<DocumentMeta, "estimatedTokens" | "lines" | "textBytes" | "jsonBytes">, budget: Budget): boolean {
  const parts = estimateParts(meta, budget);
  // Metadata that does not say (a record of a document that an application kept in part): not refused here.
  return !Number.isFinite(parts) || parts <= budget.maxMapChunks * 1.05;
}

/**
 * A count of tokens as a card shows it: "9,999", "10K", "1.0M". A count that rounds to 1,000K is
 * written in millions (since 0.10.0: "1000K" before).
 */
export function formatCount(value: number): string {
  if (value >= 1_000_000 || Math.round(value / 1_000) >= 1_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1_000)}K`;
  return value.toLocaleString("en-US");
}

/**
 * A size in bytes: "512 B", "12 KB", "1.5 MB". A size that rounds to 1,024 KB is written in MB
 * (since 0.10.0: "1024 KB" before).
 */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 || Math.round(bytes / 1024) >= 1024) return `${Number((bytes / 1024 / 1024).toFixed(1))} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** "L12 Title" lines, indented relative to the shallowest heading. */
export function outlineLines(outline: OutlineEntry[]): string[] {
  let top = Number.POSITIVE_INFINITY;
  for (const entry of outline) if (entry.level < top) top = entry.level;
  return outline.map((entry) => `L${entry.line} ${"  ".repeat(entry.level - top)}${entry.title}`);
}

/** `outlineLines` without the line numbers: a workbook's sheets, with u2 on ("Sheet 2: Sales"; decision 64). New in 0.99.16. */
export const outlineTitles = (outline: OutlineEntry[]): string[] => outlineLines(outline).map((line) => line.replace(/^L\d+ /, ""));

/**
 * What the model is told of a text file that was not valid UTF-8, or nothing: in which encoding
 * it was read, so that it can say so when letters look wrong, or why it shows U+FFFD.
 */
function readingNote(meta: DocumentMeta, short: boolean): string | undefined {
  const count = meta.replacedCharacters ?? 0;
  const characters = `${count.toLocaleString("en-US")} ${count === 1 ? "character" : "characters"}`;
  const were = count === 1 ? "was" : "were";
  const show = count === 1 ? "shows" : "show";
  if (meta.encoding) {
    if (short) return `read as ${meta.encoding}${count ? `, ${characters} not valid in it, shown as �` : ""}`;
    const read = `This file is not in UTF-8. Its text was read as ${meta.encoding}: if its letters look wrong, ask the user to save it as UTF-8.`;
    // Bytes further on that the encoding does not have.
    return count ? `${read} ${characters} of it ${were} not valid in ${meta.encoding}, and ${show} as �.` : read;
  }
  if (!count) return undefined;
  return short ? `${characters} not valid UTF-8, shown as �` : `${characters} of this file ${were} not valid UTF-8, and ${show} as �.`;
}

/**
 * Eight hex digits made from a document ID. The ID is made at random when the file is stored, so
 * the file's own text cannot know them, and they are the same in every request: a provider's
 * prompt cache still reuses the file.
 */
export function frameMark(id: string): string {
  // FNV-1a, 32 bits.
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index++) hash = Math.imul(hash ^ id.charCodeAt(index), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * A file sent whole, between two frame lines. Both carry a mark the file's text cannot hold, and
 * the first one says that only the line with the mark ends the file: a line of the file such as
 * "--- End attached file: report.txt ---", in whatever letters, cannot end it early and start a
 * fake one. The uploader chooses the name with the text, so the mark comes before the name, the
 * name is quoted, and the last line holds the mark alone: a name cannot name a mark of its own.
 *
 * `withId` puts the document_id in the first line, for a file the tools read too (a table whose
 * rows they count, `PrepareOptions.inlineTables: "tools"`): the tools take it, and a file sent whole
 * has no card to give it. New in 0.10.0; without it, the frame of 0.9. `units` are the question's
 * prompt units (src/units.ts, 0.99.16): with u2, a workbook's frame counts its sheets, not its
 * lines (decision 64).
 */
export function renderInline(meta: DocumentMeta, text: string, withId = false, units: Units = ALL_UNITS_ON): string {
  const mark = frameMark(meta.id);
  // A workbook read in part says so in its frame too (TXT-6, since 0.99.15).
  const note = [readingNote(meta, true), partialFrameNote(meta)].filter(Boolean).join(", ");
  const size = showsRows(meta, units) ? sheetCount(meta) : `${meta.lines.toLocaleString("en-US")} ${plural(meta.lines, "line")}`;
  return `--- Attached file [mark ${mark}]: ${JSON.stringify(meta.name)} (${meta.format}${size ? `, ${size}` : ""}${note ? `, ${note}` : ""}${withId ? `; document_id ${meta.id}` : ""}; it ends only at the line with mark ${mark}) ---\n${text}\n--- End attached file [mark ${mark}] ---`;
}

/**
 * A text with its lines numbered as the tools number them ("12| text", by `numberLines`): a line
 * ends at "\n", and a newline at the very end does not start another line. What `numberInline`
 * puts between the frame lines of a file sent whole. New in 0.10.0.
 */
export function numberedText(text: string): string {
  if (text.length === 0) return "";
  return numberLines((text.endsWith("\n") ? text.slice(0, -1) : text).split("\n"), 1);
}

/**
 * The text of a file sent whole as `numberInline` gives it: numbered (`numberedText`), or for a
 * workbook with u2 on, its stored lines without "N|", a piece of a split row marked by its row
 * (decision 57). New in 0.99.16.
 */
export function inlineText(meta: DocumentMeta, text: string, units: Units = ALL_UNITS_ON): string {
  if (!showsRows(meta, units)) return numberedText(text);
  if (text.length === 0) return "";
  return presentWorkbookLines((text.endsWith("\n") ? text.slice(0, -1) : text).split("\n"), 1, piecesOf(meta)).join("\n");
}

/** "2 sheets": a workbook's sheets (`DocumentMeta.pages`), or "" when they are not known. */
const sheetCount = (meta: DocumentMeta): string => (typeof meta.pages === "number" && meta.pages >= 1 ? `${meta.pages.toLocaleString("en-US")} ${plural(meta.pages, "sheet")}` : "");

/** A Markdown separator row, `| --- | :---: |`, as `aggregate_table` skips it. */
const SEPARATOR_ROW = /^\|(?:\s*:?-{3,}:?\s*\|)+\s*$/;

/**
 * Whether a text has a `| cell | cell |` table of at least `rows` rows, by the rule
 * `aggregate_table` reads tables with: a run of lines that start and end with "|", which any other
 * line ends, not counting the separator rows of Markdown. Rows of different tables are not added up:
 * three one-cell lines in three paragraphs are three tables of one row. It stops at the row that
 * makes the count.
 */
export function hasPipeRows(text: string, rows = 3): boolean {
  let count = 0;
  for (let start = 0; start < text.length;) {
    const end = text.indexOf("\n", start);
    const line = text.slice(start, end === -1 ? text.length : end).trim();
    if (!(line.length > 1 && line.startsWith("|") && line.endsWith("|"))) count = 0;
    else if (!SEPARATOR_ROW.test(line) && ++count >= rows) return true;
    if (end === -1) break;
    start = end + 1;
  }
  return false;
}

/** How many `| cell |` rows of one table make a document sent whole one whose tables the tools count (`toolable`). */
export const TOOLABLE_PIPE_ROWS = 3;

/**
 * Whether the tools can count the tables of a document sent whole (`PrepareOptions.inlineTables:
 * "tools"`): a CSV or a workbook always; a document of another format that `aggregate_table` reads
 * when its text has a `| cell |` table of at least `TOOLABLE_PIPE_ROWS` rows. New in 0.10.0.
 */
export function isToolable(format: DocumentFormat, text: string): boolean {
  if (format === "csv" || format === "xlsx") return true;
  return TABLE_FORMATS.has(format) && hasPipeRows(text, TOOLABLE_PIPE_ROWS);
}

/**
 * `isToolable` over the lines of a text, a slice of time at a time: what ingest stores as
 * `DocumentMeta.hasTable` (decision 78). The same rule as `hasPipeRows`, line by line. New in 0.99.16.
 */
export async function hasTableInSlices(lines: readonly string[], format: DocumentFormat, slicer: TimeSlicer): Promise<boolean> {
  if (format === "csv" || format === "xlsx") return true;
  if (!TABLE_FORMATS.has(format)) return false;
  let count = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (!(line.length > 1 && line.startsWith("|") && line.endsWith("|"))) count = 0;
    else if (!SEPARATOR_ROW.test(line) && ++count >= TOOLABLE_PIPE_ROWS) return true;
    if ((index & 4095) === 4095) await slicer.maybePause();
  }
  return false;
}

/**
 * Whether a document holds a table `aggregate_table` reads (decision 78): `hasTable`, stored at
 * ingest since 0.99.16; for a document stored before, its format (`TABLE_FORMATS`), as in 0.99.15.
 */
export function holdsTable(meta: Pick<DocumentMeta, "format" | "hasTable">): boolean {
  return typeof meta.hasTable === "boolean" ? meta.hasTable : TABLE_FORMATS.has(meta.format);
}

/**
 * Whether `aggregate_table` is offered for `meta`: by `holdsTable` with u7 on (decision 56, as
 * taken in 0.99.16), by its format with u7 off (0.99.15).
 */
export function offersAggregate(meta: DocumentMeta, units: Units = ALL_UNITS_ON): boolean {
  return units.u7 ? holdsTable(meta) : TABLE_FORMATS.has(meta.format);
}

/** How many lines of a file its card shows. */
export const CARD_LINES = CARD_HEAD_LINES;

/**
 * What a card says of a whole-document read: that it can have one ("offered"), that the file is
 * too large for one ("too_large"), or nothing, when the tools have none ("not_offered").
 */
export type WholeRead = "offered" | "too_large" | "not_offered";

/** The line of a card that says how to read the file. */
const HOW_TO_READ: Record<WholeRead, string> = {
  offered: "This file is NOT in your context. Use the document tools to search it, read line ranges, or analyze all of it.",
  too_large: "This file is NOT in your context. Use the document tools to search it and to read line ranges. It is too large to be analyzed whole.",
  not_offered: "This file is NOT in your context. Use the document tools to search it and to read line ranges.",
};

/** `HOW_TO_READ` on a workbook's card, with u2 on: its rows, not line ranges (decision 59). New in 0.99.16. */
const HOW_TO_READ_ROWS: Record<WholeRead, string> = {
  offered: "This file is NOT in your context. Use the document tools to search it, read the rows of a sheet, or analyze all of it.",
  too_large: "This file is NOT in your context. Use the document tools to search it and to read the rows of a sheet. It is too large to be analyzed whole.",
  not_offered: "This file is NOT in your context. Use the document tools to search it and to read the rows of a sheet.",
};

/**
 * The parts of a card that hold text of the document: its first `CARD_LINES` lines as the card
 * shows them (`head`, numbered), its outline, and the profiles of a log and of its tables. A card
 * is written from them (`renderCard`) and from the metadata for the rest, so that what a hook
 * returns for them can take their place (CARD-HOOK, decision 79). New in 0.99.16.
 */
export type CardParts = {
  head: string;
  outline: OutlineEntry[];
  logProfile?: LogProfile;
  tableProfile?: TableProfile;
  /** The outline's lines as a card hook returned them, in place of those written from `outline`, which still gives the count (CARD-HOOK). */
  outlineShown?: string[];
  /** Why a card hook let the card show none of its parts (`{ reject }`): said in their place (CARD-HOOK). */
  withheld?: string;
};

/** Characters of a line of a card's first lines, at most. */
export const CARD_HEAD_CHARACTERS = 300;

/**
 * The lines of a card's outline, as it shows them (without their indent): the first
 * `CARD_OUTLINE_ENTRIES` headings. A card hook is given these (CARD-HOOK). New in 0.99.16.
 */
export function cardOutlineLines(outline: OutlineEntry[], meta: DocumentMeta, units: Units = ALL_UNITS_ON): string[] {
  // A workbook with u2: no line numbers (decision 64).
  return (showsRows(meta, units) ? outlineTitles : outlineLines)(outline.slice(0, CARD_OUTLINE_ENTRIES));
}

/**
 * The first and last lines of a card. With u6 (SEC-FRAME-CARDS, decision 80), those of a file sent
 * whole (`renderInline`): the mark of the document, the name quoted, and only the line with the mark
 * ends the card, so a line of its first lines cannot end it early. Without u6, those of 0.99.15.
 */
export function cardFrame(meta: Pick<DocumentMeta, "id" | "name">, units: Units = ALL_UNITS_ON): { first: string; last: string } {
  if (!units.u6) return { first: `--- Large attached file: ${meta.name} ---`, last: `--- End large attached file: ${meta.name} ---` };
  const mark = frameMark(meta.id);
  return { first: `--- Large attached file [mark ${mark}]: ${JSON.stringify(meta.name)} (it ends only at the line with mark ${mark}) ---`, last: `--- End large attached file [mark ${mark}] ---` };
}

/**
 * The parts of the card of `meta` whose first lines are `lines` (`CARD_LINES` of them, from line 1).
 * `units`: the question's prompt units; with u2, a workbook's head is shown without "N|"
 * (decision 57). New in 0.99.16.
 */
export function cardParts(meta: DocumentMeta, lines: string[], units: Units = ALL_UNITS_ON): CardParts {
  return {
    head: showsRows(meta, units) ? presentWorkbookLines(lines, 1, piecesOf(meta)).join("\n") : numberLines(lines, 1),
    outline: meta.outline,
    ...(meta.logProfile ? { logProfile: meta.logProfile } : {}),
    ...(meta.tableProfile ? { tableProfile: meta.tableProfile } : {}),
  };
}

/**
 * A compact stand-in for a document that is too large for the prompt. `parts` are its first
 * lines, outline and profiles (`cardParts`; since 0.99.16, in place of the numbered first lines
 * alone). `viewable` adds a line saying that its pages can be looked at with `view_pages`.
 * `wholeRead` says whether the card offers a whole-document read. `units`: the question's prompt
 * units (src/units.ts); with u2, a workbook's card counts its sheets and no lines, reads its rows,
 * and has no line numbers in its outline (decisions 59, 64); u6 marks its frame (`cardFrame`).
 */
export function renderCard(meta: DocumentMeta, parts: CardParts, viewable = false, wholeRead: WholeRead = "offered", units: Units = ALL_UNITS_ON, caps: CardCaps = CARD_STEPS[0]!): string {
  const note = readingNote(meta, false);
  const rows = showsRows(meta, units);
  const size = rows
    ? (sheetCount(meta) ? ` · ${sheetCount(meta)}` : "")
    : ` · ${meta.lines.toLocaleString("en-US")} ${plural(meta.lines, "line")}${meta.pages ? ` · ${meta.pages} ${plural(meta.pages, "page")}` : ""}`;
  const out = [
    cardFrame(meta, units).first,
    `document_id: ${meta.id}`,
    `${meta.format} · ${formatBytes(meta.bytes)}${size} · about ${formatCount(meta.estimatedTokens)} tokens`,
    (rows ? HOW_TO_READ_ROWS : HOW_TO_READ)[wholeRead],
    ...(viewable ? ["Its text cannot show pictures. To see a picture, a chart or the layout of a page, look at the page with view_pages."] : []),
    ...(note ? [note] : []),
    ...qualityLines(meta, viewable),
  ];
  const profile = parts.logProfile;
  if (profile) {
    const levels = Object.entries(profile.levels).map(([level, count]) => `${level} ${count.toLocaleString("en-US")}`).join(", ");
    if (levels) out.push(`Log levels: ${levels}`);
    if (profile.firstTimestamp) out.push(`Time range: ${profile.firstTimestamp} → ${profile.lastTimestamp ?? profile.firstTimestamp}`);
    if (profile.topIssues.length) {
      out.push("Most frequent problems (count, first line):");
      // 0.5.0 stored some templates cut inside an emoji: half of a character is not sent.
      for (const issue of profile.topIssues.slice(0, 8)) out.push(`  [${issue.level} ×${issue.count}, L${issue.firstLine}] ${wellFormed(issue.template)}`);
    }
  }
  // The outline as a card hook returned it, else from the headings (CARD-HOOK, since 0.99.16).
  // A shorter card (u9, E4) shows fewer of them: those a card hook returned, cut, never more.
  const outline = (parts.outlineShown ?? cardOutlineLines(parts.outline, meta, units)).slice(0, caps.outline);
  if (outline.length) {
    out.push(`Outline (${outline.length} of ${parts.outline.length} headings):`);
    out.push(...outline.map((line) => `  ${line}`));
  }
  // The tables of a CSV file or a workbook, profiled at upload (S10, since 0.99.15).
  out.push(...profileLines(parts.tableProfile));
  // A card hook that refused the parts says why in their place; one that dropped the first lines leaves them out.
  if (parts.withheld !== undefined) out.push(`The first lines, outline and profiles of this file are not shown: ${parts.withheld}`);
  else if (parts.head !== "") out.push(`First lines:`, parts.head.split("\n").slice(0, caps.head).map((line) => `  ${sliceWhole(line, CARD_HEAD_CHARACTERS)}`).join("\n"));
  out.push(cardFrame(meta, units).last);
  return out.join("\n");
}

/** What the card says of the quality of a document's text (see `measureQuality`). */
function qualityLines(meta: DocumentMeta, viewable: boolean): string[] {
  const out: string[] = [];
  const look = viewable ? " Look at them with view_pages." : "";
  if (meta.pagesWithoutText?.length) out.push(`Pages without text (scans, photos or charts, whose content is not in the text): ${pageList(meta.pagesWithoutText)}.${look}`);
  if (meta.garbledPages?.length) out.push(`Pages whose text looks garbled, not to be relied on: ${pageList(meta.garbledPages)}.${look}`);
  if (meta.scripts?.length) out.push(`Written in: ${meta.scripts.map((share) => `${share.script} ${share.percent}%`).join(", ")}. Search in the language of the text.`);
  // A workbook read in part: the card's promise that aggregate_table reads every row does not hold
  // for the rows not read (TXT-6, since 0.99.15).
  const partial = partialCardLine(meta);
  if (partial) out.push(partial);
  return out;
}

/** What the tool guide (`documentToolsInstruction`) says of each tool. */
const SEARCH_LINES = [
  "- search_document finds lines (exact or regex) or the most relevant passages (keywords).",
  "- To count or list what can be matched as text (a word, an ID, an error code, a log level, a pattern), use search_document in exact or regex mode: its total_matching_lines is exact.",
  "- To count per group (per hour or day, per error code or ID with a regex group, per message shape), pass group_by: one call gives every count. For more matches than a result shows, search again from its next_from_line, or with order \"last\" for the last ones.",
  "- Search for the bare form of a word: a search matches inside longer words, so \"timeout\" also finds \"timeouts\", and a Hebrew word without its prefix letters (חוזה, not בחוזה) finds every form of it.",
];
const AGGREGATE_LINE = "- To add up, average, count or group the rows of a table (a CSV, an Excel sheet, a | cell | table), use aggregate_table: it reads every row it has, and its numbers are exact. Do not add numbers up from rows you read.";
const READ_LINE = "- read_document reads a line range. Read around search hits before you rely on them.";
/** `READ_LINE` when a workbook is searched, with u2 on (decision 59). New in 0.99.16. */
const READ_ROWS_LINE = "- read_document reads a line range, or the rows of a workbook's sheet (sheet, start_row). Read around search hits before you rely on them.";
const OVERVIEW_LINE = "- get_document_overview returns the outline, log profile, and the start and end of a file.";
const ANALYZE_LINE = "- analyze_whole_document reads the entire file in parts. Use it only when the task needs all of the file and cannot be done by matching text: a full summary, a timeline, or items that must be judged by meaning. It is slow and costly, and it can miss items of a long list.";
const EVIDENCE_LINE = "Base your answer on text you actually read. Cite line numbers like (app.log L1203). If the tools did not find something, say so rather than guessing.";
// u1 (0.99.16, decisions 66-67): the same line for a question whose files are all workbooks, and for
// one with workbooks and other files. A question with no workbook keeps EVIDENCE_LINE.
const EVIDENCE_LINE_ROWS = "Base your answer on text you actually read. Cite the Row number shown, like (sales.xlsx, Sales, Row 8). If the tools did not find something, say so rather than guessing.";
const EVIDENCE_LINE_MIXED = "Base your answer on text you actually read. Cite line numbers like (app.log L1203), and a spreadsheet row by the Row number shown, like (sales.xlsx, Sales, Row 8). If the tools did not find something, say so rather than guessing.";

/**
 * How a question's files are cited (u1, since 0.99.16): "lines" when none is a workbook, "rows" when
 * all are, "mixed" otherwise. `files` are those searched and those sent whole.
 */
export function citationForm(files: readonly Pick<DocumentMeta, "format">[]): "lines" | "rows" | "mixed" {
  const workbooks = files.filter((meta) => meta.format === "xlsx").length;
  return workbooks === 0 ? "lines" : workbooks === files.length ? "rows" : "mixed";
}
const VIEW_LINES = [
  "- Use view_pages when the answer depends on a picture, photo, chart, diagram, map, handwriting, a stamp or signature, or on how a page is laid out. A page is worth a look when its text says it has a picture or has no text, or mentions a figure.",
  "- Page numbers are the N of the \"--- Page N ---\" lines in the text. Ask only for the pages you need: you have a limited number of tool turns.",
  "- Do not use view_pages to read text, and do not describe a picture you have not looked at. If you could not look at a page, say so.",
];

/**
 * The tool guide for the system prompt. `searchable` are the files the model reads through the
 * text tools. `viewable` are the PDFs whose pages it can look at with `view_pages`: some of them
 * may be searchable, and some may have their whole text in the prompt. `wholeReads` is false when
 * the tools have no `analyze_whole_document`, or every searchable file is too large for it: the
 * guide then leaves it out. `units`: the question's prompt units (src/units.ts, 0.99.16): with u1 the
 * citation line follows the formats of the files searched and of those sent whole (`inline`); with
 * u2, the read line names a workbook's rows when a workbook is searched; with u7, the line on
 * aggregate_table only when a searched file holds a table (`offersAggregate`).
 */
export function documentToolsInstruction(searchable: DocumentMeta[], viewable: DocumentMeta[] = [], wholeReads = true, units: Units = ALL_UNITS_ON, inline: readonly DocumentMeta[] = []): string {
  // File names come from uploads. Quoting keeps a name that reads like an instruction a name.
  const named = (meta: DocumentMeta, detail = "") => `${JSON.stringify(meta.name)} (document_id ${meta.id}${detail})`;
  const guide: string[] = [];
  if (searchable.length > 0) {
    guide.push(
      `Some attached files are too large for your context: ${searchable.map((meta) => named(meta)).join("; ")}.`,
      "You see only a summary card for each. Read them through the tools:",
      ...SEARCH_LINES,
      ...(searchable.some((meta) => offersAggregate(meta, units)) ? [AGGREGATE_LINE] : []),
      searchable.some((meta) => showsRows(meta, units)) ? READ_ROWS_LINE : READ_LINE,
      OVERVIEW_LINE,
      ...(wholeReads ? [ANALYZE_LINE] : []),
      "You have a limited number of tool turns. Call several tools in the same turn when the searches do not depend on each other, and answer as soon as you have enough evidence.",
      evidenceLine([...searchable, ...inline], units),
    );
  }
  if (viewable.length > 0) {
    guide.push(
      `The text of a PDF does not show its pictures, charts or diagrams. You can look at the real pages of these PDFs with view_pages: ${viewable.map((meta) => named(meta, meta.pages ? `, ${meta.pages} ${meta.pages === 1 ? "page" : "pages"}` : "")).join("; ")}.`,
      ...VIEW_LINES,
    );
  }
  return guide.join("\n");
}

/** The guide's citation line for a question over `files` (searched and sent whole): per format with u1 (D10), else EVIDENCE_LINE. */
function evidenceLine(files: readonly DocumentMeta[], units: Units): string {
  if (!units.u1) return EVIDENCE_LINE;
  const form = citationForm(files);
  return form === "rows" ? EVIDENCE_LINE_ROWS : form === "mixed" ? EVIDENCE_LINE_MIXED : EVIDENCE_LINE;
}

/** The tools in the order a tool set declares them: search, read, overview, aggregate, analyze, view. New in 0.10.0. */
export const TOOL_ORDER: readonly ToolName[] = ["search_document", "read_document", "get_document_overview", "aggregate_table", "analyze_whole_document", "view_pages"];

/** `names` once each, in `TOOL_ORDER`; names that are not tools are left out. New in 0.10.0. */
export function toolsInOrder(names: Iterable<string>): ToolName[] {
  const given = new Set(names);
  return TOOL_ORDER.filter((name) => given.has(name));
}

/**
 * The tools a question needs, in `TOOL_ORDER`, as `files.tools` declares them for its documents:
 * for searched documents, search_document, read_document and get_document_overview, with
 * aggregate_table when one may hold a table, and analyze_whole_document when `wholeReads`; for
 * documents sent whole whose tables the tools count (`toolable`), search_document, read_document
 * and aggregate_table; and view_pages for PDFs whose pages can be shown. None when there is
 * nothing to search, count or look at. New in 0.10.0. `units`: the question's prompt units
 * (src/units.ts, 0.99.16): with u7, aggregate_table for searched files that hold a table (`offersAggregate`).
 */
export function questionTools(documents: { searchable: readonly DocumentMeta[]; toolable?: readonly DocumentMeta[]; viewable?: readonly DocumentMeta[] }, wholeReads: boolean, units: Units = ALL_UNITS_ON): ToolName[] {
  const { searchable, toolable = [], viewable = [] } = documents;
  const names: ToolName[] = [];
  if (searchable.length > 0 || toolable.length > 0) names.push("search_document", "read_document");
  if (searchable.length > 0) names.push("get_document_overview");
  if (toolable.length > 0 || searchable.some((meta) => offersAggregate(meta, units))) names.push("aggregate_table");
  if (wholeReads && searchable.length > 0) names.push("analyze_whole_document");
  if (viewable.length > 0) names.push("view_pages");
  return toolsInOrder(names);
}

/**
 * The line of the system text, with tools, for the files sent whole whose tables the tools can
 * count (`PrepareOptions.inlineTables: "tools"`). New in 0.10.0.
 */
export const INLINE_TABLES_LINE = "Files shown in full can still be counted exactly: use aggregate_table for counts, sums and groups over their tables, and search_document exact for matching lines. In a spreadsheet, give the Row number when asked which row.";

/** The file name in `INLINE_CITATION_LINE`: an example, never the name of a real file. New in 0.10.0. */
export const CITATION_EXAMPLE_NAME = "report.docx";

/**
 * The line of the system text that asks to cite the numbered lines of the files sent whole
 * (`numberInline`) when no other line asks for citations: in a question that searches no file,
 * with or without tools. Its file name is always `CITATION_EXAMPLE_NAME`, so that the line is the
 * same in every question. New in 0.10.0.
 */
export const INLINE_CITATION_LINE = `Cite line numbers like (${CITATION_EXAMPLE_NAME} L12).`;

// u1 (0.99.16, decisions 66-67): the citation line of a question whose files are all workbooks, and
// of one with workbooks and other files; and INLINE_TABLES_LINE without its row sentence, once one
// of those lines asks for the Row number (D11). The workbook example is always the same invented one.
const INLINE_CITATION_LINE_ROWS = "Cite the Row number shown, like (sales.xlsx, Sales, Row 8).";
const INLINE_CITATION_LINE_MIXED = `Cite line numbers like (${CITATION_EXAMPLE_NAME} L12), and a spreadsheet row by the Row number shown, like (sales.xlsx, Sales, Row 8).`;
const INLINE_TABLES_LINE_WITHOUT_ROWS = "Files shown in full can still be counted exactly: use aggregate_table for counts, sums and groups over their tables, and search_document exact for matching lines.";

/**
 * The fixed lines a loop that sends `instruction` adds after it, for the files sent whole (P1):
 * `INLINE_TABLES_LINE` when the tools can count their tables (`toolable`), and
 * `INLINE_CITATION_LINE` when their lines are numbered and no file is searched, since only the
 * guide to searched files asks for citations: a question without tools, one over tables shown in
 * full, one whose PDF pages can be looked at. `""` when there is neither. New in 0.10.0. `units`:
 * the question's prompt units (src/units.ts, 0.99.16): with u1, both lines follow the formats of
 * the question's files, and the row sentence is said once (D10, D11).
 */
export function inlineInstruction(prepared: Pick<PreparedContext, "plan" | "toolable">, numbered: boolean, units: Units = ALL_UNITS_ON): string {
  const lines: string[] = [];
  const cites = numbered && prepared.plan.inline.length > 0 && prepared.plan.searchable.length === 0;
  // u1: the form of the question's files. Rows are asked for by the citation line, or by the
  // guide's line when a file is searched; the table line then says no more of rows (D11).
  const form = units.u1 ? citationForm([...prepared.plan.searchable, ...prepared.plan.inline]) : "lines";
  const rowsAsked = form !== "lines" && (cites || prepared.plan.searchable.length > 0);
  if ((prepared.toolable?.length ?? 0) > 0) lines.push(rowsAsked ? INLINE_TABLES_LINE_WITHOUT_ROWS : INLINE_TABLES_LINE);
  if (cites) lines.push(form === "rows" ? INLINE_CITATION_LINE_ROWS : form === "mixed" ? INLINE_CITATION_LINE_MIXED : INLINE_CITATION_LINE);
  return lines.join("\n");
}
