// The plan of a question (`askWithFiles`), made before anything is sent to a model: its options
// checked, the window and the budget its models give, its history as it is sent, its documents
// planned (sent whole, or searched with the tools), and the size of what every request carries.
// One of the units `ask()` was split into in 0.99.17 (src/ask.ts): the code is the one that stood
// there, and the question's steps are read in `ask()`.
import type { AskLimits, AskOptions, AskResult, MissingDocumentsAction, MissingDocumentsContext, ToolResultVerdict } from "./ask.js";
import { oncePerCard } from "./card-hook.js";
import { clockOf, deadlineOf } from "./deadline.js";
import type { AskEvent, EventEmitter, RequestPurpose, RequestRole } from "./events.js";
import { attachedByTurn, attachmentsLine, checkTurnFields, storedNames, unplannedMode, usedByTurn, withoutUnplanned } from "./history.js";
import { boundMessages, checkedHistory, newestWholeReads } from "./history-bound.js";
import { until } from "./http.js";
import { TOUCH_ON_USE, type AccessOptions, type LargeFiles, type TouchOnUse } from "./library.js";
import { modelSlotOf } from "./limiter.js";
import { checkToolTurnVersion, DocumentsNotFoundError, laterResult, UsageMeter, type ChatMessage, type ModelAdapter, type ModelMessage, type ModelTextMessage, type ToolCall } from "./model.js";
import { nativeFile, nativeFilesLine, sharedDocuments } from "./native.js";
import { inlineInstruction } from "./plan.js";
import { preparedHere } from "./prepare.js";
import { checkQuestionId } from "./question-id.js";
import { checkRemarks } from "./remarks.js";
import { checkTexts } from "./ui-texts.js";
import { fileBytes, RequestMeter, textSize } from "./request-meter.js";
import { atStandInSize } from "./room.js";
import type { CitationMarkers } from "./sources.js";
import { estimateTokens, jsonBytes, wellFormedJson } from "./text.js";
import type { AnswerRemark, DocumentMeta, PageImageOptions, PreparedContext, ToolFile, ToolFileType, ToolResult } from "./types.js";

/**
 * What the tries of one question share for its events: where they go, and the counters of the ids
 * of its requests and tool calls, which a question planned again goes on counting.
 */
export type RunState = {
  events: EventEmitter<AskEvent>;
  requests: number;
  calls: number;
  /** True once "budget_reached" was said. */
  budgetSaid: boolean;
  /** The remarks of the question (E16). */
  remarks?: AnswerRemark[];
  /** The error the question failed with, and what it had done: for its own `run.error`. */
  failed?: { error: unknown; result: AskResult };
  /** The verdicts of the card hook, by card: the hook runs once per card per question, also when it is planned again (`oncePerCard`). */
  cardVerdicts?: Map<string, Promise<ToolResultVerdict | undefined>>;
};

/** Which model a chat request goes to, and why. */
export type RequestKind = { role: RequestRole; purpose: RequestPurpose };

/**
 * What a question that is planned again carries over from its first try: what it paid for and the
 * steps it showed, so that the totals, the ceilings of `limits` and the steps of the result count
 * them, and the window the documents are planned for now.
 */
export type Carried = {
  usage: UsageMeter;
  steps: string[];
  turns: number;
  /** Chat requests of the first try that were answered: each took a tool turn of the question. */
  answered: number;
  nudges: number;
  recoveries: number;
  contextTokens: number;
  step: string;
  /** The documents the first try planned, once `onMissingDocuments` had its say, and those it left out. */
  documentIds: string[];
  missing: string[];
  /** The history part of the first try's chat requests, in the models' tokens (E2, since 0.99.17). */
  historySpent?: number;
};

/**
 * Thrown inside a question whose first requests were too large for the model before any tool ran,
 * when nothing can be shortened: the documents are planned again for a smaller window. Never
 * leaves `askWithFiles`.
 */
export class Replan extends Error {
  constructor(readonly carried: Carried, readonly overflow: unknown, readonly partial: AskResult) {
    super("replan");
  }
}

