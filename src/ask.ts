// The tool loop, for any model: plan the documents, offer the tools, run the calls within the
// limits of the request, and end with an answer. A provider is an adapter (see model.ts).
// Since 0.99.17 `ask()` reads as the steps of a question, and its parts are units of their own:
// the plan (src/ask-plan.ts), the answer's text (src/ask-text.ts), the conversation and its room
// (src/ask-conversation.ts), the model requests (src/ask-requests.ts), the budget
// (src/ask-budget.ts) and one tool turn (src/ask-turn.ts).
import { conversation, type Conversation } from "./ask-conversation.js";
import { questionBudget } from "./ask-budget.js";
import { planQuestion, Replan, type Carried, type QuestionPlan, type RunState } from "./ask-plan.js";
import { modelRequests, type ModelRequests } from "./ask-requests.js";
import { answerText, type AnswerText } from "./ask-text.js";
import { openTools, runToolTurn, type LoopState, type Question } from "./ask-turn.js";
import { documentRef, eventResultOf } from "./event-visibility.js";
import { eventErrorOf, EventEmitter, eventStream, newRunId, type AskEvent, type EventStream, type RequestRole } from "./events.js";
import type { CitationCheck } from "./citations.js";
import type { CitationAnchor, CitationMarkers, CitedSource, LineTalk, SourcesMode } from "./sources.js";
import { stubResult, type Evidence, type RefusedRead } from "./evidence.js";
import type { LargeFiles } from "./library.js";
import {
  checkToolTurnVersion,
  DocumentsNotFoundError,
  TOOL_TURN_VERSION,
  type ChatMessage,
  type ModelAdapter,
  type ModelReply,
  type ModelRequest,
  type ToolCall,
  type ToolTurn,
  type UsageTotals,
} from "./model.js";
import { DocumentScopeError, DocumentStoreError } from "./errors.js";
import { inlineInstruction } from "./plan.js";
import { validQuestionId } from "./question-id.js";
import { isRound } from "./request-meter.js";
import type { RetryOptions } from "./retry.js";
import { estimateTokens, jsonBytes } from "./text.js";
import type { AnswerRemark, Budget, DocumentPlan, DocumentScope, HistoryOptions, PartReadHook, RemarksMode, ToolFile, ToolResult, UiTexts } from "./types.js";
import { inSpan, type WithSpan } from "./spans.js";
import { textsOf } from "./ui-texts.js";
import { needsStandIn } from "./workbook-view.js";

/**
 * Sent (invisibly to the user) when the model must stop using tools and answer. Since 0.99.17 it
 * asks "with citations", no longer "with line citations": the system text says in which form.
 */
export const FINAL_ANSWER_REQUEST = "Stop using tools now. Answer my question using only what the tools returned above, with citations. Say plainly what you could not find. Answer in the language of my question.";
/**
 * The same, when files were also sent whole and the tools can read them or their lines are
 * numbered: what they say is part of the answer too, not only what the tools returned. New in
 * 0.10.0. Not exported from the package.
 */
export const FINAL_ANSWER_WITH_FILES = "Stop using tools now. Answer my question using only the files shown in full and what the tools returned above, with citations. Say plainly what you could not find. Answer in the language of my question.";
/** The same, when the only tool was `view_pages`: the text of the files is in the prompt, not in tool results. */
export const FINAL_ANSWER_AFTER_PAGES = "Stop using tools now. Answer my question from the text of the files and the pages you looked at. Say plainly what you could not see or find. Answer in the language of my question.";
/**
 * Sent when no tool ran (an explorer model called none, the first reply was empty, or no turn was
 * left for tools), so there is no tool result to answer from.
 */
export const FINAL_ANSWER_WITHOUT_TOOLS = "Answer my question now, from what is in this conversation. No tools are available for this reply: if the answer needs a part of a file that is not shown here, say so plainly. Answer in the language of my question.";
/**
 * Added to the system instruction of an explorer model's requests: it gathers what the answer
 * needs, and the other model writes the answer.
 */
export const EXPLORER_INSTRUCTION = "You only gather material in this conversation: another model writes the answer. It sees this conversation and what your tool calls returned, not what you thought or wrote. So call the tools until their results hold everything the answer needs from the files. Then, or at once if no tool is needed, reply with the single word DONE instead of an answer.";

/** The least ceiling on the input tokens of a question: see src/budget.ts. */
export { DEFAULT_INPUT_TOKENS } from "./budget.js";

/** The limits of one question. */
export type AskLimits = {
  /**
   * The most model requests of the chat for one question, counting the answer. Tools can run in
   * all but the last: if the model is still calling tools then, the last request must be answered
   * in text. Defaults to 12. With an explorer model the answer is always a request of its own, so
   * the explorer has one less than this. An answer that comes back without text is asked for once
   * more, and that request can be one past this.
   */
  toolTurns?: number;
  /**
   * The most tool calls of one model turn that are run. A turn with more gets an error for each
   * of the others, which tells the model to send it again if it is still needed. Defaults to 8.
   */
  callsPerTurn?: number;
  /**
   * How many times each document may be read whole (`analyze_whole_document`) for one question.
   * One read of a large file is up to `maxMapChunks` model requests. Defaults to 1; 0 refuses
   * every whole-file read.
   */
  wholeDocumentReads?: number;
  /**
   * A ceiling on the input tokens of one question, over all its requests, whole-file part reads
   * included, in the models' own tokens. Before each tool request the loop looks ahead: when what
   * was spent, that request and the answer's request would pass it, no more tools run and the next
   * request is the answer. A whole-file read that would pass it is refused. A request whose
   * provider reports no input counts by the library's estimate (`UsageTotals.estimatedInputTokens`).
   * Unset (since 0.10.0): the larger of `DEFAULT_INPUT_TOKENS` and `toolTurns` times the estimate
   * of the question's first request, plus room for its whole-file reads: as many as
   * `wholeReadsPerQuestion` and the documents allow, each at the price of the dearest one.
   * `Infinity`: no ceiling, as before 0.10.0.
   */
  inputTokens?: number;
  /** The same ceiling, on the number of model requests: the chat's and the part reads' together. */
  requests?: number;
  /**
   * How many whole-file reads (`analyze_whole_document`) one question may make over all its
   * documents, next to `wholeDocumentReads` for each one. A read that sent requests counts, one
   * that failed among them. Defaults to 2; `Infinity` keeps the rule of 0.9, one read of each
   * document. New in 0.10.0.
   */
  wholeReadsPerQuestion?: number;
  /**
   * A soft deadline for the answer, in milliseconds from the call (E23): near it no new tool turn,
   * whole-file read or part read starts, and the answer is written from what was found, saying what
   * was not read. The answer's own request may end past it. Unset: no deadline. New in 0.99.17.
   */
  answerWithinMs?: number;
};

