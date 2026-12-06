// The citation marks of an answer (0.99.17): what the model is asked to write where it cites,
// "[[app.log:L1203]]", "[[sales.xlsx:Sales:Row 8]]", read exactly. A mark is no prose: it names a
// file of the question (by its name or its document_id), then a place, and nothing else. Anything
// that is not a whole mark stays as the model wrote it: brackets that hold other words, a file
// that is not in the question, a mark inside code. This is the one reader of citations: the
// answer as it streams, `checkCitations`, the notes of a whole-file read and the history all read
// marks through it. No import: the browser entry can take it.
//
// Since 0.99.19 a mark written with one bracket on each side, "[note.txt:L2]", is read as the mark
// it is when it names a file of the question: Gemini 3.5 Flash-Lite writes it so in one answer of
// five about a small file sent whole (the live count of 2026-12-06). A place alone, "[L12]", stays
// text, and so does the label of a Markdown link, "[app.log:L3](https://…)".
//
// Three more ways of writing a citation are read since 0.99.19, each from the live probe of
// 2026-12-06 (Gemini 4 Hydrogen at three thinking levels, and Gemini 3.5 Flash-Lite):
// - a range written as two marks joined by a dash, "[[app.log:L1172]]–[[app.log:L1186]]", is one
//   mark of lines 1172 to 1186 (7 of 9 follow-up answers of Hydrogen).
// - a whole mark alone in an inline code span, "`[[יומן שרת.log:L1187]]`", is the mark, and its
//   backticks go with it (every mark of one answer of Hydrogen about a file with a Hebrew name; the
//   recordings of the evals hold 5 more). Code that holds anything beside the mark, and a fenced
//   block, stay as written.
// - the document ID of a file of the question, alone in double brackets,
//   "[[doc_1ba7eba7f5d94ccba97826c8f1bce767]]", is a mark of the file with no place in it (one
//   answer of Flash-Lite about a file with a Hebrew name). A file's name alone is no mark.

/** A place a mark names: lines "L12", "L12-L15"; rows "Row 8", "Row 8-12". */
export type MarkPlace = { from: number; to: number; form: "line" | "row" };

/** A citation mark, as the model wrote it. */
export type CitationMark = {
  /** As written, brackets included. */
  written: string;
  /** The file part as written. Absent when the mark names no file ("[[L12]]"). */
  file?: string;
  /**
   * The documents the mark is of: those of the name or ID it gives (two files of one name are
   * both), or the question's one document when it gives none. With several documents and no file,
   * those of the mark before it in the same answer (`inherited`); empty when there is none.
   */
  ids: string[];
  /** True when `ids` are those of the mark before it: the mark itself names no file. */
  inherited?: true;
  /** The sheet named before its rows. */
  sheet?: string;
  /**
   * Its places, in order: a list gives one each ("L4, L9"). All lines, or all rows. None for a mark
   * that names the file alone, by its document ID (0.99.19).
   */
  places: MarkPlace[];
};

/** A document a mark may name: its ID, its file name, and the names of its sheets when it is a workbook. */
export type MarkDocument = { id: string; name: string; sheets?: readonly string[] };

/**
 * A piece of scanned text: text as it is, or a mark, with the spaces that stood right before it
 * and where it is in all the text scanned (`start` to `end`, in UTF-16 units, the brackets included).
 */
export type MarkPiece = { text: string } | { mark: CitationMark; before: string; start: number; end: number };

/** Marks that set the direction of text and show nothing, which a model may put in mixed text. */
const DIRECTION_MARKS = /[؜‎‏‪-‮⁦-⁩]/gu;
/** A text as a name is compared: composed, without direction marks, trimmed, in lower case. */
const key = (text: string): string => text.normalize("NFC").replace(DIRECTION_MARKS, "").trim().toLocaleLowerCase();
/**
 * A text as the start of a name is compared: as `key`, with the spaces at its end kept, and
 * decomposed, so that a letter whose accent has not come yet still starts the name.
 */
const startKey = (text: string): string => text.normalize("NFD").replace(DIRECTION_MARKS, "").trimStart().toLocaleLowerCase();

/** One place: "L12", "L12-15", "L12-L15", "l 12"; "Row 8", "Rows 8-12", "Row 8-Row 12". */
const PLACE = /^(?:[Ll] ?(\d{1,9})(?: ?[-–—] ?(?:[Ll] ?)?(\d{1,9}))?|[Rr]ows? (\d{1,9})(?: ?[-–—] ?(?:[Rr]ows? )?(\d{1,9}))?)$/u;
/** A sheet named by its number, as a workbook's text heads it: "Sheet 2", "גיליון 2". */
const SHEET_NUMBER = /^(?:sheet|גיליון|גליון) ?(\d{1,5})$/iu;

