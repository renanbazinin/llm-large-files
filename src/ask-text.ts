// The text of a question's answer (`askWithFiles`): what the model wrote, what the user is shown
// of it (its citation marks kept, taken out, or made chips), the remarks taken back, the evidence
// its citations are checked against, and the steps and notices told on the way. One of the units
// `ask()` was split into in 0.99.17 (src/ask.ts): the code is the one that stood there.
import type { AskOptions, AskResult } from "./ask.js";
import { markersOf, type QuestionPlan, type RunState } from "./ask-plan.js";
import { cardsRedactedOf } from "./card-hook.js";
import { MarkReader, MarkScanner, OwnParentheses, markInBrackets, type CitationMark, type MarkPiece } from "./citation-marks.js";
import { TOKEN_CLOSE, TOKEN_OPEN } from "./citation-tokens.js";
import { checkCitations, type CitationCheck, type LineCitation } from "./citations.js";
import { hebrewWords, linesInWords, showsNothing } from "./citations-only.js";
import { withoutQuotes } from "./event-visibility.js";
import type { NoticeCode, RequestPurpose } from "./events.js";
import type { Evidence, RefusedRead } from "./evidence.js";
import { sheetNamesOf } from "./locators.js";
import type { ChatTurn, ModelToolRound } from "./model.js";
import { shownRemark, type TextMark } from "./remarks.js";
import { textsOf } from "./ui-texts.js";
import { isRound } from "./request-meter.js";
import { SourceTracker, type CitedMark } from "./source-tracker.js";
import type { CitationAnchor, CitedSource } from "./sources.js";
import { stepLine } from "./tools.js";
import type { AnswerRemark, DocumentFormat, DocumentMeta } from "./types.js";
import { showsRows } from "./workbook-view.js";

/**
 * The evidence of a document whose uploaded file was sent before its text (since 0.99.9): every
 * page of it. No lines and no `whole`: `checkCitations` reads an entry with `whole` and no lines as
 * every line shown, and the lines are the text's, shown by the entry before it.
 */
const sentAsFile = (meta: DocumentMeta, time: number): Evidence => ({
  tool: "original",
  documentId: meta.id,
  document: meta.name,
  ...(typeof meta.pages === "number" && Number.isFinite(meta.pages) && meta.pages >= 1 ? { pages: [[1, Math.trunc(meta.pages)]] } : {}),
  time,
});

/**
 * The evidence of a document sent whole (since 0.10.0): every line of it was shown. It comes from
 * no tool call, so it has no `callId`.
 */
const sentWhole = (meta: DocumentMeta, time: number): Evidence => ({
  tool: "inline",
  documentId: meta.id,
  document: meta.name,
  ...(Number.isFinite(meta.lines) && meta.lines >= 1 ? { lines: [[1, Math.trunc(meta.lines)]] } : {}),
  whole: true,
  time,
});

/**
 * The answer's text of one question, and what is told of it as it is written. Made once the
 * question is planned: the files sent whole are its first evidence, and the stored rounds of the
 * history are read for the chips.
 */