export const count = (value: number) => Math.max(0, Math.round(value)).toLocaleString("en-US");
/** How many of a model's tokens one token of the library's estimate comes to. */
export const scaleOf = (adapter: ModelAdapter): number => (adapter.capabilities.tokenScale && adapter.capabilities.tokenScale > 0 ? adapter.capabilities.tokenScale : 1);
/** What a page costs when a model does not say: the OpenAI adapter's default. */
const DEFAULT_PAGE_TOKENS = 1_000;
/**
 * What a page costs a model, in its tokens: its `pageTokens`, or `DEFAULT_PAGE_TOKENS` when that is
 * missing or not a finite number (an adapter written in JavaScript). NaN took away the page limit
 * of the question and every count of the room left once a page was shown.
 */
const pageTokensOf = (adapter: ModelAdapter): number => {
  const declared: unknown = adapter.capabilities.pageTokens;
  return typeof declared === "number" && Number.isFinite(declared) && declared >= 0 ? declared : DEFAULT_PAGE_TOKENS;
};
/** The kinds of file the loop knows a tool may hand a model (`ModelCapabilities.toolFileTypes`). */
const TOOL_FILE_TYPES: readonly ToolFileType[] = ["application/pdf", "image/png", "image/jpeg"];
/**
 * The kinds of file a model takes from a tool: none without `toolFiles` "inside" or "beside"
 * (a value the type does not have counts as "none"); ["application/pdf"] when it says no more, as
 * before 0.99.9.
 */
const toolFileTypesOf = (adapter: ModelAdapter): ToolFileType[] => {
  const { toolFiles, toolFileTypes } = adapter.capabilities as { toolFiles?: unknown; toolFileTypes?: unknown };
  if (toolFiles !== "inside" && toolFiles !== "beside") return [];
  if (!Array.isArray(toolFileTypes)) return ["application/pdf"];
  return toolFileTypes.filter((type): type is ToolFileType => TOOL_FILE_TYPES.includes(type as ToolFileType));
};

/** The line added to the system instruction when `count` documents were left out ("drop"). */
const missingFilesLine = (count: number) => (count === 1
  ? "1 of the attached files is no longer available; say so if the question needs it."
  : `${count} of the attached files are no longer available; say so if the question needs them.`);

/** A value of an option as an error quotes it: a string of up to 40 characters (since 0.99.16's review: whole). */
export const shownValue = (value: unknown) => (typeof value === "string" ? (value.length > 40 ? `${JSON.stringify(value.slice(0, 40)).slice(0, -1)}…"` : JSON.stringify(value)) : value === null ? "null" : typeof value);

/** `onMissingDocuments` checked: a value it cannot be is an error before anything is planned. */
function checkMissingPolicy(given: unknown): void {
  if (given === undefined || given === "throw" || given === "drop" || typeof given === "function") return;
  throw new TypeError(`onMissingDocuments must be "throw", "drop" or a function, and is ${shownValue(given)}.`);
}

/**
 * `filteredAnswer` checked: a value it cannot be ("Drop", true) is an error before anything is
 * planned. It would otherwise keep a filtered answer that the application meant to drop.
 */
function checkFilteredAnswer(given: unknown): void {
  if (given === undefined || given === "keep" || given === "drop") return;
  throw new TypeError(`filteredAnswer must be "keep" or "drop", and is ${shownValue(given)}.`);
}

/** `storeRounds` checked: "full", "compact" or nothing (0.10.2). */
function checkStoreRounds(given: unknown): void {
  if (given === undefined || given === "full" || given === "compact") return;
  throw new TypeError(`storeRounds must be "full" or "compact", and is ${shownValue(given)}.`);
}

/** `showCitations` checked: true, false or nothing (0.99.12). */
function checkShowCitations(given: unknown): void {
  if (given === undefined || typeof given === "boolean") return;
  throw new TypeError(`showCitations must be true or false, and is ${shownValue(given)}.`);
}

/**
 * The way citations are shown, from `citationMarkers`, `sources` and `showCitations`, checked
 * (0.99.14): each a value it may take, and none against another.
 */