/** A later item of a list of lines, its "L" left out: "L28,81,153" is lines 28, 81 and 153. */
const LINE_NUMBER = /^\d{1,9}$/u;

/**
 * The places a mark's last part names, or undefined when it is not a list of places of one form.
 * In a list of lines the "L" may stand before the first number only, so "L1,200" is lines 1 and
 * 200: a line number is written with no comma.
 */
function placesOf(text: string): MarkPlace[] | undefined {
  const places: MarkPlace[] = [];
  for (const item of text.split(",")) {
    const written = item.trim();
    if (places[0]?.form === "line" && LINE_NUMBER.test(written) && Number(written) >= 1) {
      places.push({ from: Number(written), to: Number(written), form: "line" });
      continue;
    }
    const found = PLACE.exec(written);
    if (!found) return undefined;
    const form = found[1] !== undefined ? "line" : "row";
    const from = Number(found[1] ?? found[3]);
    const to = Number(found[2] ?? found[4] ?? from);
    if (from < 1 || to < from || (places.length > 0 && places[0]!.form !== form)) return undefined;
    places.push({ from, to, form });
  }
  return places.length > 0 ? places : undefined;
}

/** What `MarkReader.parse` gives of a mark: all but how it was written, and whose file it took. */
type ParsedMark = Omit<CitationMark, "written" | "inherited">;

/** The most characters between "[[" and "]]": a longer run is no mark, and is not held back. */
export const MARK_CHARACTERS = 300;

/**
 * Reads marks for the documents of one question. `documents` are those the answer may cite, the
 * searched ones and those sent whole.
 */
export class MarkReader {
  private readonly byKey = new Map<string, string[]>();
  /** Each document ID as a name is compared, to the ID. */
  private readonly byId = new Map<string, string>();
  /** The sheets of each workbook, in the workbook's order, each as a name is compared. */
  private readonly sheetsOf = new Map<string, string[]>();
  private readonly all: string[];
  /** Every name and ID a mark may give, as the start of a text is compared (`startKey`). */
  private readonly starts: string[];

  constructor(documents: readonly MarkDocument[]) {
    this.all = documents.map((document) => document.id);
    const add = (name: string, id: string) => {
      const ids = this.byKey.get(key(name)) ?? [];
      if (!ids.includes(id)) this.byKey.set(key(name), [...ids, id]);
    };
    // An ID first: a file whose name is another file's ID is found after it.
    for (const document of documents) {
      add(document.id, document.id);
      if (key(document.id)) this.byId.set(key(document.id), document.id);
    }
    for (const document of documents) {
      if (key(document.name)) add(document.name, document.id);
      if (document.sheets) this.sheetsOf.set(document.id, document.sheets.map(key));
    }
    this.starts = [...this.byKey.keys()].map((name) => name.normalize("NFD"));
  }

  /** The documents of a file part: by ID or by name, as written or in another case. */
  private documentsOf(file: string): string[] | undefined {
    return this.byKey.get(key(file));
  }

  /**
   * Whether `sheet` is a sheet of the document: by its name, or by its number ("Sheet 2"). With
   * `number`, whether it is the name of the sheet of that number.
   */
  private hasSheet(id: string, sheet: string, number?: number): boolean {
    const sheets = this.sheetsOf.get(id);
    if (sheets === undefined) return false;
    if (number !== undefined) return sheets[number - 1] === key(sheet);
    return sheets.includes(key(sheet)) || SHEET_NUMBER.test(sheet.trim());
  }

  /**
   * The mark written between "[[" and "]]", or undefined when `inside` is no mark. Two ways of
   * writing a list that the recorded answers hold are read as the list they are: the file again
   * before each place ("policy-1:L17, policy-1:L28"), and each place in brackets of its own
   * ("app.log:L6], [L19], [L21", "L7]–[L18").
   */
  parse(inside: string): ParsedMark | undefined {
    const text = inside.replace(DIRECTION_MARKS, "").trim();
    const read = this.list(text);
    if (read || !/[[\]]/u.test(text)) return read ?? this.alone(text);
    return this.list(text.replace(/[[\]]/gu, ""));
  }