export function answerText(options: AskOptions, state: RunState, plan: QuestionPlan) {
  const { signal } = options;
  const { events } = state;
  const texts = textsOf(options);
  const { prepared, documentIds, numbered, sentFiles, messages } = plan;
  let text = "";
  /**
   * Whether the model wrote text in this question, taken back since or not: a take-back (a hidden
   * remark) does not make the question one that may be planned again.
   */
  let wroteText = false;
  const steps: string[] = [];
  // The files sent whole come first, in the order of their blocks: the model was shown every line
  // of them before any tool ran (since 0.10.0).
  const inlineById = new Map(prepared.plan.inline.map((meta) => [meta.id, meta]));
  const sentById = new Set(sentFiles.map((sent) => sent.meta.id));
  /**
   * The workbooks the model was shown as "Row R:" lines without line numbers (CIT-11), by document
   * ID: an L-number it writes that no field of the question's results gave is then read by the
   * cells, not as a text line (decision 61).
   */
  const shownAsRows = new Set<string>();
  /** When the question was planned: the time of the evidence of its files sent whole (0.99.18). */
  const planned = Date.now();
  const evidence: Evidence[] = [...new Set(documentIds)].flatMap((id) => {
    const meta = inlineById.get(id);
    if (!meta) return [];
    // A workbook sent whole by this package's prepare: its rows without "N|" (decision 61).
    if (numbered && showsRows(meta)) shownAsRows.add(id);
    return [sentWhole(meta, planned), ...(sentById.has(id) ? [sentAsFile(meta, planned)] : [])];
  });
  /** The tool calls that showed the model less than they asked for, or nothing, for an audit (0.99.18). */
  const refusedReads: RefusedRead[] = [];
  // The citations of the answer are the marks the model writes ("[[app.log:L1203]]", since 0.99.17),
  // found by one scanner as the text comes. `text` is what the model wrote, and `shownText` what the
  // user saw: with `citationMarkers` "keep", each mark in the form answers had until 0.99.17
  // ("(app.log L1203)"); with "remove" (`showCitations: false`), nothing; with "token", its chip's
  // token. A question without documents has no mark to read. With "remove" or "token" and sources
  // on, each mark leaves a chip (`tracker`, since 0.99.14).
  const citedFiles = [...prepared.plan.inline, ...prepared.plan.searchable];
  const { markers, sourcesOn } = markersOf(options);
  const hides = markers !== "keep" && citedFiles.length > 0;
  const tracker = hides
    ? new SourceTracker({
      documents: citedFiles,
      evidence,
      shownAsRows,
      ...(sourcesOn && events.active ? { onCitation: (anchor: CitationAnchor, sources: CitedSource[]) => events.emit({ type: "citation", requestId: anchor.requestId, anchor, sources: (options.eventResults === true ? sources : withoutQuotes(sources)) as CitedSource[] }) } : {}),
      shownLength: () => shownText.length,
      ...(signal ? { signal } : {}),
    })
    : undefined;
  // The documents whose card the hook changed: their sources are marked redacted (CARD-HOOK).
  for (const id of cardsRedactedOf(prepared)) tracker?.markRedacted(id);
  // The documents a mark may name: each by its name or its ID, a workbook with its sheets.
  const nameOf = new Map(citedFiles.map((meta) => [meta.id, meta.name]));
  const scanner = citedFiles.length > 0
    ? new MarkScanner(new MarkReader(citedFiles.map((meta) => {
      const sheets = sheetNamesOf(meta);
      return { id: meta.id, name: meta.name, ...(sheets ? { sheets } : {}) };
    })))
    : undefined;
  /** Parentheses that hold marks alone go, in the text shown: "x ([[a.txt:L3]])." is shown as "x [[a.txt:L3]]." would be. */
  const parentheses = new OwnParentheses();
  /** What the model read of the files, for the chips: the lines of the round, for quotes, and what `aggregate_table` computed. */
  const readByModel = (round: ModelToolRound) => tracker?.addRound(round);
  if (tracker) {
    if (numbered) for (const meta of prepared.plan.inline) tracker.addWhole(meta, prepared.blocks.get(meta.id) ?? "");
    for (const message of messages) if (isRound(message)) readByModel(message);
  }
  let shownText = "";
  /** Each request's purpose, for its text events: told when `remarks` is given (0.99.17), so that apps that set nothing get 0.99.16's events. */
  const purposeOf = new Map<string, RequestPurpose>();
  const tagged = options.remarks !== undefined;
  const show = (delta: string, requestId: string) => {
    if (!delta) return;
    // Where the delta starts in the shown text (0.99.18): a page that missed events places it right.
    const at = shownText.length;
    shownText += delta;
    options.onText?.(delta);
    const purpose = tagged ? purposeOf.get(requestId) : undefined;
    events.emit({ type: "text", requestId, delta, at, ...(purpose ? { purpose } : {}) });
  };
  /** The chips of the answer so far: the last one's number. */
  let labels = 0;
  /** "remove": a mark was just taken out, and nothing shown since. */
  let afterMark = false;
  /** "remove": a comma or semicolon right after a mark taken out, held until what follows is known: before another mark it goes with it ("x [[a:L1]], [[a:L2]]." is shown as "x."). */
  let heldSeparator = "";
  /** The file name a mark is shown with ("keep"): its one document's name, also when it wrote the ID; none for a mark that names no file. */
  const shownFile = (mark: CitationMark): string | undefined => (mark.file === undefined ? undefined : mark.ids.length === 1 ? nameOf.get(mark.ids[0]!) ?? mark.file : mark.file);
  /** What the scanner settled, shown as `markers` says, and its marks given to the tracker as chips. */
  const fromScanner = (pieces: MarkPiece[], requestId: string, last: boolean) => {
    let out = "";
    const chips: Array<{ mark: CitedMark; at: number; label: number }> = [];
    for (const piece of pieces) {
      if ("text" in piece) {
        if (afterMark && !heldSeparator && /^[,;،]$/u.test(piece.text)) {
          heldSeparator = piece.text;
          continue;
        }
        out += heldSeparator + piece.text;
        heldSeparator = "";
        afterMark = false;
        continue;
      }
      const { mark } = piece;
      if (markers === "keep") {
        out += piece.before + markInBrackets(mark, shownFile(mark));
        continue;
      }
      // The mark goes with the spaces before it, and with a separator that stood between it and the mark before.
      heldSeparator = "";
      const at = shownText.length + out.length;
      const label = ++labels;
      if (markers === "token") out += `${TOKEN_OPEN}${label}${TOKEN_CLOSE}`;
      else afterMark = true;
      chips.push({ mark: { span: [piece.start, piece.end], ids: mark.ids, ...(mark.sheet !== undefined ? { sheet: mark.sheet } : {}), places: mark.places }, at, label });
    }
    if (last) {
      out += heldSeparator;
      heldSeparator = "";
      afterMark = false;
    }
    show(out, requestId);
    tracker?.addAnchors(chips, requestId);
    tracker?.settle();
  };
  const emit = (delta: string, requestId: string) => {
    text += delta;
    if (delta) wroteText = true;
    if (!scanner) return show(delta, requestId);
    tracker?.pushRaw(delta);
    fromScanner(parentheses.push(scanner.push(delta)), requestId, false);
  };
  /** The end of a request's text: what the scanner held back is shown, unless the question was stopped. */
  const release = (requestId: string) => {
    if (!scanner) return;
    const rest = [...parentheses.push(scanner.flush()), ...parentheses.flush()];
    if (signal?.aborted) return;
    fromScanner(rest, requestId, true);
  };
  /** Where the text stands now: a take-back of the request about to begin goes back here. */
  const markOf = (): TextMark => ({ text: text.length, shown: shownText.length, labels, ...(scanner ? { marks: scanner.memory() } : {}) });
  /**
   * Takes back the text of request `requestId`, to where it stood at `mark` (`keepChars` is
   * `mark.shown`): its chips and the sources only they open go, and the scanner of marks goes back
   * to where it was (0.99.17, E16).
   */
  const takeBack = (mark: TextMark, requestId: string) => {
    text = text.slice(0, mark.text);
    shownText = shownText.slice(0, mark.shown);
    labels = mark.labels;
    afterMark = false;
    heldSeparator = "";
    parentheses.reset();
    tracker?.dropRequest(requestId, mark.text);
    if (scanner && mark.marks) scanner.rewind(mark.marks);
  };
  /** The remarks of the question (`AskResult.remarks`), those of a first try planned again included. */
  const remarks: AnswerRemark[] = (state.remarks ??= []);
  /**
   * The text of a request that went on to call tools, or asked again for its answer, is a remark
   * (LOOP-2, E16): told in a notice at its end. Under `remarks: "hide"` it is taken back.
   */
  const remark = (requestId: string, mark: TextMark) => {
    remarks.push({ requestId, text: shownRemark(shownText.slice(mark.shown), mark.text > 0) });
    if (options.remarks !== "hide") {
      events.emit({ type: "notice", code: "remark", message: texts.notice({ code: "remark", hidden: false }), display: "none", requestId });
      return;
    }
    events.emit({ type: "notice", code: "remark", message: texts.notice({ code: "remark", hidden: true }), display: "none", requestId, discardText: true, keepChars: mark.shown });
    takeBack(mark, requestId);
  };
  /**
   * A step can quote what the model sent: it is made one line of plain text before anyone sees it.
   * A step that is not a tool call's is also a notice, with that code. Returns the line.
   */
  const step = (line: string, code?: NoticeCode): string => {
    const plain = stepLine(line);
    steps.push(plain);
    options.onStep?.(plain);
    if (code) events.emit({ type: "notice", code, message: plain, display: "step" });
    return plain;
  };
  /** Short-lived status that is also a notice. */
  const activity = (code: NoticeCode, message: string) => {
    options.onActivity?.(message);
    events.emit({ type: "notice", code, message, display: "activity" });
  };
  /** A notice that earlier versions did not show. */
  const notice = (code: NoticeCode, message: string, documentIds?: string[]) => events.emit({ type: "notice", code, message, display: "none", ...(documentIds ? { documentIds } : {}) });
  /** The question's last turn of the user, for the language of the words below. */
  const question = [...options.messages].reverse().find((message): message is ChatTurn => message.role === "user" && typeof (message as Partial<ChatTurn>).text === "string")?.text;
  /** "citations_only" is told once a question. */
  let citationsOnlySaid = false;
  /**
   * An answer of a request made only of citation marks, which were taken out (LOOP-10, since
   * 0.99.13): what was shown of it (`shownFrom` on) has no letter, digit or symbol. The lines it
   * cited are shown in words after it ("line 8", "שורה 8"), and a "citations_only" notice says so.
   * `written` is what the model wrote in the request: its citations are read from it, as
   * `AskResult.citations` reads them from the whole text, which is unchanged.
   */
  const citationsOnly = (written: string, shownFrom: number, requestId: string) => {
    const before = shownText.slice(shownFrom);
    if (!hides || signal?.aborted || !showsNothing(before)) return;
    const names = Object.fromEntries(citedFiles.map((meta) => [meta.id, meta.name]));
    // A citation with no file found names a workbook when every file of the question is one.
    const workbooks = new Set(citedFiles.filter((meta) => meta.format === "xlsx").map((meta) => meta.id));
    const inWorkbook = ({ documentId }: LineCitation) => (documentId !== undefined ? workbooks.has(documentId) : citedFiles.length > 0 && workbooks.size === citedFiles.length);
    // A mark may name its file by the document ID: neither a name nor an ID is a word of the answer.
    const words = linesInWords(checkCitations(written, [], names).cited ?? [], hebrewWords(written, question, citedFiles.flatMap((meta) => [meta.name, meta.id])), inWorkbook);
    if (!words) return;
    // Not glued to what is left of the request ("." of "[[contract.txt:L2]]."): a space between.
    const shown = before && !/\s$/u.test(before) ? ` ${words}` : words;
    show(shown, requestId);
    if (citationsOnlySaid) return;
    citationsOnlySaid = true;
    notice("citations_only", texts.notice({ code: "citations_only" }));
  };
  /** The documents of the question, by ID: their names and formats, for the citations of the answer. */
  const documents = [...prepared.plan.inline, ...prepared.plan.searchable];
  const citationsOf = (): CitationCheck => {
    const names: Record<string, string> = {};
    const formats: Record<string, DocumentFormat> = {};
    for (const meta of documents) {
      names[meta.id] = meta.name;
      formats[meta.id] = meta.format;
    }
    // A document sent whole was shown, every line of it (its evidence comes first and says so),
    // and a whole-file read read every line: those from 1 to its last. A line past the end of the
    // file is not supported.
    const linesOf = new Map(documents.map((meta) => [meta.id, meta.lines]));
    const bounded = (entry: Evidence): Evidence => {
      const lines = linesOf.get(entry.documentId);
      return entry.whole === true && !entry.lines && typeof lines === "number" && Number.isFinite(lines) ? { ...entry, lines: lines >= 1 ? [[1, Math.trunc(lines)]] : [] } : entry;
    };
    return checkCitations(text, evidence.map(bounded), names, formats);
  };
  /** The documents of the evidence (files sent whole included) and of the sources, in that order. */
  const usedDocuments = (): string[] => [...new Set([
    ...evidence.map((entry) => entry.documentId),
    ...(sourcesOn && tracker ? [...tracker.sources.values()].flatMap((source) => (typeof source.documentId === "string" ? [source.documentId] : [])) : []),
  ])];
  /**
   * The chips of the answer and what they open, and the talk of lines left (0.99.14): with sources
   * "off", none. An anchor still waiting for the end of its line is settled with what is in hand,
   * and told in no event: a result made before the end (a partial one) carries what was made.
   */
  const sourcesOf = (): Pick<AskResult, "anchors" | "sources" | "lineTalk"> => {
    tracker?.settle(true, true);
    return {
      anchors: sourcesOn && tracker ? tracker.anchors.map((anchor) => ({ ...anchor, sources: [...anchor.sources] })) : [],
      sources: sourcesOn && tracker ? [...tracker.sources.values()].map((source) => structuredClone(source)) : [],
      ...(tracker && scanner ? { lineTalk: tracker.lineTalk(shownText, { characters: Math.max(scanner.holds().characters, parentheses.most()), times: scanner.holds().times }) } : {}),
    };
  };

  return {
    steps,
    evidence,
    refusedReads,
    shownAsRows,
    remarks,
    tracker,
    scanner,
    markers,
    documents,
    purposeOf,
    emit,
    release,
    markOf,
    remark,
    step,
    activity,
    notice,
    citationsOnly,
    readByModel,
    citationsOf,
    sourcesOf,
    usedDocuments,
    /** What the model wrote in this question. */
    get text() {
      return text;
    },
    /** What the user was shown of it. */
    get shownText() {
      return shownText;
    },
    /** Whether the model wrote text in this question, taken back since or not. */
    get wroteText() {
      return wroteText;
    },
    /** A filtered answer that is dropped (`filteredAnswer: "drop"`): none of its text or chips stays. */
    drop() {
      text = "";
      shownText = "";
      tracker?.clear();
    },
  };
}

/** The answer's text of a question, as its other units use it. */
export type AnswerText = ReturnType<typeof answerText>;