export function markersOf(options: Pick<AskOptions, "citationMarkers" | "sources" | "showCitations">): { markers: CitationMarkers; sourcesOn: boolean } {
  const { citationMarkers: markers, sources, showCitations } = options;
  if (markers !== undefined && markers !== "keep" && markers !== "remove" && markers !== "token") throw new TypeError(`citationMarkers must be "keep", "remove" or "token", and is ${shownValue(markers)}.`);
  if (sources !== undefined && sources !== "on" && sources !== "off") throw new TypeError(`sources must be "on" or "off", and is ${shownValue(sources)}.`);
  if (markers !== undefined && showCitations !== undefined && (showCitations ? markers !== "keep" : markers === "keep")) {
    throw new TypeError(`citationMarkers "${markers}" and showCitations ${String(showCitations)} disagree: give one of them.`);
  }
  if (sources === "off") {
    if (markers === "keep" || markers === "token" || showCitations === true) throw new TypeError(`sources "off" shows no chips: it cannot go with ${markers !== undefined ? `citationMarkers "${markers}"` : "showCitations true"}, which ${markers === "token" ? "puts a token at each chip" : "shows the citations"}.`);
    return { markers: "remove", sourcesOn: false };
  }
  return { markers: markers ?? (showCitations === false ? "remove" : "keep"), sourcesOn: true };
}

/** `touchOnUse` checked: true, false or nothing (0.99.13). */
function checkTouchOnUse(given: unknown): void {
  if (given === undefined || typeof given === "boolean") return;
  throw new TypeError(`touchOnUse must be true or false, and is ${shownValue(given)}.`);
}

/** The time to live a library of your own is taken to have for `touchOnUse`: the default `ttlMs`. */
const DEFAULT_TTL_MS = 72 * 60 * 60 * 1000;

/**
 * `touchOnUse`: the documents planned that have less than half of their time to live left are
 * touched. A library made by `createLargeFiles` says which by its own `ttlMs` and clock
 * (`TOUCH_ON_USE`); one of your own is taken to have the default `ttlMs`, by the clock of this process.
 * Best effort: a touch that fails leaves that document's expiry as it was, and the question goes on.
 * A library or store that cannot touch at all (no `touch`, no `patchMeta`) is a TypeError.
 */
async function touchPlanned(files: LargeFiles, documents: readonly DocumentMeta[], access: AccessOptions): Promise<void> {
  const own = (files as { [TOUCH_ON_USE]?: TouchOnUse })[TOUCH_ON_USE];
  if (typeof own === "function") return own.call(files, documents, access);
  if (typeof files.touch !== "function") throw new TypeError("touchOnUse needs a library with touch(): createLargeFiles gives one.");
  const at = Date.now();
  const touch = files.touch.bind(files);
  for (const meta of documents) {
    if (Date.parse(meta.expiresAt) - at >= DEFAULT_TTL_MS / 2) continue;
    // Best effort, whether `touch` throws or rejects; but a store that cannot touch at all says so.
    await Promise.resolve()
      .then(() => touch(meta.id, access))
      .catch((error: unknown) => {
        if (error instanceof TypeError && /needs a store with patchMeta/.test(error.message)) throw error;
      });
  }
}

/** `nativeDocuments` checked: true, false or nothing (0.99.9). */
function checkNativeDocuments(given: unknown): void {
  if (given === undefined || typeof given === "boolean") return;
  throw new TypeError(`nativeDocuments must be true or false, and is ${shownValue(given)}.`);
}

/** How a value of a removed option is shown in its TypeError: a string quoted, a boolean or a number as it is. */
const removedValue = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value) : typeof value === "boolean" || typeof value === "number" ? String(value) : value === null ? "null" : typeof value);

/**
 * The options 0.99.9 removed, `inlineTables` and `numberInline`, refused when a caller still passes
 * a value that would change something (JavaScript, or options spread in from another object).
 * "tools" and true, what they defaulted to, change nothing.
 */
function checkRemovedOptions(options: object): void {
  const { inlineTables, numberInline } = options as { inlineTables?: unknown; numberInline?: unknown };
  if (inlineTables !== undefined && inlineTables !== "tools") throw new TypeError(`inlineTables was removed in 0.99.9, and is ${removedValue(inlineTables)}: a table sent whole always gets the tools that count it, as "tools" did. Leave it out.`);
  if (numberInline !== undefined && numberInline !== true) throw new TypeError(`numberInline was removed in 0.99.9, and is ${removedValue(numberInline)}: the lines of files sent whole are always numbered, as true did. Leave it out.`);
}

/**
 * The limits of a question, checked. A field that is NaN (`Number(process.env.X)` of a variable
 * that is not set) or not a number is an error, as a budget field is: NaN fails every comparison,
 * so it turned off the ceilings and the cap on whole-file reads, or every tool.
 */