  /**
   * The mark that names a file and no place in it: the document ID of a file of the question,
   * alone (0.99.19). A file's name alone, "[[app.log]]", is no mark: such words stand in double
   * brackets in other text too.
   */
  private alone(text: string): ParsedMark | undefined {
    const id = this.byId.get(key(text));
    return id === undefined ? undefined : { file: text, ids: [id], places: [] };
  }

  /**
   * The mark written between one "[" and one "]", or undefined when `inside` is none (0.99.19).
   * It must name its file, "[note.txt:L2]": brackets around a place alone, "[L12]", or around a
   * sheet and its rows are no mark, since such words stand in brackets in other text too.
   */
  parseNamed(inside: string): ParsedMark | undefined {
    const read = this.list(inside.replace(DIRECTION_MARKS, "").trim());
    return read?.file !== undefined ? read : undefined;
  }

  /**
   * Whether text that follows one "[" may still be a mark that names its file: the start of the
   * name or the ID of a document, or one of them whole with a ":" after it. The scanner holds a
   * single bracket back only while this is so: a link's label, a checkbox or a list in brackets
   * is given at once.
   */
  mayName(start: string): boolean {
    const written = startKey(start);
    const name = written.trimEnd();
    return this.starts.some((one) => one.startsWith(name) || (written.startsWith(one) && written.slice(one.length).trimStart().startsWith(":")));
  }

  /** A mark, or a list whose every item names the same file before its place. */
  private list(text: string): ParsedMark | undefined {
    const whole = this.one(text);
    if (whole) return whole;
    const items = text.split(",").map((item) => this.one(item.trim()));
    const first = items[0];
    if (items.length < 2 || !first || first.file === undefined) return undefined;
    const places: MarkPlace[] = [];
    for (const item of items) {
      if (!item || item.file === undefined || item.sheet !== first.sheet || item.places[0]!.form !== first.places[0]!.form) return undefined;
      if (item.ids.length !== first.ids.length || item.ids.some((id, index) => id !== first.ids[index])) return undefined;
      places.push(...item.places);
    }
    return { ...first, places };
  }

  /**
   * One mark, read from its end: the places after the last ":", for rows the sheet before them,
   * and the file is all that is before, so a ":" in a file's name is part of the name.
   */
  private one(text: string): ParsedMark | undefined {
    const cut = text.lastIndexOf(":");
    const places = placesOf(cut < 0 ? text : text.slice(cut + 1));
    if (!places) return undefined;
    const lone = this.all.length === 1 ? [...this.all] : [];
    if (cut < 0) return { ids: lone, places };
    const head = text.slice(0, cut).trim();
    if (!head) return undefined;
    const whole = this.documentsOf(head);
    if (whole) return { file: head, ids: whole, places };
    if (places[0]!.form === "line") return undefined;
    // Rows: a sheet before them, after the file or alone.
    const split = head.lastIndexOf(":");
    if (split >= 0) {
      let file = head.slice(0, split).trim();
      const sheet = head.slice(split + 1).trim();
      let ids = file ? this.documentsOf(file) : undefined;
      // The sheet as the workbook's text heads it, "sales.xlsx:Sheet 1: Sales": its number, then
      // its name, which must be the name of that sheet.
      let number: number | undefined;
      const heading = ids ? -1 : file.lastIndexOf(":");
      const numbered = heading > 0 ? SHEET_NUMBER.exec(file.slice(heading + 1).trim()) : null;
      if (numbered) {
        file = file.slice(0, heading).trim();
        ids = file ? this.documentsOf(file) : undefined;
        number = Number(numbered[1]);
      }
      if (!ids || !sheet) return undefined;
      // A sheet of the workbook, by its name or its number. For a file whose sheets are not known
      // here, any words but a list ("L3, app.log" is no sheet).
      const known = ids.some((id) => this.sheetsOf.has(id));
      if (known ? !ids.some((id) => this.hasSheet(id, sheet, number)) : sheet.includes(",")) return undefined;
      return { file, ids, sheet, places };
    }
    // A sheet with no file: of the workbooks that have it, the question's one document or the only one that has it.
    const holders = this.all.filter((id) => this.hasSheet(id, head));
    if (lone.length === 1) return holders.length === 1 ? { ids: lone, sheet: head, places } : undefined;
    return holders.length === 1 ? { ids: holders, sheet: head, places } : undefined;
  }
}

const HORIZONTAL_SPACE = /^[ \t  ]$/u;