export type AskOptions = {
  files: LargeFiles;
  /**
   * The model that answers. With an `explorer` it only writes the answer, from what the explorer's
   * tool calls returned. Without one it does both.
   */
  model: ModelAdapter;
  /**
   * A second model that explores the documents: it makes the tool calls (search, read, look at
   * pages) and reads a whole file in parts. It may be of another provider than `model`. Left out,
   * or the same adapter as `model`: one model does both. Since 0.10.0 it is not used when no file
   * is searched and the tools are there for tables sent whole: `model` runs them.
   */
  explorer?: ModelAdapter | undefined;
  /** Documents this conversation may use. Where their text or cards go: see `documentPlacement`. */
  documentIds: string[];
  /**
   * Where document text and cards are added. "first" (the default) puts them at the start of the
   * first user turn, where they stay as the conversation grows, so a provider's prompt cache can
   * reuse them on every follow-up question. "last" appends them to the latest user turn; the
   * document then moves on every turn and is billed in full each time.
   */
  documentPlacement?: "first" | "last";
  /**
   * What to do with an answer that a filter of the provider stopped (`AskResult.finish`
   * "filtered"): "keep" (the default) keeps its text, as in 0.9; "drop" gives `answered: false` and
   * `text: ""`. Text already sent through `onText` and `text` events cannot be taken back: the
   * "answer_filtered" notice then says `discardText`, before `run.finish`. New in 0.10.0.
   */
  filteredAnswer?: "keep" | "drop";
  /**
   * Called with the result of every tool call that ran, before the model, the evidence, the steps
   * and the events get it: return `{ result }` to send another result (it is sent with
   * `redacted: true`, and the call's outcome is "redacted"), `{ reject: "why" }` to send
   * `{ error: "why" }` in its place (outcome "refused"), or undefined to keep it. What it throws, or
   * a value of another shape, ends the question. Each call's hook is called as soon as its result
   * is in, so those of one turn may run at the same time; the verdicts are applied in call order,
   * and what they let through is then fitted to the room in the request. The parts of a whole-file
   * read go to the model that reads them, not through this. New in 0.10.0.
   *
   * Since 0.99.17 the card of each file searched with the tools goes through it too, before the
   * model gets it (CARD-HOOK, decision 79): a card's first lines, outline and profiles are text of
   * the document. Its context is then shaped like that of a `get_document_overview` call, with
   * `card: true` (`CardContext`); return undefined for `context.card` to send a card as it is.
   * `{ result }` writes the card again from the fields returned, within the card's caps and with no
   * more lines or entries than it had; `{ reject }` keeps only its header, document_id, sizes, how
   * to read it and the lines made from metadata, and says why. A card it changed marks the document
   * redacted for its sources. The call for a card has no event, step or evidence.
   */
  onToolResult?: (context: ToolResultContext) => ToolResultVerdict | undefined | Promise<ToolResultVerdict | undefined>;
  /**
   * The conversation; the last message must be the user's question. Plain turns
   * (`{ role, text }`), the tool rounds an earlier question returned (`AskResult.toolTurns`), and
   * turns with parts in the provider's own form (`{ role, parts: [{ text }, { native }] }`).
   */
  messages: ChatMessage[];
  system?: string;
  /**
   * The user asking. Documents ingested with a different owner are treated as missing. Required
   * unless the library has `requireOwner: false` (since 0.99.9): documents of another owner, or
   * without one under the default, are missing.
   */
  owner?: string;
  /**
   * The scope of the question, such as [userId, chatId] (`DocumentScope`). It is passed to every
   * store call, and documents ingested with another scope are treated as missing. New in 0.9.0.
   */
  scope?: DocumentScope;
  /**
   * What to do when documents of `documentIds` are missing: expired, deleted, never ingested, or of
   * another owner or scope, which look the same. It is settled before any model request.
   * - "throw" (the default): the question fails with `DocumentsNotFoundError`, as before 0.9.0.
   * - "drop": the question is answered without them. The system instruction gets one line that says
   *   how many files are no longer available, `AskResult.missing` lists them, and a
   *   "documents_missing" notice names them. With no document left, it is a plain chat: no tools.
   * - A function, given the missing IDs, that returns what to do (`MissingDocumentsAction`): "throw",
   *   "drop", `{ retry: true }` once it has ingested them again under the same IDs, or
   *   `{ replace: { [oldId]: newId } }` for the IDs it ingested them under. A retry or replace plans
   *   the question again, once: an ID still missing then fails it with `DocumentsNotFoundError`.
   *   What the function throws fails the question.
   * New in 0.9.0.
   */
  onMissingDocuments?: "throw" | "drop" | ((missing: string[], context: MissingDocumentsContext) => MissingDocumentsAction | Promise<MissingDocumentsAction>);
  limits?: AskLimits;
  /** How a model request that failed is sent again. Defaults to three more tries, with a wait that doubles. */
  retry?: RetryOptions;
  /**
   * Budget fields for this question, in place of the library's. The budget is also made to fit
   * what the adapters say of their models (`capabilities.contextTokens`, `maxRequestBytes`).
   */
  budget?: Partial<Budget>;
  /**
   * Offer `analyze_whole_document`, which reads a whole file in many model calls. Defaults to true.
   * It is offered only when the model that uses the tools (`explorer`, or else `model`) has
   * `generateText`.
   */
  wholeDocumentAnalysis?: boolean;
  /**
   * Offer `view_pages` for PDFs whose original file is kept (`keepOriginals`), so the model can
   * look at pictures, charts and layout. Defaults to true. It is offered only when every model of
   * the question can be sent a file of the same kind (`capabilities.toolFileTypes`): one small PDF,
   * or, since 0.99.9, each page drawn as an image. It changes nothing for a library that keeps no
   * originals.
   */
  viewPages?: boolean;
  /**
   * Send small visual files sent whole (a PDF with a picture or a scanned page, a slide deck) as the
   * files themselves too, before their text, when every model of the question declares
   * `capabilities.documents` and their original is kept (`keepOriginals`). Defaults to true; it
   * changes nothing unless an adapter declares `documents`. False sends text only. A value that is
   * not true or false is a `TypeError` before any request. New in 0.99.9.
   */
  nativeDocuments?: boolean;
  /**
   * Whether the user sees the answer's citations. True (the default): each is shown in brackets,
   * "(report.docx L188-L200)", as `citationMarkers: "keep"` shows it. False: the model is asked to
   * cite all the same, and `AskResult.citations` checks and lists the citations (`cited`), but they
   * are taken out of what is shown: `onText`, the `text` events and `AskResult.text`. Since
   * 0.99.17 the model cites with marks ("[[report.docx:L188-L200]]"), read exactly: text from a
   * "[[" is held back until its "]]" or the end of its line, so that a mark never shows for a
   * moment. What is no whole mark stays as the model wrote it: brackets with other words in them,
   * a file that is not in the question, a mark inside code, and a line or row told in a sentence
   * ("line 12 of the contract says"). `AskResult.modelText` keeps the answer as the model wrote it,
   * marks included (since 0.99.13): send that back as the assistant turn. A value that is not true
   * or false is a `TypeError` before any request. New in 0.99.12.
   */
  showCitations?: boolean;
  /**
   * How the citations of the answer are shown (CIT-3), in `onText`, the `text` events and
   * `AskResult.text`. The model writes each as a mark, "[[app.log:L1203]]" (since 0.99.17):
   * - "keep" (the default): each mark in brackets with its file's name, "(app.log L1203)",
   *   "(sales.xlsx, Sales, Row 8)", as answers held them until 0.99.17. No anchors, no sources and
   *   no `citation` events.
   * - "remove": each mark taken out, with the spaces before it. Each one leaves a chip:
   *   `AskResult.anchors` and `AskResult.sources`, and a `citation` event. No citation is put
   *   into words where it stood any more: a mark is not part of a sentence.
   * - "token": as "remove", with `⟦n⟧` in each mark's place (`insertCitationTokens`), for apps that
   *   render Markdown, where an offset breaks once the text is trimmed.
   * In every one, parentheses that hold marks and nothing else go: "x ([[a.txt:L1]])." is shown
   * as "x [[a.txt:L1]]." would be.
   * `showCitations: false` is "remove", and `showCitations: true` is "keep": given both, they must
   * agree (`showCitations: false` with "token" agrees). `AskResult.modelText` keeps the model's own
   * text, with its marks, in every mode. Another value is a `TypeError` before any request. New in
   * 0.99.14.
   */
  citationMarkers?: CitationMarkers;
  /**
   * "off" for a chat that shows no chips and no previews, such as a group chat with files as
   * knowledge (CIT-17): the text is as with `citationMarkers: "remove"`, no `citation` event is
   * sent, and `AskResult.anchors` and `AskResult.sources` are empty, so no event, `run.finish`,
   * `run.error` or SSE message carries a file name, locator or quote of a source. `citations` keeps
   * its meaning, for checks on your server, and nothing sent to the model changes. With "off",
   * `citationMarkers` defaults to "remove"; "keep" or "token" (or `showCitations: true`) is a
   * `TypeError` before any request. Defaults to "on". New in 0.99.14.
   */
  sources?: SourcesMode;
  /**
   * Answer text as it arrives. The adapter streams when this is set and it can (see `streamText`).
   * Never taken back: only the events say what to take back (a notice with `discardText`).
   */
  onText?: (delta: string) => void;
  /**
   * Whether to ask the model for the answer as it is written (the adapter's streaming request).
   * Defaults to true when `onText` is given, false otherwise; `askStream` defaults it to true. With
   * it, a reply that fails after its first piece of text is not sent again. New in 0.7.0.
   */
  streamText?: boolean;
  /** Short-lived status, such as "Searching app.log for “timeout”…". */
  onActivity?: (text: string) => void;
  /** A finished step, such as "Search app.log (exact) for “timeout” — 12 matching lines". */
  onStep?: (text: string) => void;
  /**
   * Everything the question does, as typed events in order: the plan, each model request, tool
   * call, piece of text and notice, and last `run.finish` or `run.error`. The callbacks above get
   * the same strings as before. It does not change how the model is asked: without `streamText`
   * (or `onText`), the text of a reply comes in its `text` events once the reply is in. A throw
   * from it ends the question with that error (on `run.finish`, the answer is lost: `askWithFiles`
   * throws it; on `run.error`, it replaces the question's own error). `askStream` gives the events
   * as an async iterable. New in 0.7.0.
   */
  onEvent?: (event: AskEvent) => void;
  /** The `runId` of the events. Defaults to one made for the question ("run_…"). */
  runId?: string;
  /**
   * A stable ID of this question, made by the client for the turn (such as a UUID), the same when
   * the request is sent again: 1 to 128 letters, digits, ".", "_", ":" or "-", starting with a
   * letter or a digit (`QUESTION_ID_PATTERN`). Every event of the question and its result carry it.
   * On its own it only labels the question; `createQuestionRegistry()` runs questions by it, so that
   * a request sent again joins the question or gets its answer. Never sent to the model. Another
   * value is a `TypeError` before any request. New in 0.99.9.
   */
  questionId?: string;
  /**
   * Put each tool result in its `tool.end` event (`result`), and the tool rounds in the result that
   * `run.finish` and `run.error` carry (`toolTurns`). Off by default: results hold the text of the
   * documents, and events are often sent on to a browser. Either way, since 0.99.13 the `error` and
   * `step` of a call whose error quotes the document (a table's column names, a workbook's sheet
   * names) say it in the library's words, with a count: the model and `result` have it whole.
   */
  eventResults?: boolean;
  /**
   * How `AskResult.toolTurns` holds the results of the question's tool calls. "full" (the default):
   * as the model had them. "compact": each large result replaced by the stand-in the loop sends
   * when it drops a result to make room (`compactToolTurns`), so that a stored question takes a few
   * hundred bytes a call. A later question then sends those stand-ins: the model reads again what it
   * needs, at the price of a tool call. New in 0.10.2.
   */
  storeRounds?: "full" | "compact";
  /**
   * Touch the documents the question plans (`files.touch`) once less than half of their time to
   * live is left, so that a chat that still uses its files keeps them: with the default `ttlMs` of
   * 72 hours, a file used 47 hours after its upload (25 hours left) is kept for 72 hours from then,
   * and one used at 10 hours is not touched, with no store call. It is done before the first model
   * request and changes nothing that is sent. Off by default: how long files are kept is the
   * application's to say. A library of your own that is not one `createLargeFiles` made has its
   * `touch` called by the 72 hours of the default; one without `touch` is a `TypeError`, and so is a
   * store without `patchMeta`, as for `files.touch`. The touches are best effort: one that fails (a
   * store write error) leaves that document's expiry as it was, and the question goes on. A value
   * that is not true or false is a `TypeError` before any request. New in 0.99.13.
   */
  touchOnUse?: boolean;
  /**
   * How much of the history goes back to the model whole (`HistoryOptions`, E1): the tool rounds of
   * the last `fullQuestions` earlier questions and the newest `wholeReads` whole-file read results,
   * the rest as their stand-ins; `unplanned` says what becomes of documents not planned in this
   * question. Absent: every stored round as it was stored. New in 0.99.17.
   */
  history?: HistoryOptions;
  /**
   * "hide" takes the remarks a model wrote before calling tools out of `text` and `modelText`; each
   * one's `remark` notice then says `discardText` and `keepChars`, for a page that showed it.
   * "show" (the default) keeps them. Either way `AskResult.remarks` lists them. Given (either
   * value), `text` events carry their request's `purpose`, and `AskResult.remarks` is there even
   * when empty. What is sent to the model is the same. New in 0.99.17.
   */
  remarks?: RemarksMode;
  /**
   * Tracing: a function of yours that the library runs its work inside (`WithSpan`). It is called
   * for the question, for each model request (with its retries) and for each tool call that runs,
   * with what the span is of (`SpanInfo`); it starts a span, calls `run`, and ends the span when
   * `run` settles. A tracer that keeps the active span in the async context then makes your own
   * spans (the HTTP request of an adapter, a store's call) children of the right one.
   * `otelSpans(api)` of `llm-large-files/otel` makes it from the OpenTelemetry API you pass in.
   * It is given no text of a document and none of the model's words, and it changes no request.
   * A value that is not a function fails the question with a `TypeError`. New in 0.99.18.
   */
  withSpan?: WithSpan;
  /**
   * Your say on each model request of a whole-file read (`analyze_whole_document`), which
   * `onToolResult` does not see: the parts of the file go to the model inside the read, and only
   * its answer comes back as a tool result. Called twice for each request: before it is sent
   * (`stage` "request", `text` the prompt with the part's lines, or the notes) and when its reply
   * came ("reply", `text` what the model wrote). Return `{ text }` to put another text in its
   * place (to mask what a part holds), `{ reject: "why" }` to refuse the request, or nothing. A
   * part refused counts as a part that could not be read: the model is told so with your reason,
   * and the read's evidence lists its lines in `failedParts`. A hook that throws fails the
   * question with what it threw. It changes what is sent only when it returns a text. New in
   * 0.99.18.
   */
  onPartRead?: PartReadHook;
  /**
   * The words the question shows a user while it runs (`UiTexts`): the `label` of each tool call,
   * its `step`, the messages of notices, retries and whole-file read progress, what `onActivity`
   * and `onStep` get, and `AskResult.steps`. `englishTexts` by default, the words the library has
   * always used; `hebrewTexts` ships with the package, and a pack of your own spreads one of them.
   * An application with several languages passes the pack of each question's user. The error of a
   * tool call (`tool.end.error`) stays as the model was sent it, in English. None of these words
   * is sent to a model: the requests are the same whatever the pack. A value that is not a pack
   * is a `TypeError` before any request. New in 0.99.18.
   */
  texts?: UiTexts;
  signal?: AbortSignal;
};