function checkedLimits(given: AskLimits | undefined): AskLimits {
  for (const field of ["toolTurns", "callsPerTurn", "wholeDocumentReads", "inputTokens", "requests", "wholeReadsPerQuestion", "answerWithinMs"] as const) {
    const value: unknown = given?.[field];
    if (value === undefined) continue;
    if (typeof value !== "number") throw new TypeError(`limits.${field} must be a number, and is ${typeof value === "string" ? JSON.stringify(value) : typeof value}.`);
    if (Number.isNaN(value)) throw new RangeError(`limits.${field} must be a number, and is NaN. Leave it out for the default.`);
  }
  return given ?? {};
}

/** An object made as `{}` or `Object.create(null)` is: not a Map, an array or an instance of a class. */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** What a function of `onMissingDocuments` returned, checked. */
function checkedAction(action: unknown): MissingDocumentsAction {
  if (action === "throw" || action === "drop") return action;
  // Only the keys of an action: a key it does not have is a mistake, not something to ignore.
  if (action !== null && typeof action === "object" && Object.keys(action).every((key) => key === "retry" || key === "replace")) {
    const { retry, replace } = action as { retry?: unknown; replace?: unknown };
    if (retry === true && replace === undefined) return { retry: true };
    if (retry === undefined && isPlainObject(replace) && Object.values(replace).every((id) => typeof id === "string" && id.length > 0)) {
      return { replace: { ...(replace as Record<string, string>) } };
    }
  }
  throw new TypeError(`onMissingDocuments returned ${shownValue(action)}: it must return "throw", "drop", { retry: true } or { replace: { [oldId]: newId } }.`);
}

/** The documents of a question once `onMissingDocuments` had its say. */
type PlannedDocuments = {
  prepared: PreparedContext;
  /** The IDs planned: those asked about, without those left out, with those replaced. */
  documentIds: string[];
  /** The IDs left out ("drop"). */
  dropped: string[];
};

/**
 * Plans the documents `ids`, and settles those that are missing as `onMissingDocuments` says. A
 * retry or a replace plans them again, once.
 */
async function planDocumentsOf(options: AskOptions, ids: string[], prepare: (ids: string[]) => Promise<PreparedContext>): Promise<PlannedDocuments> {
  const prepared = await prepare(ids);
  if (prepared.missing.length === 0) return { prepared, documentIds: ids, dropped: [] };
  const policy = options.onMissingDocuments ?? "throw";
  let action: MissingDocumentsAction = policy === "drop" ? "drop" : "throw";
  if (typeof policy === "function") {
    options.signal?.throwIfAborted();
    const context: MissingDocumentsContext = {
      ...(options.owner !== undefined ? { owner: options.owner } : {}),
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    };
    // A function that does not look at the signal does not hold the question once it is stopped.
    action = checkedAction(await until(policy([...prepared.missing], context), options.signal));
  }
  if (action === "throw") throw new DocumentsNotFoundError(prepared.missing);
  if (action === "drop") {
    const gone = new Set(prepared.missing);
    return { prepared, documentIds: ids.filter((id) => !gone.has(id)), dropped: [...prepared.missing] };
  }
  const replace = "replace" in action ? action.replace : {};
  const again = ids.map((id) => (Object.hasOwn(replace, id) ? replace[id]! : id));
  const second = await prepare(again);
  if (second.missing.length > 0) throw new DocumentsNotFoundError(second.missing);
  return { prepared: second, documentIds: again, dropped: [] };
}

/**
 * A result of a tool round of an earlier question, as it is sent again: without its
 * `tool_turns_left`, which counted the turns of that question, not of this one, and with no half of a
 * character in it (0.5.0 cut some search windows inside an emoji, and Claude's API refuses them).
 */
const carriedResult = (result: ToolResult, call: ToolCall): ToolResult => wellFormedJson(laterResult(result, call));

/**
 * The conversation as the loop keeps it: copies, so that nothing of the caller's is changed. Of a
 * stored tool round, only the calls are kept: its version is not sent to the model.
 */