/** A piece that is a mark. */
type MarkOfPieces = Extract<MarkPiece, { mark: CitationMark }>;

/** The text between two marks that are one range, before the second one's own spaces: a dash, with at most one space before it. */
const DASH_AFTER = /^[ \t\u00a0\u202f]?[-–—]$/u;
/** At most one space between that dash and the second mark. */
const SPACE_AFTER_DASH = /^[ \t\u00a0\u202f]?$/u;

/**
 * The one mark that two marks joined by a dash are, or undefined when they are no range: each
 * names one line or one row, of the same documents and the same sheet, and the second comes after
 * the first. `between` is the text that stood between them, without the second one's spaces.
 */
function rangeOf(first: MarkOfPieces, between: string, second: MarkOfPieces): MarkOfPieces | undefined {
  if (!DASH_AFTER.test(between) || !SPACE_AFTER_DASH.test(second.before)) return undefined;
  const [from, ...more] = first.mark.places;
  const [to, ...others] = second.mark.places;
  if (!from || !to || more.length > 0 || others.length > 0) return undefined;
  if (from.form !== to.form || from.from !== from.to || to.from !== to.to || to.from <= from.from) return undefined;
  const ids = first.mark.ids;
  if (ids.length === 0 || ids.length !== second.mark.ids.length || ids.some((id, index) => id !== second.mark.ids[index])) return undefined;
  if (first.mark.sheet !== second.mark.sheet) return undefined;
  return {
    mark: { ...first.mark, written: first.mark.written + between + second.before + second.mark.written, places: [{ from: from.from, to: to.to, form: from.form }] },
    before: first.before,
    start: first.start,
    end: second.end,
  };
}

/** What a scanner keeps from one piece of an answer to the next: how much it read, and the documents of its last mark. */
export type ScannerMemory = { position: number; ids: string[] };

/**
 * Finds the marks of an answer as it is written, a piece at a time. `push` gives what is settled,
 * and `flush` the rest at the end of a request. It holds back only what may still be a mark (from
 * "[[" to "]]", on one line, at most `MARK_CHARACTERS`) and the spaces right before it, so that
 * they can go with the mark. Code is left alone: a fenced block, and an inline span, but for a span
 * that holds a whole mark and nothing else (0.99.19), which is the mark; such a span is held back
 * from its first backtick while it may still be one. A mark that names no file, in a question with
 * several, takes the documents of the mark before it.
 *
 * One bracket, "[note.txt:L2]" (0.99.19), is held only while what follows it may be the name or
 * the ID of a file of the question (`MarkReader.mayName`), and, once it closed on a mark, for one
 * character more: before "(" it is the label of a Markdown link, and stays text.
 *
 * A mark is given one character after it closed (0.99.19): a dash and a second mark after it make
 * the two one range (`ranges`), and the end of a request gives it at once.
 */
export class MarkScanner {
  private readonly reader: MarkReader;
  /** Text settled and not given yet. */
  private out = "";
  private pieces: MarkPiece[] = [];
  /** Spaces that may stand before a mark. */
  private space = "";
  /** A "[" and what follows it, while it may still be a mark. */
  private held = "";
  /** What is held is a whole one-bracket mark, which ends at `end`: the next character settles it. */
  private closed: { read: ParsedMark; end: number } | undefined;
  /** How many UTF-16 units were read, in every request so far. */
  private position = 0;
  /** The documents of the last mark that had some. */
  private last: string[] = [];
  /** The fence character of the fenced block the text is in, and its length. */
  private fence: { char: string; length: number } | undefined;
  /** Only spaces so far on this line (at most 3): a fence may start here. */
  private lineStart = true;
  private indent = 0;
  /**
   * A run of backticks or tildes being counted, and whether it began at the start of its line. A
   * run of backticks outside code may open a code span that holds a mark alone: it is `held`, with
   * the spaces that stood before it, and written once it ended (`endRun`). Any other run is
   * written as it comes.
   */
  private run: { char: string; length: number; atStart: boolean; held: boolean; before: string } | undefined;
  /**
   * An inline code span that may hold a mark alone, "`[[app.log:L3]]`" (0.99.19), held back while
   * it may still be one: its text from its opening backticks, their number, the spaces that stood
   * before it, and the mark once its brackets closed.
   */
  private code: { text: string; ticks: number; before: string; read?: ParsedMark } | undefined;
  /** The rest of the line is a fence's own (its info word): no mark there. */
  private fenceLine = false;
  /** The length of the backtick run that opened the inline code span the text is in; 0 outside. */
  private ticks = 0;
  /** The last character was a line break: a second one ends the paragraph, and an open code span. */
  private blank = false;
  private heldMost = 0;
  private heldTimes = 0;
  /**
   * A mark that is settled and not passed on yet, with the text that followed it so far: a dash
   * and a second mark of the same file after it make the two one range (0.99.19).
   */
  private waiting: { piece: MarkOfPieces; between: string } | undefined;