export type AskResult = {
  /**
   * Everything the model wrote, including any remark it made before calling a tool, unless
   * `remarks` is "hide" (since 0.99.17). With an explorer model, only what the answering model wrote: the explorer's words are not shown. With
   * `showCitations: false`, without its citations in parentheses, as it was shown (since 0.99.12);
   * a request that showed nothing but citations shows the lines they cite in words instead ("line
   * 8", since 0.99.13).
   */
  text: string;
  /**
   * What the model wrote, as it wrote it: `text` with its citations, whatever `showCitations` says.
   * Equal to `text` when nothing was hidden or put in words; empty, as `text` is, for a filtered
   * answer that was dropped.
   * Send it back as the assistant turn of a later question, and show `text`: the requests of that
   * question are then those it would have with citations shown. Also in the result of `run.finish`
   * and the partial result of `run.error`, and in what `partialResultOf` gives; never in what
   * `sseMessageOf` sends to a browser, since it holds the citations that were hidden. New in 0.99.13.
   */
  modelText: string;
  /**
   * False when the reply that should be the answer had no text: the prompt was blocked, or the
   * reply was cut off or filtered before any text. A turn whose tool call could not be read is
   * not an answer either, even with text: the answer is asked for once more. With
   * `filteredAnswer: "drop"`, false for a filtered answer too. `text` may then be empty or hold
   * only an earlier remark, so show your own message instead of treating it as the answer
   * (`answerInfoOf` says which).
   */
  answered: boolean;
  /** Why the provider refused the prompt, when it did. */
  blockReason?: string;
  /** Every tool step taken, in order (also delivered through `onStep`). */
  steps: string[];
  /**
   * What the model was shown: first each file sent whole, in the order of its block (`tool`
   * "inline", every line, `whole: true`, no `callId`; since 0.10.0), and, right after the entry of
   * a file whose uploaded file was sent too, one with `tool` "original" and every page in `pages`
   * (no `lines`, no `whole`; since 0.99.9); then what each tool call showed, the document and the
   * lines or pages, in call order.
   */
  evidence: Evidence[];
  /**
   * The tool calls that showed the model less than they asked for, or nothing, in call order: those
   * refused (a limit of the question, a tool it does not have, a `{ reject }` of `onToolResult`),
   * those whose result your `onToolResult` replaced ("redacted"), those that returned an error, and
   * those not run (more calls in a turn than `limits.callsPerTurn`). Each names the tool, the
   * document, the call and the time: no text of a document. With `evidence`, it is what an audit
   * record holds (`auditRecordOf`). Absent when there is none. In `run.finish` and `run.error` for
   * `onEvent`; `sseMessageOf` does not send it to a browser. New in 0.99.18.
   */
  refusedReads?: RefusedRead[];
  /**
   * The tool rounds of this question as plain JSON. Kept with the conversation and passed back in
   * `messages` between this question and its answer, they let a later question use what was
   * found here. Pages that were shown are not in them: only that they were.
   */
  toolTurns: ToolTurn[];
  /** Which documents went in whole and which were searched. */
  plan: DocumentPlan;
  /**
   * The documents of `documentIds` that were missing, and that the question was answered without
   * (`onMissingDocuments` "drop"). Absent when none was. New in 0.9.0.
   */
  missing?: string[];
  /** The budget the question ran with: the library's, fitted to the models. */
  budget: Budget;
  /** Model requests made for the chat itself, an explorer model's among them (whole-document part reads not included). */
  turns: number;
  finishReason?: string;
  /** Tokens and requests of the whole question, part reads included, in all and for each model. */
  usage: UsageTotals;
  /** The provider's own usage object of the last chat response, as it came. */
  lastUsage?: Record<string, unknown>;
  /**
   * How the reply whose text is the answer ended (`ModelReply.finish`), or the last reply of the
   * chat when none answered. Absent when the adapter does not say. A "filtered" or "cut" answer
   * also has an "answer_filtered" or "answer_cut" notice. New in 0.10.0.
   */
  finish?: ModelReply["finish"];
  /**
   * The citations of the answer, checked against what the tools showed (`checkCitations`): a
   * document sent whole counts as shown. Set when the question had documents. Read from the
   * answer as the model wrote it (`modelText`), by its marks, and listed in `cited`. New in 0.10.0.
   */
  citations?: CitationCheck;
  /**
   * `AskOptions.questionId`, when the question had one. Also in the result of `run.finish` and the
   * partial result of `run.error` (`EventResult`), and in what `partialResultOf` gives. New in
   * 0.99.9.
   */
  questionId?: string;
  /**
   * Where each chip goes in `text`, in order (CIT-2): one for each citation mark `citationMarkers`
   * "remove" or "token" took out. Empty with `sources: "off"`, and absent with "keep". Also in
   * `run.finish`, in `run.error`'s partial for `onEvent`, and in what `sseMessageOf` sends for
   * `run.finish`. New in 0.99.14.
   */
  anchors?: CitationAnchor[];
  /**
   * What each chip opens (CIT-2): the file and where the cited lines are in it, one entry per
   * distinct citation, in the order first cited. A `quote` only from what the model was sent. Empty
   * with `sources: "off"`, absent with "keep". In events without quotes unless `eventResults` is
   * true; never with quotes in what `sseMessageOf` sends. New in 0.99.14.
   */
  sources?: CitedSource[];
  /**
   * What talk of lines is left in `text` after the citations were taken out (CIT-6): counts and
   * hashes for your logs. With "remove" or "token" only. In `run.finish` and `run.error` for
   * `onEvent`, never in what `sseMessageOf` sends. New in 0.99.14.
   */
  lineTalk?: LineTalk;
  /**
   * The documents the answer used: those it was shown (`evidence`, files sent whole included) and
   * those its sources open (E10). IDs only: in `run.finish` and in what `sseMessageOf` sends. Store
   * it on the assistant turn (`ChatTurn.usedDocumentIds`) so that a later question can forget the
   * answer once one of them is removed. New in 0.99.17.
   */
  usedDocumentIds?: string[];
  /**
   * The remarks of the answer (E16): text a model wrote in a request that went on to call tools (or
   * whose tool call could not be read, or a draft answer asked for again), as it was shown, by
   * request. In `text` too unless `remarks` is "hide". There when the answer has one, and always
   * when `remarks` is given. Model text, as `text` is: in `run.finish` and in what `sseMessageOf`
   * sends. New in 0.99.17.
   */
  remarks?: AnswerRemark[];
};