function toMessages(given: ChatMessage[]): ModelMessage[] {
  const messages = given.map((message): ModelMessage => {
    if (message.role === "tools") {
      checkToolTurnVersion(message);
      const answers = message.calls.map(({ result, ...call }) => ({ call, result: carriedResult(result, call) }));
      return { role: "tools", calls: answers.map((answer) => answer.call), answers };
    }
    const role = message.role === "user" ? "user" : "assistant";
    if (!("parts" in message)) return { role, parts: [{ text: message.text }] };
    // Files the application put in a turn go on as they are (0.99.9); a turn without has no key.
    return { role, parts: [...message.parts], ...(message.files?.length ? { files: [...message.files] } : {}) };
  });
  if (messages.at(-1)?.role !== "user") throw new Error("The last message must be the user's.");
  return messages;
}

/**
 * Plans a question: checks its options, fits the budget to its models, makes the conversation as
 * it is sent (the history policy, the documents no longer planned), plans its documents, and
 * measures what every request of it carries. `carried` is what a first try that was planned
 * again found (`Replan`). Throws what a check or the store throws: no request was sent then.
 */
export async function planQuestion(options: AskOptions, carried: Carried | undefined, state: RunState) {
  const { files, model, signal } = options;
  // A second model for the requests that use tools. The answering model itself is not one. It
  // explores only when a file is searched (see `explorer` below), but the budget is fitted to it.
  const given = options.explorer && options.explorer !== model ? options.explorer : undefined;
  const models = given ? [model, given] : [model];
  const limits = checkedLimits(options.limits);
  checkMissingPolicy(options.onMissingDocuments);
  checkQuestionId(options.questionId);
  checkFilteredAnswer(options.filteredAnswer);
  checkStoreRounds(options.storeRounds);
  checkRemovedOptions(options);
  checkNativeDocuments(options.nativeDocuments);
  checkShowCitations(options.showCitations);
  markersOf(options);
  checkTouchOnUse(options.touchOnUse);
  // The history policy (E1, since 0.99.17): checked before any request; undefined bounds nothing.
  const historyBound = checkedHistory(options.history);
  checkRemarks(options.remarks);
  // The words the question shows (0.99.18): the English ones unless a pack was given.
  const texts = checkTexts(options.texts);
  // Q (0.99.17): the library's turns for model requests (E18-E20), and the question's soft
  // deadline, counted from its first try (E23).
  const modelSlot = modelSlotOf(files);
  const deadline = deadlineOf(state, limits.answerWithinMs, clockOf(options));
  // The cards go through `onToolResult` (CARD-HOOK, since 0.99.17), once per card per question: a
  // document planned again (onMissingDocuments, a Replan) is not asked about twice.
  const cardHook = options.onToolResult ? oncePerCard(options.onToolResult, state.cardVerdicts ??= new Map()) : undefined;
  // A question planned again goes on counting what its first try paid for.
  const usage = carried?.usage ?? new UsageMeter();

  // The budget is counted in the library's estimate of tokens. A model whose tokenizer counts
  // more of them for the same text has, in those terms, a smaller window.
  const scale = Math.max(...models.map(scaleOf));
  const declared = (pick: (adapter: ModelAdapter) => number | undefined): number[] => models.map(pick).filter((value): value is number => typeof value === "number" && value > 0);
  const own = files.budgetFor(options.budget);
  // The window in the models' own tokens, and in the library's.
  const modelWindow = Math.min(own.contextTokens, carried?.contextTokens ?? Number.POSITIVE_INFINITY, ...declared((adapter) => adapter.capabilities.contextTokens));
  const windowTokens = Math.floor(modelWindow / scale);
  // A reply that is counted against the window: that part of it is not there for the prompt.
  const replyTokens = Math.ceil(Math.max(0, ...declared((adapter) => adapter.capabilities.outputTokens)) / scale);
  const requestBytesLimit = declared((adapter) => adapter.capabilities.maxRequestBytes);
  const budget = files.budgetFor(options.budget, {
    contextTokens: Math.max(Math.floor(windowTokens / 4), windowTokens - replyTokens),
    ...(requestBytesLimit.length > 0 ? { maxRequestBytes: Math.min(...requestBytesLimit) } : {}),
  });
  // What a page costs, in the same terms. Pages are shown to every model of the question.
  const pageTokens = Math.max(1, ...models.map(pageTokensOf)) / scale;
  // The kind of file every model takes from a tool (`toolFileTypes`, since 0.99.9): one small PDF;
  // else each page drawn as an image, a JPEG (smaller), else a PNG; else none, and no `view_pages`.
  const takes = (type: ToolFileType) => models.every((adapter) => toolFileTypesOf(adapter).includes(type));
  const pageFormat = takes("application/pdf") ? "pdf" : takes("image/jpeg") ? "jpeg" : takes("image/png") ? "png" : undefined;
  const canShowFiles = pageFormat !== undefined;
  const pageImages: PageImageOptions | undefined = pageFormat === "jpeg" || pageFormat === "png" ? { format: pageFormat } : undefined;
  // The uploaded files every model reads as they are (`documents`, since 0.99.9): none unless all declare it.
  const sharedNative = options.nativeDocuments !== false ? sharedDocuments(models) : undefined;
  // Every model must be able to take a conversation whose earlier turns were made shorter.
  const canShrink = models.every((adapter) => !adapter.capabilities.appendOnly);
  // A call made again is answered with a pointer to its earlier result only while that result stays
  // in the conversation: a provider that clears old tool results on its side may have removed it.
  const canPoint = models.every((adapter) => !adapter.capabilities.clearsToolResults);

  const messages = toMessages(options.messages);
  // ---- R (0.99.17, E10/E11): rounds and answers of documents this question does not plan. ----
  // Those left out of documentIds are known now: their stored calls go as the removed stand-in, and
  // the answers that used them as E9's, before anything is measured. Those found missing at
  // planning are swapped after it (below). "send" sends them as 0.99.16 did.
  checkTurnFields(options.messages);
  const unplanned = unplannedMode(options.history);
  const removesUnplanned = unplanned !== "send";
  const usedBy = usedByTurn(options.messages, messages);
  const attached = attachedByTurn(options.messages, messages);
  const namesInHistory = storedNames(options.messages);
  const swapUnplanned = (gone: (id: string) => boolean) => {
    const swapped = withoutUnplanned(messages, { gone, mode: unplanned === "keep" ? "keep" : "forget", used: usedBy, names: namesInHistory, asked: messages.length });
    swapped.forEach((message, index) => {
      if (message !== messages[index]) messages[index] = message;
    });
  };
  if (removesUnplanned) {
    const listed = new Set(options.documentIds);
    swapUnplanned((id) => !listed.has(id));
  }
  // The history policy (E1, since 0.99.17), after the stored rounds are re-rendered and before they
  // are planned for: the rounds of older questions as their stand-ins, with the pointer rule.
  // The messages before it, for documents found missing at planning: swapped there, then bound again.
  const unbound = historyBound ? [...messages] : undefined;
  if (historyBound) messages.splice(0, messages.length, ...boundMessages(messages, historyBound, canPoint));
  const meter = new RequestMeter(pageTokens);
  // Measured again once the documents found missing are swapped (below): planning needs it first.
  let asText = textSize(messages, options.system);
  /** The whole-file read results the history policy keeps whole, as the messages are now (E1). */
  const kept = (): ReadonlySet<ToolResult> => (historyBound ? newestWholeReads(messages, historyBound.wholeReads) : new Set());
  // E3 (since 0.99.17): stored rounds are planned at their stand-ins' size, the whole reads the
  // policy keeps whole; the first request is then shortened to fit, as it would be anyway.
  const earlier = new RequestMeter(pageTokens).rounds(atStandInSize(messages, kept()));
  // Who asks: the documents are looked up, and every tool call reads them, for this owner and
  // scope. The question's signal goes with them, for a library that ends its waits for the store
  // with it (`AccessOptions.signal`).
  const access = {
    ...(options.owner !== undefined ? { owner: options.owner } : {}),
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
    ...(signal ? { signal } : {}),
  };
  // Documents that are missing are settled as `onMissingDocuments` says. A question planned again
  // starts from the documents its first try planned: the function is not asked again about them.
  // The question stops when its signal aborts, whether the library does or not: a store call that
  // hangs (a network volume that does not answer) must not hold it, with any `LargeFiles`.
  const planned = await planDocumentsOf(options, carried?.documentIds ?? options.documentIds, (ids) => until(files.prepare(ids, { tokens: asText.tokens + earlier.tokens, bytes: asText.bytes + earlier.bytes }, {
    ...access,
    viewPages: options.viewPages !== false && canShowFiles,
    // The guide and the cards name `analyze_whole_document` only when the tools will have it.
    wholeDocumentAnalysis: options.wholeDocumentAnalysis !== false && typeof (given ?? model).generateText === "function",
    budget,
    // Since 0.99.9 always: tables sent whole get the tools, and files sent whole are numbered. A
    // `prepare` of your own may leave the options aside, as 0.9's did.
    numberInline: true,
    inlineTables: "tools",
    // Only when every model reads files as they are: otherwise the options of 0.10.2, as they were.
    ...(sharedNative ? { nativeDocuments: { ...sharedNative, pageTokens } } : {}),
    ...(cardHook ? { onCard: cardHook } : {}),
  }), signal));
  const { prepared, documentIds } = planned;
  // The documents the question uses are kept, when they near their end (since 0.99.13).
  if (options.touchOnUse === true) await until(touchPlanned(files, [...prepared.plan.inline, ...prepared.plan.searchable], access), signal);
  /** The documents left out of the question ("drop"), by this try and by the first. */
  const missing = [...carried?.missing ?? [], ...planned.dropped];
  // R (0.99.17, E11): documents found missing at planning, swapped as the unlisted ones were.
  // With the history policy, swapped in the messages before it, which is then applied again: a
  // removed stand-in never holds one of `wholeReads`' places (E1, E11), as for an unlisted document.
  if (removesUnplanned && missing.length > 0) {
    const gone = new Set(missing);
    if (unbound) messages.splice(0, messages.length, ...unbound);
    swapUnplanned((id) => gone.has(id));
    if (historyBound) messages.splice(0, messages.length, ...boundMessages(messages, historyBound, canPoint));
    // What is sent now: the answers that used them go as E9's stand-in (G9). E2's history part is
    // measured further down, once the attachments lines are in.
    asText = textSize(messages, options.system);
  }
  // Tools are needed for a file that is too large to send whole, for a PDF whose pages can be
  // looked at (that one may have its whole text in the prompt and still hide a chart from the
  // model), and for a table sent whole whose rows they can count. A library of your own whose
  // `prepare` gives no `toolable` has none of the last.
  const { searchable } = prepared.plan;
  const { viewable } = prepared;
  const toolable = prepared.toolable ?? [];
  // The explorer gathers what the answer needs from the files searched with the tools. When none
  // is, and the tools are there for tables sent whole, the answering model runs the loop itself: a
  // question that needs no count is then answered in its first request, and the whole files are
  // not sent to two models that share no cache.
  const explorer = given && !(searchable.length === 0 && toolable.length > 0) ? given : undefined;
  const toolModel = explorer ?? model;
  // The lines of the files sent whole are numbered by a library whose `prepare` is that of this
  // package (its result has the mark, `preparedHere`); one of your own of 0.9 sends them as they
  // are, with no citation line.
  const numbered = preparedHere(prepared);

  // The small visual files that go as they are (0.99.9), in plan order: each one whose original is
  // still the file that was ingested. One that is gone or changed is sent as text only, as
  // `view_pages` would fail on it too. A store that fails fails the question, as it does elsewhere.
  const sentFiles: Array<{ meta: DocumentMeta; file: ToolFile }> = [];
  if (sharedNative && typeof files.getOriginal === "function") {
    const asked = new Set(documentIds);
    const inline = new Set(prepared.plan.inline.map((meta) => meta.id));
    for (const meta of prepared.native ?? []) {
      // A `prepare` of your own may list what is not sent whole: only a file whose text is here goes.
      if (!asked.has(meta.id) || !inline.has(meta.id) || !prepared.blocks.has(meta.id) || sentFiles.some((sent) => sent.meta.id === meta.id)) continue;
      const bytes = await until(files.getOriginal(meta.id, access), signal);
      if (bytes) sentFiles.push({ meta, file: nativeFile(meta, bytes, sentFiles.length + 1) });
    }
  }
  const filesLine = sentFiles.length > 0 ? nativeFilesLine(sentFiles.map((sent) => sent.meta.name)) : "";

  // R (0.99.17, E17): the attachments line, a part of its own before the user's words in each
  // turn that says which files came with it (before the documents go into the first turn).
  const attachmentsSize = { tokens: 0, bytes: 0 };
  if (attached.length > 0) {
    const plannedNow = [...prepared.plan.inline, ...prepared.plan.searchable].map((meta) => ({ id: meta.id, name: meta.name }));
    for (const { message, ids } of attached) {
      const line = attachmentsLine(ids, plannedNow, namesInHistory);
      message.parts.unshift({ text: line });
      attachmentsSize.tokens += estimateTokens(line);
      attachmentsSize.bytes += jsonBytes(line);
    }
  }
  // E2 (since 0.99.17): the turns of text before the question asked, which every request sends
  // again, as they are sent: after the missing documents' swap and with their attachments lines
  // (G9), before the documents go into the first turn.
  const historyText = textSize(messages.slice(0, -1), undefined).tokens - textSize([], undefined).tokens;
  const blocks = [...new Set(documentIds)].map((id) => prepared.blocks.get(id)).filter((block): block is string => Boolean(block));
  if (blocks.length) {
    const block = { text: blocks.join("\n\n") };
    // The last turn is the user's, so there is always a first user turn.
    const turn = (options.documentPlacement === "last" ? messages.at(-1) : messages.find((message) => message.role === "user")) as ModelTextMessage;
    if (options.documentPlacement === "last") turn.parts.push(block);
    else turn.parts.unshift(block);
    // The files themselves come first in that turn, and the line that names them just before the text.
    if (filesLine) {
      turn.parts.splice(turn.parts.indexOf(block), 0, { text: filesLine });
      turn.files = [...sentFiles.map((sent) => sent.file), ...turn.files ?? []];
    }
  }
  // A question without some of its files says so to the model, in one line of its own.
  const missingLine = missing.length > 0 ? missingFilesLine(missing.length) : "";
  // The fixed lines for the files sent whole (since 0.10.0): that their tables can still be counted
  // with the tools, and, when no file is searched, to cite their numbered lines.
  const inlineLine = inlineInstruction(prepared, numbered);
  const system = [options.system?.trim(), prepared.instruction, inlineLine, missingLine].filter(Boolean).join("\n\n");

  // The size of what stays in every request: the text as asked, the documents, the tool guide.
  const whole = new Set(prepared.plan.inline.map((meta) => meta.id));
  meter.fixed = {
    tokens: asText.tokens + prepared.plan.inlineTokens + estimateTokens(prepared.instruction) + (inlineLine ? estimateTokens(inlineLine) : 0) + (missingLine ? estimateTokens(missingLine) : 0),
    bytes: asText.bytes + prepared.plan.inlineBytes + jsonBytes(prepared.instruction) + (inlineLine ? jsonBytes(inlineLine) : 0) + (missingLine ? jsonBytes(missingLine) : 0),
  };
  for (const [id, block] of prepared.blocks) {
    if (whole.has(id)) continue;
    meter.fixed.tokens += estimateTokens(block);
    meter.fixed.bytes += jsonBytes(block);
  }
  // R (0.99.17): the attachments lines.
  meter.fixed.tokens += attachmentsSize.tokens;
  meter.fixed.bytes += attachmentsSize.bytes;
  // The files sent as they are: each of their pages, as a page of `view_pages` is counted, and their base64.
  if (filesLine) {
    meter.fixed.tokens += sentFiles.reduce((sum, sent) => sum + (sent.meta.pages ?? 0) * pageTokens, 0) + estimateTokens(filesLine);
    meter.fixed.bytes += sentFiles.reduce((sum, sent) => sum + fileBytes(sent.file), 0) + jsonBytes(filesLine);
  }

  return {
    texts,
    limits,
    modelSlot,
    deadline,
    usage,
    modelWindow,
    replyTokens,
    budget,
    pageTokens,
    pageImages,
    canShrink,
    canPoint,
    messages,
    kept,
    meter,
    access,
    /** The documents left out of the question by this try ("drop"). */
    dropped: planned.dropped,
    prepared,
    documentIds,
    missing,
    searchable,
    viewable,
    toolable,
    explorer,
    toolModel,
    numbered,
    sentFiles,
    system,
    missingLine,
    inlineLine,
    historyText,
  };
}

/** What `planQuestion` settled, for the units that run the question. */
export type QuestionPlan = Awaited<ReturnType<typeof planQuestion>>;