  constructor(reader: MarkReader) {
    this.reader = reader;
  }

  push(delta: string): MarkPiece[] {
    for (const char of delta) {
      this.step(char);
      this.position += char.length;
      this.heldMost = Math.max(this.heldMost, this.space.length + this.held.length + (this.code ? this.code.before.length + this.code.text.length : 0));
    }
    return this.take();
  }

  /** The end of a request's text: what was held is text. The next request starts on a new line, outside code. */
  flush(): MarkPiece[] {
    this.endRun();
    this.plain();
    this.settle();
    this.release();
    const pieces = this.take(true);
    this.startLine();
    return pieces;
  }

  /** What to give `rewind` to come back here: at the end of a request, after `flush`. */
  memory(): ScannerMemory {
    return { position: this.position, ids: [...this.last] };
  }

  /** Back to where `memory` was taken: the text read since is taken back, and nothing is held. */
  rewind(memory: ScannerMemory): void {
    this.out = "";
    this.pieces = [];
    this.space = "";
    this.held = "";
    this.closed = undefined;
    this.waiting = undefined;
    this.run = undefined;
    this.code = undefined;
    this.position = memory.position;
    this.last = [...memory.ids];
    this.startLine();
  }

  /** The most characters held back at once, and how many times a "[[" was held. */
  holds(): { characters: number; times: number } {
    return { characters: this.heldMost, times: this.heldTimes };
  }

  private startLine(): void {
    this.fence = undefined;
    this.lineStart = true;
    this.indent = 0;
    this.fenceLine = false;
    this.ticks = 0;
    this.blank = false;
  }

  /** What is settled, in order. `last`: at the end of a request, so nothing waits for what follows it. */
  private take(last = false): MarkPiece[] {
    if (this.out) this.pieces.push({ text: this.out });
    this.out = "";
    const pieces = this.pieces;
    this.pieces = [];
    return this.ranges(pieces, last);
  }

  /**
   * The pieces with a range written as two marks made one mark (0.99.19):
   * "[[app.log:L1172]]–[[app.log:L1186]]" is lines 1172 to 1186 of app.log, as "[[app.log:L1172-L1186]]"
   * is. A mark waits here for what follows it: a dash and then a mark of the same file, each of one
   * line or row, the second after the first, are joined; on anything else the mark is passed on as
   * it was, with the text after it. So a mark is given one character later than it closed.
   */
  private ranges(pieces: MarkPiece[], last: boolean): MarkPiece[] {
    const out: MarkPiece[] = [];
    const pass = () => {
      const waiting = this.waiting;
      if (!waiting) return;
      this.waiting = undefined;
      out.push(waiting.piece);
      if (waiting.between) out.push({ text: waiting.between });
    };
    for (const piece of pieces) {
      const waiting = this.waiting;
      if ("text" in piece) {
        if (!waiting) out.push(piece);
        // A dash, with the space before it: a second mark may follow.
        else if (DASH_AFTER.test(waiting.between + piece.text)) waiting.between += piece.text;
        else {
          this.waiting = undefined;
          out.push(waiting.piece, { text: waiting.between + piece.text });
        }
        continue;
      }
      const joined = waiting ? rangeOf(waiting.piece, waiting.between, piece) : undefined;
      if (joined) {
        this.waiting = undefined;
        out.push(joined);
        continue;
      }
      pass();
      this.waiting = { piece, between: "" };
    }
    if (last) pass();
    return out;
  }

  /** What was held is text after all. */
  private release(): void {
    this.out += this.space + this.held;
    this.space = "";
    this.held = "";
  }

  /** What is held is a mark, which ends at `end`: it is given, with the spaces before it. */
  private give(read: ParsedMark, end: number): void {
    if (this.out) this.pieces.push({ text: this.out });
    this.out = "";
    const mark: CitationMark = { written: this.held, ...read };
    // No file, and several in the question: the file of the mark before it in the answer.
    if (mark.ids.length === 0 && this.last.length > 0) {
      mark.ids = [...this.last];
      mark.inherited = true;
    } else if (mark.ids.length > 0) {
      this.last = [...mark.ids];
    }
    this.pieces.push({ mark, before: this.space, start: end - this.held.length, end });
    this.space = "";
    this.held = "";
  }