/**
 * What `AskOptions.onToolResult` is given: the call and its result, as the tool returned it (before
 * it is fitted to the room in the request), the document it names, who asks, and a signal that
 * aborts when the question is stopped or fails. New in 0.10.0. Since 0.99.10 also `files`: the files
 * the call hands the model next to its result (the pages of `view_pages`, as a PDF or as images),
 * present when there is at least one. Since 0.99.17 `card: true` on the card of a searched file,
 * which goes through the hook too (see `CardContext`); absent on a tool call's result.
 */
export type ToolResultContext = { call: ToolCall; result: ToolResult; files?: ToolFile[]; documentId?: string; owner?: string; scope?: DocumentScope; signal: AbortSignal; card?: true };

/**
 * What `AskOptions.onToolResult` returns: `{ result }` sends that result in place of the tool's,
 * and `{ reject }` sends `{ error: reject }`. Undefined keeps the tool's result. New in 0.10.0.
 * Neither verdict sends the call's files (the pages of `view_pages`): the hook cannot mask them, so
 * a replacement goes without them unless it says `keepFiles: true` (since 0.99.10; before, a
 * replacement was sent with the pages of the result it replaced).
 */
export type ToolResultVerdict = { result: ToolResult; keepFiles?: boolean } | { reject: string };

/**
 * What a hook is given for a card (`AskOptions.onToolResult`, `PrepareOptions.onCard`): a context
 * shaped like that of a `get_document_overview` call, with `call.id` "card" and `card: true`. Its
 * result holds the parts of the card that are text of the document:
 * `{ document, format, first_lines, outline, log_profile?, table_profile? }`. New in 0.99.17.
 */
export type CardContext = ToolResultContext & { card: true };

/**
 * What `AskOptions.onMissingDocuments` says to do with the documents that are missing:
 * - "throw": fail the question with `DocumentsNotFoundError`;
 * - "drop": answer it without them;
 * - `{ retry: true }`: plan it again with the same IDs, under which the documents were ingested again;
 * - `{ replace: { [oldId]: newId } }`: plan it again with each new ID in place of its old one.
 * New in 0.9.0.
 */
export type MissingDocumentsAction = "throw" | "drop" | { retry: true } | { replace: Record<string, string> };

/** What a function of `AskOptions.onMissingDocuments` is told besides the IDs: who asks, and the question's signal. New in 0.9.0. */
export type MissingDocumentsContext = { owner?: string; scope?: DocumentScope; signal?: AbortSignal };

/**
 * Stored tool rounds (`AskResult.toolTurns`) made small: each result that is large is replaced by
 * the stand-in the loop sends when it drops a result to make room (`stubResult`): the document, the
 * lines or pages it showed, a search's query and total, the largest groups of a count, and a note
 * that it was dropped. Errors and small results stay as they are. Copies: the turns given are not
 * changed. For rounds stored by `storeRounds: "full"`, or by an earlier version. New in 0.10.2. A
 * round of a newer version is a `TypeError`, as in `askWithFiles` (since 0.99.9). Since 0.99.17 a
 * result that shows a workbook as the tools showed it until 0.99.15, with numbered row lines
 * ("12| Row 7: | East |"), is replaced by its stand-in, however small (`needsStandIn`).
 */
export function compactToolTurns(turns: readonly ToolTurn[]): ToolTurn[] {
  for (const turn of turns) checkToolTurnVersion(turn);
  return turns.map((turn) => ({
    ...turn,
    calls: turn.calls.map((call) => {
      const { result, ...rest } = call;
      // A result that shows a workbook as the tools did until 0.99.15: its stand-in, however small.
      return { ...rest, result: stubResult(rest, result, needsStandIn(result, rest)) ?? result };
    }),
  }));
}

/**
 * What the question had found when it failed, by the error it threw: see `partialResultOf`. With
 * the question it came from, and no result once a second question threw the same error.
 */
const partialResults = new WeakMap<object, { owner: RunState; result: AskResult | undefined }>();

/**
 * Keeps what the question run with `owner` had done when it threw `error`. The same error can be
 * thrown by several questions: the reason of a signal they share (`AbortSignal.any` passes the
 * reason on as it is). Then `partialResultOf` gives none of them a result for it, rather than one
 * question's tool rounds and usage for another's. The question's own `run.error` still has its own.
 */
function keepPartial(error: unknown, owner: RunState, result: AskResult): void {
  if (error === null || typeof error !== "object") return;
  owner.failed = { error, result };
  const kept = partialResults.get(error);
  const shared = kept !== undefined && (kept.owner !== owner || kept.result === undefined);
  partialResults.set(error, { owner, result: shared ? undefined : result });
}

/**
 * What a question that failed had done before it failed: its tool steps, evidence, tool rounds and
 * usage, with `answered: false`. `askWithFiles` throws the provider's error as it came (a
 * `ModelRequestError` that was not worth sending again, or still failed after the retries); this
 * gives what was found and paid for until then, so that an application can keep the tool rounds
 * with the conversation and count the usage. Undefined for an error that did not come from a
 * question under way (a document that is missing, a budget that does not work).
 */
export function partialResultOf(error: unknown): AskResult | undefined {
  return error !== null && typeof error === "object" ? partialResults.get(error)?.result : undefined;
}

/** Sent, once, after a tool turn whose call could not be read. Not kept in the conversation. */
const MALFORMED_CALL_NUDGE = "Your last reply tried to call a tool, but the call could not be read. Call the tools again, with arguments that match their declarations, or answer if you already have enough.";
const MALFORMED_EXPLORER_NUDGE = "Your last reply tried to call a tool, but the call could not be read. Call the tools again, with arguments that match their declarations, or reply DONE if the results above already hold what the answer needs.";
/** Sent, once, after a first reply that was empty. Not kept in the conversation. */
const EMPTY_REPLY_NUDGE = "Your last reply was empty. Use the tools to read the files the question is about, or answer the question.";
const EMPTY_EXPLORER_NUDGE = "Your last reply was empty. Call the tools to gather what the answer needs from the files, then reply DONE.";
/**
 * Sent, once, after a reply to the answer's request that had no text: it was empty, or held a tool
 * call that the model was told not to make. Not kept in the conversation.
 */
const ANSWER_AGAIN_NOTE = "Your last reply had no text. No tool can be called in this reply: write the answer now, in text, from what is above.";
/** The most such second tries in one question, the answer's included. */
const MOST_NUDGES = 2;

/**
 * Answers a chat turn about large documents with any model that has an adapter.
 * Documents that fit go into the prompt whole; otherwise the model gets search and read tools and
 * this runs the tool loop, ending with a request that must be answered in text, so there is always
 * an answer. With an `explorer`, that model runs the tool loop and `model` writes the answer.
 */