  /**
   * A one-bracket mark that closed is settled by what follows it: before "(" it is the label of a
   * Markdown link, "[app.log:L3](https://…)", and is text; before anything else, and at the end of
   * a request, it is a mark.
   */
  private settle(next?: string): void {
    const closed = this.closed;
    if (!closed) return;
    this.closed = undefined;
    if (next === "(") this.release();
    else this.give(closed.read, closed.end);
  }

  /** A code span that was held back holds no mark alone: it is text, as it was written. */
  private plain(): void {
    const code = this.code;
    if (!code) return;
    this.code = undefined;
    this.out += code.before + code.text;
  }

  /** One more character of a code span that may hold a mark alone. */
  private stepCode(char: string): void {
    const code = this.code!;
    code.text += char;
    const inside = code.text.slice(code.ticks);
    // Something after the mark, no "[[" at the start, or more than a mark can be: code as any other.
    if (code.read || !(inside === "[" || inside.startsWith("[[")) || inside.length - 2 > MARK_CHARACTERS) {
      this.plain();
      return;
    }
    if (inside === "[[") this.heldTimes++;
    if (char !== "]" || !inside.endsWith("]]") || inside.length <= 4) return;
    const read = this.reader.parse(inside.slice(2, -2));
    if (read) code.read = read;
    else this.plain();
  }

  /**
   * A run of fence characters ended: a fence opened or closed, or an inline span did. `next` is
   * the character after it, none at the end of a request.
   */
  private endRun(next?: string): void {
    const run = this.run;
    if (!run) return;
    this.run = undefined;
    const text = run.char.repeat(run.length);
    const code = this.code;
    if (code) {
      // In a span that may hold a mark alone: backticks of its text, or the ones that close it.
      code.text += text;
      if (run.length !== code.ticks) {
        this.plain();
        return;
      }
      this.ticks = 0;
      if (!code.read) {
        this.plain();
        return;
      }
      // The mark, with its backticks: `position` is that of the character after them.
      this.code = undefined;
      this.space = code.before;
      this.held = code.text;
      this.give(code.read, this.position);
      return;
    }
    if (run.held) this.out += run.before + text;
    if (this.fence) {
      if (run.atStart && run.char === this.fence.char && run.length >= this.fence.length) {
        this.fence = undefined;
        this.fenceLine = true;
      }
      return;
    }
    if (run.atStart && run.length >= 3 && this.ticks === 0) {
      this.fence = { char: run.char, length: run.length };
      this.fenceLine = true;
      return;
    }
    if (run.char !== "`") return;
    if (this.ticks > 0) {
      if (this.ticks === run.length) this.ticks = 0;
      return;
    }
    this.ticks = run.length;
    // A span that opens on "[" may hold a mark alone: it is held back from its first backtick.
    if (next !== "[" || this.fenceLine) return;
    this.out = this.out.slice(0, this.out.length - run.before.length - text.length);
    this.code = { text, ticks: run.length, before: run.before };
  }

  private step(char: string): void {
    this.settle(char);
    if (char === "`" || char === "~") {
      if (this.run?.char === char) {
        this.run.length++;
        if (!this.run.held) this.out += char;
        return;
      }
      this.endRun(char);
      // A tilde opens only a fence, at the start of a line.
      if (char === "`" || this.lineStart) {
        // Held: backticks that may open a span with a mark alone, and those inside such a span.
        const held = char === "`" && (this.code !== undefined || (!this.fence && this.ticks === 0));
        const before = held ? this.space : "";
        if (held) this.space = "";
        this.release();
        this.run = { char, length: 1, atStart: this.lineStart, held, before };
        this.lineStart = false;
        if (!held) this.out += char;
        return;
      }
    } else {
      this.endRun(char);
    }
    if (char === "\n") {
      // A mark is on one line: a code span held back for one is code.
      this.plain();
      this.release();
      this.out += char;
      if (this.blank) this.ticks = 0;
      this.blank = true;
      this.lineStart = true;
      this.indent = 0;
      this.fenceLine = false;
      return;
    }
    if (char !== "\r") this.blank = false;
    if (this.lineStart) {
      if (char === " " && this.indent < 3) this.indent++;
      else this.lineStart = false;
    }
    if (this.fence || this.fenceLine || this.ticks > 0) {
      if (this.code) this.stepCode(char);
      else this.out += char;
      return;
    }
    if (this.held) {
      this.stepHeld(char);
      return;
    }
    if (char === "[") {
      this.held = char;
      return;
    }
    if (HORIZONTAL_SPACE.test(char)) {
      this.space += char;
      return;
    }
    this.out += this.space + char;
    this.space = "";
  }

  /** One more character after a held "[". */
  private stepHeld(char: string): void {
    if (this.held === "[" && char === "[") {
      this.held = "[[";
      this.heldTimes++;
      return;
    }
    if (!this.held.startsWith("[[")) {
      this.stepOne(char);
      return;
    }
    // "[[" again: what was held before it is text, and a mark may open here ("[[[a.txt:L1]]]",
    // "[[see [[a.txt:L1]]").
    if (char === "[" && this.held.endsWith("[")) {
      const before = this.held.slice(0, -1);
      const words = before.replace(/[ \t  ]+$/u, "");
      this.out += this.space + words;
      this.space = before.slice(words.length);
      this.held = "[[";
      this.heldTimes++;
      return;
    }
    this.held += char;
    if (char === "]" && this.held.endsWith("]]")) {
      const read = this.reader.parse(this.held.slice(2, -2));
      // `position` is that of the character being read: the last "]".
      if (read) this.give(read, this.position + 1);
      else this.release();
      return;
    }
    if (this.held.length - 2 > MARK_CHARACTERS) this.release();
  }

  /** One more character after one "[": held while it may still be a mark that names its file. */
  private stepOne(char: string): void {
    if (char === "]") {
      const read = this.reader.parseNamed(this.held.slice(1));
      this.held += char;
      // A mark, unless a "(" follows: the next character settles it.
      if (read) this.closed = { read, end: this.position + 1 };
      else this.release();
      return;
    }
    // Text after all, at another bracket too: the character is read again as any other.
    if (char === "[" || this.held.length > MARK_CHARACTERS || !this.reader.mayName(this.held.slice(1) + char)) {
      this.release();
      this.step(char);
      return;
    }
    this.held += char;
  }
}

/** The pieces of a whole text: `push` and `flush` of a fresh scanner, the text between two marks as one piece. */
export function scanMarks(text: string, documents: readonly MarkDocument[] | MarkReader): MarkPiece[] {
  const scanner = new MarkScanner(documents instanceof MarkReader ? documents : new MarkReader(documents));
  const joined: MarkPiece[] = [];
  for (const piece of [...scanner.push(text), ...scanner.flush()]) {
    const last = joined.at(-1);
    if ("text" in piece && last && "text" in last) last.text += piece.text;
    else joined.push("text" in piece ? { text: piece.text } : piece);
  }
  return joined;
}

/** An open parenthesis at the end of a text, with the spaces before it. */
const OPENS = /[ \t\u00a0\u202f]*\($/u;
/** A closing parenthesis at the start of a text. */
const CLOSES = /^[ \t\u00a0\u202f]*\)/u;
/** What may stand between two marks of one pair of parentheses: at most one separator. */
const BETWEEN = /^[ \t\u00a0\u202f]*[,;،]?[ \t\u00a0\u202f]*$/u;

/**
 * For the text an answer shows: parentheses that hold marks and nothing else,
 * "… 90 days ([[policy.pdf:L33]])." or "([[a.txt:L4]], [[a.txt:L9]])", go, and their marks stand
 * as if written without them. Each is then shown as any other mark, and none leaves "()" behind.
 * Fed the scanner's pieces as they come. It holds back an open parenthesis until what follows it
 * is known, and the marks after it until the parenthesis closes: on anything but marks, or past
 * `MARK_CHARACTERS`, all of it is given as it was written.
 */
export class OwnParentheses {
  /** An open parenthesis that ended the text so far, with the spaces before it: a mark may follow. */
  private open = "";
  /** The marks that followed it, and the separators between them. */
  private group: MarkPiece[] | undefined;
  /** The text after the last of them, while it is no more than a separator. */
  private tail = "";
  private heldMost = 0;

  push(pieces: readonly MarkPiece[]): MarkPiece[] {
    const out: MarkPiece[] = [];
    for (const piece of pieces) {
      if ("text" in piece) this.text(piece.text, out);
      else this.mark(piece, out);
    }
    return out;
  }