export async function askWithFiles(options: AskOptions): Promise<AskResult> {
  // An ID that is not one stamps nothing: the question ends with its TypeError, after run.start.
  const questionId = validQuestionId(options.questionId);
  const events = new EventEmitter<AskEvent>(options.runId ?? newRunId(), options.onEvent, questionId);
  const state: RunState = { events, requests: 0, calls: 0, budgetSaid: false };
  try {
    if (events.active) {
      // Always first, whatever the options hold: they are checked after it, and a question whose
      // options do not work ends with run.error like any other.
      const { model, explorer, documentIds } = options as Partial<AskOptions>;
      const other = explorer && explorer !== model ? explorer : undefined;
      events.emit({
        type: "run.start",
        models: { answer: model?.id ?? "", ...(other ? { explorer: other.id } : {}) },
        documentIds: Array.isArray(documentIds) ? [...documentIds] : [],
      });
    }
    // Inside the application's span, when it traces (`withSpan`, 0.99.18): every request and tool
    // call of the question is its child. Without one, as it is.
    const result = await inSpan(options.withSpan, () => {
      const { model, explorer, documentIds } = options as Partial<AskOptions>;
      const other = explorer && explorer !== model ? explorer : undefined;
      return { kind: "question", runId: events.runId, ...(questionId !== undefined ? { questionId } : {}), model: model?.id ?? "", ...(other ? { explorer: other.id } : {}), documents: Array.isArray(documentIds) ? documentIds.length : 0 };
    }, async (span) => {
      const answer = await askPlanned(options, state);
      span.set({ answered: answer.answered, turns: answer.turns, usage: answer.usage, ...(answer.finish !== undefined ? { finish: answer.finish } : {}), ...(answer.finishReason !== undefined ? { finishReason: answer.finishReason } : {}) });
      return answer;
    });
    if (questionId !== undefined) result.questionId = questionId;
    if (events.active) events.emit({ type: "run.finish", result: eventResultOf(result, options.eventResults === true) });
    return result;
  } catch (error) {
    // The question's own partial result, for `partialResultOf` too: never another question's.
    const own = state.failed && state.failed.error === error ? state.failed.result : undefined;
    if (own && questionId !== undefined) own.questionId = questionId;
    if (events.active) {
      // The question's own, also when another question threw the same error (a shared signal's reason).
      const partial = own ?? partialResultOf(error);
      events.emit({ type: "run.error", error: eventErrorOf(error), ...(partial ? { partial: eventResultOf(partial, options.eventResults === true) } : {}) });
    }
    throw error;
  }
}

/**
 * `askWithFiles` as a stream of its events, for a page that shows the question as it goes: see
 * `AskEvent`. Leaving the loop early (`break`) stops the question. `result` is what `askWithFiles`
 * returns. `onEvent`, when given, gets each event too, after the stream. The model is asked for
 * the answer as it is written unless `streamText` is false. `questionId` labels every event and
 * the result, as in `askWithFiles`: `createQuestionRegistry().askStream` runs a stream by it.
 * New in 0.7.0.
 */
export function askStream(options: AskOptions): EventStream<AskEvent, AskResult> {
  return eventStream<AskEvent, AskResult>((onEvent, signal) => askWithFiles({
    ...options,
    // A page that reads the events shows the text as it is written, unless told not to.
    streamText: options.streamText !== false,
    signal,
    onEvent: (event) => {
      // The stream first: a throw of the caller's listener cannot keep an event, the last one
      // included, from the stream.
      onEvent(event);
      options.onEvent?.(event);
    },
  }), { signal: options.signal });
}

/** The question, planned again once when its first requests were too large for the model. */
async function askPlanned(options: AskOptions, state: RunState): Promise<AskResult> {
  try {
    return await ask(options, undefined, state);
  } catch (error) {
    if (!(error instanceof Replan)) throw error;
    // The first requests were too large for the model, and nothing in them could be shortened: the
    // documents are planned again for the window the provider named, or a smaller one. Once. The
    // window is a limit of the model's, as one it declares: the application's budget is fitted to it.
    try {
      return await ask(options, error.carried, state);
    } catch (again) {
      // Failed before it sent anything (a budget of the application's that cannot work with the
      // smaller window): the provider's error, with what the first try found, is the one to report.
      // (The question's own record: `partialResultOf` gives nothing for an error another question threw too.)
      // (A store that failed, or a document gone, has a status since 0.9.0, but is not the model's.)
      const fromModel = (again as { status?: unknown } | null)?.status !== undefined && !DocumentStoreError.is(again) && !DocumentsNotFoundError.is(again);
      if (state.failed?.error !== again && !fromModel) {
        // Not the budget's doing (0.99.10): the question was stopped, the store failed, a document
        // went meanwhile, or its scope cannot be used. That error is thrown as it is, with what the
        // first try found. Before, the overflow was: a stop read as a question too large, and a
        // store that was down for a moment as a question that cannot be asked again.
        const own = options.signal?.aborted === true || DocumentStoreError.is(again) || DocumentsNotFoundError.is(again) || DocumentScopeError.is(again);
        const thrown = own ? again : error.overflow;
        keepPartial(thrown, state, error.partial);
        throw thrown;
      }
      throw again;
    }
  }
}

/** The result of the question as it stands. `answered`: whether it ended with an answer in text. */
function resultOf(options: AskOptions, plan: QuestionPlan, out: AnswerText, talk: Conversation, requests: ModelRequests, answered: boolean): AskResult {
  const { prepared, missing, budget, usage } = plan;
  const { messages, asked } = talk;
  const { blockReason, finishReason, lastUsage, lastReply } = requests;
  return {
    text: out.scanner ? out.shownText : out.text,
    modelText: out.text,
    answered,
    ...(blockReason ? { blockReason } : {}),
    steps: out.steps,
    evidence: out.evidence,
    // The calls that showed less than they asked for (0.99.18), for an audit: there when there is one.
    ...(out.refusedReads.length > 0 ? { refusedReads: out.refusedReads.map((one) => ({ ...one })) } : {}),
    // The rounds as the model last had them, or their stand-ins (`storeRounds: "compact"`). A
    // file cannot be kept as JSON: what is kept says that it was shown.
    toolTurns: messages.slice(asked).filter(isRound).map((round) => ({
      role: "tools" as const,
      version: TOOL_TURN_VERSION,
      calls: round.answers.map(({ call: { problem: _problem, ...call }, result: returned, files: shownFiles }) => ({
        ...call,
        result: shownFiles?.length ? stubResult(call, returned, true) ?? returned : options.storeRounds === "compact" ? stubResult(call, returned, false) ?? returned : returned,
      })),
    })),
    plan: prepared.plan,
    ...(missing.length > 0 ? { missing: [...missing] } : {}),
    budget,
    turns: requests.turns,
    ...(finishReason ? { finishReason } : {}),
    usage: usage.totals,
    ...(lastUsage ? { lastUsage } : {}),
    ...(lastReply?.finish !== undefined ? { finish: lastReply.finish } : {}),
    ...(out.documents.length > 0 ? { citations: out.citationsOf() } : {}),
    ...(out.markers !== "keep" ? out.sourcesOf() : {}),
    // R (0.99.17, E10): the documents the answer used, after the sources are settled. IDs only.
    usedDocumentIds: out.usedDocuments(),
    // Listed whenever there is one, and always when `remarks` is given (E16).
    ...(out.remarks.length > 0 || options.remarks !== undefined ? { remarks: out.remarks.map((one) => ({ ...one })) } : {}),
  };
}

/**
 * The result of a question that ends with an answer: one that a filter stopped, or that was cut
 * at the output limit, says so in a notice, before `run.finish`. A filtered answer is dropped
 * when `filteredAnswer` says so; text of it already sent is to be taken away (`discardText`).
 */
async function finishedAnswer(options: AskOptions, state: RunState, out: AnswerText, requests: ModelRequests, result: (answered: boolean) => AskResult, answered: boolean): Promise<AskResult> {
  const { signal } = options;
  const { events } = state;
  const { tracker, notice } = out;
  const { lastReply } = requests;
  const texts = textsOf(options);
  const dropFiltered = options.filteredAnswer === "drop";
  // The chips whose documents were not read yet: read within a second, then told (0.99.14). So
  // are the workbooks and CSVs whose rows the shown answer names, for `lineTalk`.
  if (tracker && !signal?.aborted) await tracker.finish(out.shownText);
  const finish = lastReply?.finish;
  if (finish === "filtered") {
    const sent = out.shownText.length > 0;
    const message = texts.notice({ code: "answer_filtered", text: !lastReply?.text.trim() ? "none" : dropFiltered ? "dropped" : "kept" });
    events.emit({ type: "notice", code: "answer_filtered", message, display: "none", ...(dropFiltered && sent ? { discardText: true as const } : {}) });
    if (dropFiltered) {
      out.drop();
      return result(false);
    }
  } else if (finish === "cut") {
    notice("answer_cut", texts.notice({ code: "answer_cut", text: Boolean(lastReply?.text.trim()) }));
  }
  return result(answered);
}

/**
 * The request that must be answered in text, once the tool turns are over: out of tool turns or
 * of room, or the last turn had no text. True when it was answered.
 */
async function closingAnswer(q: Question): Promise<boolean> {
  const { options, plan, out, talk, requests, cost, toolset, loop } = q;
  const { model } = options;
  const { prepared, numbered, toolable, searchable, system, limits, usage } = plan;
  const { activity, step, remark } = out;
  const { viewFor } = talk;
  const { send, wrote } = requests;
  const { ceiling, lookAhead, spentTokens, budgetReached } = cost;
  const { declarations } = toolset;
  activity("writing_answer", textsOf(options).notice({ code: "writing_answer" }));
  // With view_pages alone, the files are in the prompt and the pages were looked at. With the
  // text tools, the answer comes from what they returned, and from the files sent whole too when
  // their lines can be cited or their tables were counted: a model told "only what the tools
  // returned" said that a fact of a file shown in full was not there.
  const fromFiles = prepared.plan.inline.length > 0 && (numbered || toolable.length > 0);
  let closing = searchable.length === 0 && toolable.length === 0 ? FINAL_ANSWER_AFTER_PAGES : fromFiles ? FINAL_ANSWER_WITH_FILES : FINAL_ANSWER_REQUEST;
  // No tool ran (the explorer needed none, the first reply was empty, or no turn was left for
  // tools): there is no tool result to answer from. The answering model gets the explorer's
  // calls and what they returned, and nothing else of it.
  if (loop.callsAnswered === 0) closing = FINAL_ANSWER_WITHOUT_TOOLS;
  const answerRequest = (note?: string) => (): ModelRequest => ({
    system,
    messages: [...viewFor(model), { role: "user", parts: [{ text: closing }, ...(note ? [{ text: note }] : [])] }],
    tools: declarations,
    toolChoice: "none",
  });
  let reply = await send(model, answerRequest(), true, { role: "answer", purpose: "closing" });
  // A reply with no text (empty, or a tool call the model was told not to make, or one that
  // could not be read) is asked for once more, with a note that is not kept: otherwise the
  // question ends with nothing to show. Not after a refusal, a filter or another reason that
  // asking again does not mend ("other"), which would come again, nor a reply cut off at the
  // output limit with nothing in it, nor when it would pass a ceiling of the question: the
  // ceiling of input tokens looks ahead, as before each tool request, by what was spent and
  // what this request takes, as the meter counts it now. It is one of the second tries of the
  // question, and may be one request past `limits.toolTurns`, which counts the answer's first
  // request.
  const calledInstead = reply.calls.length > 0 || reply.finish === "malformed_call";
  // The text before a tool call that could not be read is a remark ("Let me look at the
  // errors."), not the answer, here as in a tool turn (0.99.10: it was taken for the answer).
  const answerOf = (reply: ModelReply) => wrote(reply) && reply.finish !== "malformed_call";
  const again = ceiling < Number.POSITIVE_INFINITY ? lookAhead(model) : 0;
  const ceilingReached = spentTokens() + again > ceiling || (limits.requests !== undefined && usage.totals.requests >= limits.requests);
  if (!answerOf(reply) && !reply.blockReason && reply.finish !== "filtered" && reply.finish !== "other" && (calledInstead || reply.finish !== "cut") && loop.nudges < MOST_NUDGES) {
    if (ceilingReached) {
      budgetReached();
    } else {
      // The draft answer asked again for is a remark (E16).
      const draft = requests.lastShown;
      if (draft?.wrote) remark(draft.requestId, draft.mark);
      loop.nudges++;
      step(textsOf(options).notice({ code: "answer_again", why: calledInstead ? "called_tool" : "empty" }), "answer_again");
      reply = await send(model, answerRequest(ANSWER_AGAIN_NOTE), true, { role: "answer", purpose: "answer_again" });
    }
  }
  return answerOf(reply);
}

/**
 * One try of a question: its plan, then one request when nothing is searched, or the tool turns
 * and the request that must be answered in text. The units are in src/ask-*.ts (since 0.99.17).
 */