  /** The end of a request's text: what was held is given as written. */
  flush(): MarkPiece[] {
    const out: MarkPiece[] = [];
    this.asWritten(out);
    return out;
  }

  /** Nothing is held any more: the text it was of is taken back. */
  reset(): void {
    this.open = "";
    this.group = undefined;
    this.tail = "";
  }

  /**
   * The most characters of marks in parentheses held back at once: an open parenthesis, its marks
   * and what stood between them. The same however the text is cut.
   */
  most(): number {
    return this.heldMost;
  }

  /** What is held now was held: counted, but for the text after the last mark, which depends on the cut. */
  private count(): void {
    if (this.group) this.heldMost = Math.max(this.heldMost, this.size() - this.tail.length);
  }

  private size(): number {
    return (this.group ?? []).reduce((sum, piece) => sum + ("text" in piece ? piece.text.length : piece.before.length + piece.mark.written.length), this.open.length + this.tail.length);
  }

  private mark(piece: Extract<MarkPiece, { mark: CitationMark }>, out: MarkPiece[]): void {
    if (!this.group && !this.open) {
      out.push(piece);
      return;
    }
    if (this.tail) this.group!.push({ text: this.tail });
    this.tail = "";
    (this.group ??= []).push(piece);
    if (this.size() > MARK_CHARACTERS) this.asWritten(out);
  }

  private text(text: string, out: MarkPiece[]): void {
    if (this.group) {
      const tail = this.tail + text;
      if (CLOSES.test(tail)) {
        // Marks alone: the parentheses go, and the first mark takes the spaces that stood before them.
        this.count();
        const [first, ...rest] = this.group as [Extract<MarkPiece, { mark: CitationMark }>, ...MarkPiece[]];
        out.push({ ...first, before: this.open.slice(0, -1) }, ...rest);
        this.reset();
        this.text(tail.replace(CLOSES, ""), out);
        return;
      }
      this.tail = tail;
      if (BETWEEN.test(tail) && this.size() <= MARK_CHARACTERS) return;
      this.asWritten(out);
      return;
    }
    const all = this.open + text;
    this.open = OPENS.exec(all)?.[0] ?? "";
    const settled = all.slice(0, all.length - this.open.length);
    if (settled) out.push({ text: settled });
  }

  /** What is held is no pair of parentheses around marks alone: it is given as it was written. */
  private asWritten(out: MarkPiece[]): void {
    this.count();
    const pieces: MarkPiece[] = [...(this.open ? [{ text: this.open }] : []), ...(this.group ?? [])];
    const tail = this.tail;
    this.reset();
    out.push(...pieces);
    // The text after the marks is read again: it may end with an open parenthesis of its own.
    if (tail) this.text(tail, out);
  }
}

/** A place as a citation in brackets names it: "L12", "L12-L15", "Row 8", "Row 8-12". */
export const placeWritten = (place: MarkPlace): string => (place.form === "line"
  ? (place.from === place.to ? `L${place.from}` : `L${place.from}-L${place.to}`)
  : (place.from === place.to ? `Row ${place.from}` : `Row ${place.from}-${place.to}`));

/**
 * A mark in the form answers had until 0.99.17, which `citationMarkers: "keep"` shows:
 * "(app.log L1203)", "(app.log L12, L15)", "(sales.xlsx, Sales, Row 8)", "(L12)"; and "(app.log)"
 * for a mark of the file alone. `file` is the name to show for it; none for a mark that names no file.
 */
export function markInBrackets(mark: Pick<CitationMark, "sheet" | "places">, file?: string): string {
  // The file alone (0.99.19): its name.
  if (mark.places.length === 0 && file !== undefined) return `(${file})`;
  const places = mark.places.map(placeWritten).join(", ");
  if (mark.places[0]?.form === "row") return `(${[file, mark.sheet, places].filter((part) => part !== undefined).join(", ")})`;
  return `(${file !== undefined ? `${file} ` : ""}${places})`;
}

/** A mark as the model is asked to write it: "[[app.log:L12, L15]]", "[[sales.xlsx:Sales:Row 8]]", "[[L12]]". */
export function markWritten(mark: Pick<CitationMark, "sheet" | "places">, file?: string): string {
  return `[[${[file, mark.sheet, mark.places.length > 0 ? mark.places.map(placeWritten).join(", ") : undefined].filter((part) => part !== undefined).join(":")}]]`;
}