async function ask(options: AskOptions, carried: Carried | undefined, state: RunState): Promise<AskResult> {
  const { model, signal } = options;
  const { events } = state;
  // The options checked, the history as it is sent, the documents planned for the models' window.
  const plan = await planQuestion(options, carried, state);
  const texts = textsOf(options);
  const { prepared, messages, meter, usage, searchable, viewable, toolable, explorer, toolModel, numbered, system, missingLine, inlineLine } = plan;
  // The answer's text, as the model writes it and as the user sees it, and the steps and notices.
  const out = answerText(options, state, plan);
  const { step, activity, notice } = out;
  // What a first try that was planned again showed is part of this question; then why it was planned again.
  out.steps.push(...carried?.steps ?? []);
  if (carried) step(carried.step, "replanned");
  if (plan.dropped.length > 0) {
    const count = plan.dropped.length;
    notice("documents_missing", texts.notice({ code: "documents_missing", count }), [...plan.dropped]);
  }
  if (events.active) events.emit({ type: "plan", inline: prepared.plan.inline.map(documentRef), searchable: prepared.plan.searchable.map(documentRef) });
  // The conversation as each model gets it, and the room its tool results have.
  const talk = conversation(plan, carried, step);
  const { viewFor, notedMessages } = talk;
  const loop: LoopState = { callsAnswered: 0, nudges: carried?.nudges ?? 0, outOfRoom: false, failing: undefined };
  // The requests of the chat. A request too large for the model is made smaller, or planned again.
  const requests = modelRequests(options, state, carried, plan, out, talk, loop, () => result(false));
  const { send, wrote } = requests;
  const result = (answered: boolean): AskResult => resultOf(options, plan, out, talk, requests, answered);
  const answer = (answered: boolean): Promise<AskResult> => finishedAnswer(options, state, out, requests, result, answered);

  // The tool calls run with a signal of their own. The question's aborts it, and so does a turn
  // that fails (a listener that threw): the calls still waiting for a slot, or running, stop. A
  // failed turn ends the question, so one signal serves every turn, with the tool set that counts
  // the whole-file reads of the question.
  const halt = new AbortController();
  const stopTools = () => halt.abort(signal?.reason);
  if (signal?.aborted) halt.abort(signal.reason);
  else signal?.addEventListener("abort", stopTools, { once: true });

  try {
    // Nothing for the tools (see `toolable` above): one request, without them.
    if (searchable.length === 0 && viewable.length === 0 && toolable.length === 0) return answer(wrote(await send(model, () => ({ system, messages }), true, { role: "answer", purpose: "direct" })));

    // The tools of the question, and what it may spend on them.
    const toolset = openTools(options, state, plan, out, halt);
    const { declarations } = toolset;
    // The requests that use the tools are the chat's own, or an explorer model's: the same
    // conversation, and a line that says what its part is.
    const toolSystem = explorer ? `${system}\n\n${EXPLORER_INSTRUCTION}` : system;
    const sentTools = JSON.stringify(declarations);
    meter.fixed.tokens += estimateTokens(sentTools) + (explorer ? estimateTokens(EXPLORER_INSTRUCTION) : 0);
    meter.fixed.bytes += Buffer.byteLength(sentTools) + (explorer ? EXPLORER_INSTRUCTION.length : 0);
    if (searchable.length > 0) activity("searching_instead", texts.notice({ code: "searching_instead", files: searchable.map((meta) => meta.name) }));
    const cost = questionBudget(options, state, plan, notice, talk, requests, toolset.tools);
    const { maxTurns, spent, budgetReached } = cost;

    let answered = false;
    // Tools run in at most maxTurns - 1 requests. The last request is the one below that must be
    // answered in text, so a model that never stops calling tools does not cost a request whose
    // calls are thrown away.
    const toolRole: RequestRole = explorer ? "explorer" : "tools";
    // The tools are there only for tables sent whole: without them, the question would be the one
    // request of 0.9. It is still that, without the tools, the line that says to count with them,
    // or a notice, when not one tool turn fits: a ceiling or a count of requests sized for that one
    // request, or `toolTurns: 1`.
    const tablesOnly = !explorer && searchable.length === 0 && viewable.length === 0;
    if (tablesOnly && (1 + (carried?.answered ?? 0) >= maxTurns || spent())) {
      const plainLine = inlineInstruction({ plan: prepared.plan }, numbered);
      const plain = [options.system?.trim(), prepared.instruction, plainLine, missingLine].filter(Boolean).join("\n\n");
      // Its estimate, for a provider that reports no usage: no declarations, its own line.
      meter.fixed.tokens += -estimateTokens(sentTools) - (inlineLine ? estimateTokens(inlineLine) : 0) + (plainLine ? estimateTokens(plainLine) : 0);
      meter.fixed.bytes += -Buffer.byteLength(sentTools) - (inlineLine ? jsonBytes(inlineLine) : 0) + (plainLine ? jsonBytes(plainLine) : 0);
      return answer(wrote(await send(model, () => ({ system: plain, messages }), true, { role: "answer", purpose: "direct" })));
    }
    const question: Question = { options, state, plan, out, talk, requests, cost, toolset, toolSystem, halt, loop };
    for (let round = 1 + (carried?.answered ?? 0); round < maxTurns && !loop.outOfRoom; round++) {
      if (spent()) {
        budgetReached();
        break;
      }
      const toolRequest = (): ModelRequest => ({ system: toolSystem, messages: viewFor(toolModel), tools: declarations, toolChoice: "auto" });
      let reply = await send(toolModel, () => toolRequest(), !explorer, { role: toolRole, purpose: "turn" });
      // A turn whose tool call could not be read, or a first reply with nothing in it, is asked
      // for once more, with a note that says what was wrong: the answer would otherwise be written
      // from the cards alone, and look like any other. The note is not kept in the conversation.
      // It is a request of the chat like any other: it takes a tool turn, and the last turn is still the answer's.
      if (reply.calls.length === 0 && loop.nudges < MOST_NUDGES && round + 1 < maxTurns && !reply.blockReason && !spent()) {
        const malformed = reply.finish === "malformed_call";
        // Not a reply that a filter, the output limit or another reason that asking again does not
        // mend ended ("other": Gemini's OTHER, LANGUAGE): it would only end the same way.
        const empty = !reply.text.trim() && loop.callsAnswered === 0 && reply.finish !== "cut" && reply.finish !== "filtered" && reply.finish !== "other";
        if (malformed || empty) {
          loop.nudges++;
          round++;
          step(texts.notice({ code: "nudged", why: malformed ? "malformed_call" : "empty" }), "nudged");
          const note = malformed ? (explorer ? MALFORMED_EXPLORER_NUDGE : MALFORMED_CALL_NUDGE) : explorer ? EMPTY_EXPLORER_NUDGE : EMPTY_REPLY_NUDGE;
          const withIt = notedMessages(note);
          reply = await send(toolModel, () => ({ system: toolSystem, messages: withIt(), tools: declarations, toolChoice: "auto" }), !explorer, { role: toolRole, purpose: "nudge" });
        }
      }
      if (reply.calls.length === 0) {
        // Text from this turn is the answer. A remark made earlier, before a tool call, is not.
        // Neither is anything an explorer model writes: the answer is asked for below. Nor the
        // remark of a turn whose tool call could not be read ("Let me look at the errors."), on
        // the last tool turn or after its nudge: the answer is asked for below.
        answered = wrote(reply) && !explorer && reply.finish !== "malformed_call";
        // Over tables sent whole alone, a reply that a filter or another reason that asking again
        // does not mend ended ("other"), or one cut at the output limit before any text, ends the
        // question, as it ends the direct request of 0.9: the request for the answer would send
        // the whole tables again, only to end the same way.
        if (tablesOnly && !answered && (reply.finish === "filtered" || reply.finish === "other" || reply.finish === "cut")) return answer(false);
        break;
      }
      await runToolTurn(question, reply, round);
    }

    // Out of tool turns or of room, or the last turn had no text (cut off, or a malformed tool call):
    // ask once more, for an answer in text. A blocked prompt would only be blocked again.
    // With an explorer model this request is always made: it is the one the answering model gets.
    if (!answered && !requests.blockReason) answered = await closingAnswer(question);
    return answer(answered);
  } catch (error) {
    // What the question found and paid for until it failed, for the application to keep. The usage is
    // a copy: a part reader that went on after the question was stopped may still report its own.
    if (!(error instanceof Replan) && error !== null && typeof error === "object") keepPartial(error, state, { ...result(false), usage: structuredClone(usage.totals) });
    throw error;
  } finally {
    signal?.removeEventListener("abort", stopTools);
  }
}
