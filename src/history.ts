// The history of a conversation as it goes back to the model (0.99.17). The pointer rule moved here
// from askWithFiles with no change of a byte (that of the reviewed 0.99.16: keys and pointers with
// the question's units), so that `boundHistory` (E1) applies the same rule to what it bounds. Files that are not part of the conversation any more (E9-E12), the text of earlier
// answers (E13-E15) and the attachments line (E17) are here too. Pure: the messages given are not changed.
import { checkToolTurnVersion, type ChatMessage, type ChatTurn, type ModelMessage, type ModelTextMessage, type ModelToolRound, type ToolAnswer, type ToolCall, type ToolTurn } from "./model.js";
import { alreadyShown, TOOL_NAMES, toolCallKey } from "./tools.js";
import { attributedCitations, CitationHider, type HiderEntry, type HiderPlace } from "./citations.js";
import { locatorInWords } from "./describe-locator.js";
import { sheetIndexOf } from "./locators.js";
import type { CitationAnchor, CitedSource, SourceLocator } from "./sources.js";
import type { ToolResult } from "./types.js";
import { ALL_UNITS_ON, rewritesWorkbookRows, unitsOf, type Units } from "./units.js";

/** The note of a pointer whose result is no longer in the conversation in full. */
export const POINTER_DROPPED_NOTE = "Not run then: it repeated an earlier call whose result was later dropped from the conversation to make room. Call it again if you need it.";

const isRound = (message: ModelMessage): message is ModelToolRound => message.role === "tools";

/**
 * `alreadyShown`, but never a pointer to a result that `onToolResult` replaced (`redacted: true`):
 * it does not hold what the call would return.
 */
export function pointerTo(call: { name: string; args: Record<string, unknown> }, earlier: { call: { name: string; args: Record<string, unknown> }; result: ToolResult }, stored = false, units: Units = ALL_UNITS_ON): ToolResult | undefined {
  return earlier.result.redacted === true ? undefined : alreadyShown(call, earlier, stored, units);
}

/**
 * A pointer ("already shown above") whose result is no longer in the conversation in full (it was
 * shortened to make room, here or in an earlier question) is made a stand-in that says so: the
 * model must not be told to use what it no longer has. Every round is looked at, the kept ones too.
 * With a provider that clears old tool results on its side (`canPoint` false), every pointer is. So
 * is a pointer to a read of one line made in an earlier question than the pointer: 0.5.0 cut such
 * reads without saying so, and `shownBefore` does not point to them either.
 *
 * `asked` is the number of messages of earlier questions and the question asked (those before it
 * are stored). `units` are the question's (every unit on when not given): with u2 off a read's key
 * and pointer are those of 0.99.15, whatever sheet or rows the call carries. Returns a new array: a round that changed is a copy (`raw` kept), every other message
 * is the one given.
 */
export function unpointed(messages: readonly ModelMessage[], canPoint: boolean, asked: number, units: Units = ALL_UNITS_ON): ModelMessage[] {
  const out = [...messages];
  // What the answers before the one looked at hold, as they are now, found once in one pass:
  // the calls whose result is shown in full, by key, and the reads shown in full, by document,
  // with the question each was made in (stored questions are told apart by their user turns).
  const shownKeys = new Set<string>();
  const shownReads = new Map<unknown, Array<{ answer: ToolAnswer; index: number; question: number }>>();
  // The line count of each document the reads show, so that a read that counts from the end is keyed
  // by the lines it reads, as the twin check of askWithFiles keys it (E26): a twin pointer of "-50"
  // and "-50, -1" keeps the result it points to. A read that does not count from the end has the key it had.
  const totals = new Map<unknown, number>();
  for (const message of messages) {
    if (!isRound(message)) continue;
    for (const answer of message.answers) {
      if (answer.call.name === TOOL_NAMES.read && typeof answer.result?.total_lines === "number" && !totals.has(answer.call.args.document_id)) totals.set(answer.call.args.document_id, answer.result.total_lines);
    }
  }
  let question = 0;
  messages.forEach((message, index) => {
    if (!isRound(message)) {
      if (message.role === "user") question++;
      return;
    }
    let touched = false;
    /** The answers of this round so far that are not stand-ins, by key: a call made twice in a turn points to the first. */
    const inRound = new Map<string, ToolAnswer>();
    const answers: ToolAnswer[] = [];
    for (const answer of message.answers) {
      const key = toolCallKey(answer.call.name, answer.call.args, units, answer.call.name === TOOL_NAMES.read ? totals.get(answer.call.args.document_id) : undefined);
      let now = answer;
      if (answer.result.already_shown === true) {
        const held = canPoint && ((key !== undefined && (inRound.has(key) || (answer.call.name !== TOOL_NAMES.read && shownKeys.has(key))))
          || (answer.call.name === TOOL_NAMES.read && (shownReads.get(answer.call.args.document_id) ?? [])
            .some((read) => pointerTo(answer.call, read.answer, read.index < asked && read.question !== question, units) !== undefined)));
        if (!held) {
          touched = true;
          now = {
            call: answer.call,
            result: {
              ...(typeof answer.result.document === "string" ? { document: answer.result.document } : {}),
              dropped: true,
              note: POINTER_DROPPED_NOTE,
            },
          };
        }
      } else if (key !== undefined && pointerTo(answer.call, answer, false, units) !== undefined) {
        // A result in full: what a later pointer may point to.
        if (answer.call.name === TOOL_NAMES.read) {
          const reads = shownReads.get(answer.call.args.document_id) ?? [];
          reads.push({ answer, index, question });
          shownReads.set(answer.call.args.document_id, reads);
        } else {
          shownKeys.add(key);
        }
      }
      if (key !== undefined && now.result.dropped !== true) inRound.set(key, now);
      answers.push(now);
    }
    if (!touched) return;
    out[index] = { ...message, answers };
  });
  return out;
}

// ---- Files that are not part of the conversation any more (E9-E12, unit u11) ----

/**
 * The note of a stored call on a file that is not part of the conversation any more. Neutral words:
 * the library cannot tell a file deleted from one not asked about.
 */
export const REMOVED_NOTE = "This file is not part of the conversation any more: what this call showed is no longer available. Do not use it; say so if the question needs it.";

/** The stand-in of a stored result of a file that is not part of the conversation any more: which file, and that it is gone. */
export function removedStandIn(result: ToolResult): ToolResult {
  return { ...(typeof result?.document === "string" ? { document: result.document } : {}), removed: true, note: REMOVED_NOTE };
}

/** Whether a result is the stand-in of a file that is not part of the conversation any more. */
export const isRemovedStandIn = (result: unknown): boolean => result !== null && typeof result === "object" && (result as ToolResult).removed === true;

/**
 * Whether a stored call is made the removed stand-in when its file is gone: a call on a document,
 * whose result is not an error (a call that named a wrong ID never showed a file) and not the stand-in already.
 */
function swaps(call: Pick<ToolCall, "args">, result: unknown, gone: (id: string) => boolean): boolean {
  const id = call.args?.document_id;
  if (typeof id !== "string" || !gone(id)) return false;
  if (result === null || typeof result !== "object") return false;
  return typeof (result as ToolResult).error !== "string" && !isRemovedStandIn(result);
}

/**
 * Stored tool rounds (`AskResult.toolTurns`) with each call on a file not in `liveIds` answered by
 * a short stand-in that names the file and says it is not part of the conversation any more. The
 * call stays, so every round is still a call with its answer; errors stay as they are. What the
 * calls showed of the removed files is gone from the copy: write it back to your storage when your
 * rules say a removed file's text must not be kept. The answers' own words stay (`pruneSources`,
 * `assistantTurnOf`). Copies: the turns given are not changed. A round of a newer version is a
 * `TypeError`, as in `askWithFiles`. New in 0.99.17.
 */
export function pruneToolTurns(turns: readonly ToolTurn[], liveIds: Iterable<string>): ToolTurn[] {
  for (const turn of turns) checkToolTurnVersion(turn);
  const live = new Set(liveIds);
  const gone = (id: string) => !live.has(id);
  return turns.map((turn) => ({
    ...turn,
    calls: turn.calls.map((call) => {
      const { result, ...rest } = call;
      return swaps(rest, result, gone) ? { ...rest, result: removedStandIn(result) } : { ...call };
    }),
  }));
}

/** What `pruneSources` keeps of a source of a removed file. New in 0.99.17. */
export type RemovedSource = Pick<CitedSource, "key" | "documentId" | "name" | "from" | "to" | "form"> & { removed: true };

/**
 * The sources of an answer (`AskResult.sources`, stored with the turn) with those of files not in
 * `liveIds` kept as their key, file and lines only, `removed: true`: stored anchors still find their
 * key, and a chip can say "file removed". Their locators, quote and candidates are dropped (sheet
 * names, headings and quotes are text of the file). A source with no document keeps only the
 * candidates of files still there. Copies: the sources given are not changed. New in 0.99.17.
 */
export function pruneSources<S extends Partial<CitedSource>>(sources: readonly S[], liveIds: Iterable<string>): Array<S | RemovedSource> {
  const live = new Set(liveIds);
  return sources.map((source): S | RemovedSource => {
    if ((source as { removed?: unknown }).removed === true) return { ...source };
    if (typeof source.documentId === "string") {
      if (live.has(source.documentId)) return { ...source };
      const kept: Record<string, unknown> = {};
      for (const key of ["key", "documentId", "name", "from", "to", "form"] as const) if (source[key] !== undefined) kept[key] = source[key];
      return { ...kept, removed: true } as RemovedSource;
    }
    if (!Array.isArray(source.candidates)) return { ...source };
    const candidates = source.candidates.filter((candidate) => typeof candidate?.documentId !== "string" || live.has(candidate.documentId));
    const { candidates: _all, ...rest } = source;
    return (candidates.length > 0 ? { ...rest, candidates } : rest) as S;
  });
}

/**
 * The assistant turn that goes back in place of an answer that used a removed file (E9): the
 * answer is not shown, and why. Each name JSON-quoted, as frames and cards quote names; "a file
 * that was removed" when no name is known.
 */
export function forgottenAnswerText(count: number, names: readonly string[]): string {
  const which = count > 1 ? "files that were removed" : "a file that was removed";
  return `[This answer is not shown: it used ${which}${names.length > 0 ? ` (${names.map((name) => JSON.stringify(name)).join(", ")})` : ""}.]`;
}

/** The file name of each document the stored rounds of `messages` name, from their results. */
export function storedNames(messages: readonly ChatMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "tools" || !Array.isArray((message as ToolTurn).calls)) continue;
    for (const call of (message as ToolTurn).calls) {
      const id = call.args?.document_id;
      const name = call.result?.document;
      if (typeof id === "string" && typeof name === "string" && !names.has(id)) names.set(id, name);
    }
  }
  return names;
}

/** How `askWithFiles` sends stored rounds and answers of documents it does not plan (`HistoryOptions.unplanned`). */
export type UnplannedMode = "forget" | "keep" | "send";

/** `history.unplanned`, checked: "forget" when it is not given. */
export function unplannedMode(history: unknown): UnplannedMode {
  if (history === undefined || history === null || typeof history !== "object") return "forget";
  const given = (history as { unplanned?: unknown }).unplanned;
  if (given === undefined) return "forget";
  if (given === "forget" || given === "keep" || given === "send") return given;
  throw new TypeError(`history.unplanned must be "forget", "keep" or "send", and is ${typeof given === "string" ? JSON.stringify(given) : typeof given}.`);
}

/** `ChatTurn.attachments` and `ChatTurn.usedDocumentIds` checked: arrays of document IDs where they are given. */
export function checkTurnFields(messages: readonly ChatMessage[]): void {
  messages.forEach((message, index) => {
    for (const field of ["attachments", "usedDocumentIds"] as const) {
      const value = (message as Partial<ChatTurn>)[field] as unknown;
      if (value === undefined) continue;
      if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) throw new TypeError(`messages[${index}].${field} must be an array of document IDs.`);
    }
  });
}

/**
 * The documents each assistant turn of `given` used (`ChatTurn.usedDocumentIds`), by the message
 * `toMessages` made of it (`messages`, the same index): found by the message, so that a step that
 * replaces stored rounds in between (`boundHistory`) does not move them.
 */
export function usedByTurn(given: readonly ChatMessage[], messages: readonly ModelMessage[]): WeakMap<ModelMessage, readonly string[]> {
  const used = new WeakMap<ModelMessage, readonly string[]>();
  given.forEach((message, index) => {
    const ids = (message as Partial<ChatTurn>).usedDocumentIds;
    const made = messages[index];
    if (message.role !== "tools" && message.role !== "user" && Array.isArray(ids) && ids.length > 0 && made) used.set(made, ids);
  });
  return used;
}

/**
 * Internal (`askWithFiles`, u11): `messages` with every stored call on a document `gone` says is
 * gone answered by the removed stand-in, and, under "forget", every assistant turn that used such a
 * document (`used`) sent as the stand-in of E9. Rounds of the question asked (from `asked` on) are
 * left as they are. Returns a new array: a message that changed is a copy, every other one is the one given.
 */
export function withoutUnplanned(messages: readonly ModelMessage[], options: { gone: (id: string) => boolean; mode: "forget" | "keep"; used: WeakMap<ModelMessage, readonly string[]>; names: ReadonlyMap<string, string>; asked: number }): ModelMessage[] {
  const { gone, mode, used, names, asked } = options;
  return messages.map((message, index): ModelMessage => {
    if (index >= asked) return message;
    if (isRound(message)) {
      let touched = false;
      const answers = message.answers.map((answer): ToolAnswer => {
        if (!swaps(answer.call, answer.result, gone)) return answer;
        touched = true;
        return { call: answer.call, result: removedStandIn(answer.result) };
      });
      return touched ? { ...message, answers } : message;
    }
    if (mode !== "forget" || message.role !== "assistant") return message;
    const removed = [...new Set(used.get(message)?.filter(gone) ?? [])];
    if (removed.length === 0) return message;
    const known = removed.flatMap((id) => (names.has(id) ? [names.get(id)!] : []));
    return { role: "assistant", parts: [{ text: forgottenAnswerText(removed.length, known) }] } satisfies ModelTextMessage;
  });
}

// ---- The text of an earlier answer (E9, E10, E13-E15, unit u12) ----

/**
 * What `assistantTurnOf` reads of a stored question: the answer as the model wrote it (`modelText`)
 * and as the page showed it (`text`), the documents it used (`AskResult.usedDocumentIds`), and its
 * sources and anchors, as `AskResult` gives them. Every field is optional: an answer of
 * citationMarkers "keep" (the default) has no sources, and neither has a record stored before
 * 0.99.14; one before 0.99.13 has no `modelText` (its `text` is then sent). New in 0.99.17.
 */
export type AssistantTurnRecord = {
  modelText?: string;
  text?: string;
  usedDocumentIds?: readonly string[];
  sources?: ReadonlyArray<Partial<CitedSource>>;
  anchors?: ReadonlyArray<Pick<CitationAnchor, "sources" | "status">>;
  /** The question's stored rounds: their results name files, and hold text of them a citation form may be a word of. */
  toolTurns?: readonly ToolTurn[];
};

/** Options of `assistantTurnOf`. New in 0.99.17. */
export type AssistantTurnOptions = {
  /** File names by document ID, for files the record's sources do not name: those of removed files above all (keep them with the chat). */
  names?: Readonly<Record<string, string>> | ReadonlyMap<string, string>;
  /** The sheet names of each workbook, in order, by document ID: a sheet written in a citation is then read with it. The sources give those they name. */
  sheets?: Readonly<Record<string, readonly string[]>>;
};

/**
 * The assistant turn to send back for a stored question, or undefined when it has no answer.
 *
 * - "forget" (the default, decision 3): when the answer used a file not in `liveIds`
 *   (`usedDocumentIds`), a short stand-in is sent in its place: "[This answer is not shown: it used
 *   a file that was removed ("salary.txt").]". Otherwise the turn carries `usedDocumentIds`, so that
 *   `askWithFiles` withholds it too when it finds one of them gone at planning.
 * - "keep": the answer is sent, without the citations of removed files.
 *
 * Before it goes back, the citations of the answer are looked at (HISTORY-CITES): one each number
 * of which a stored source resolved, on a file still there, stays as written; a workbook row is
 * written in the current form, "(sales.xlsx, Sales, Row 8)"; any other is taken out with its
 * separator, as the page took it out, or put in the words the page showed when the answer needed
 * the place. A record with no sources (citationMarkers "keep", the default, or stored before
 * 0.99.14) is sent as stored, but citations of removed files whose names are known
 * (`options.names`) are taken out. Pure. New in 0.99.17.
 */
export function assistantTurnOf(record: AssistantTurnRecord, liveIds: Iterable<string>, mode: "forget" | "keep" = "forget", options: AssistantTurnOptions = {}): ChatTurn | undefined {
  if (mode !== "forget" && mode !== "keep") throw new TypeError(`assistantTurnOf's mode must be "forget" or "keep", and is ${typeof mode === "string" ? JSON.stringify(mode) : typeof mode}.`);
  const answer = typeof record.modelText === "string" ? record.modelText : typeof record.text === "string" ? record.text : undefined;
  if (answer === undefined) return undefined;
  const units = unitsOf(options);
  const live = new Set(liveIds);
  const names = namesOf(record, options.names);
  const used = Array.isArray(record.usedDocumentIds) ? [...new Set(record.usedDocumentIds.filter((id) => typeof id === "string"))] : [];
  if (mode === "forget") {
    const removed = used.filter((id) => !live.has(id));
    if (removed.length > 0) return { role: "assistant", text: forgottenAnswerText(removed.length, removed.flatMap((id) => (names.has(id) ? [names.get(id)!] : []))) };
  }
  const text = units.u12 ? historyText(answer, record, live, names, options.sheets, rewritesWorkbookRows(units)) : answer;
  return { role: "assistant", text, ...(mode === "forget" && used.length > 0 ? { usedDocumentIds: used } : {}) };
}

/** File names by document ID: the record's sources, its stored rounds, then the names given. */
function namesOf(record: AssistantTurnRecord, given: AssistantTurnOptions["names"]): Map<string, string> {
  const names = new Map<string, string>();
  for (const source of record.sources ?? []) if (typeof source?.documentId === "string" && typeof source.name === "string" && source.name) names.set(source.documentId, source.name);
  for (const [id, name] of storedNames(record.toolTurns ?? [])) if (!names.has(id)) names.set(id, name);
  const entries = given instanceof Map ? [...given] : Object.entries(given ?? {});
  for (const [id, name] of entries) if (typeof name === "string" && name && !names.has(id)) names.set(id, name);
  return names;
}

/** The sheet names of each workbook, in order, from the row and sheet locators of the sources ("" where none names it), then those given. */
function sheetsOf(sources: AssistantTurnRecord["sources"], given: AssistantTurnOptions["sheets"]): Record<string, string[]> {
  const sheets: Record<string, string[]> = {};
  for (const source of sources ?? []) {
    if (typeof source?.documentId !== "string" || !Array.isArray(source.locators)) continue;
    for (const locator of source.locators) {
      if ((locator.kind !== "row" && locator.kind !== "sheet") || typeof locator.sheet !== "string" || typeof locator.sheetIndex !== "number" || locator.sheetIndex < 1 || locator.sheetIndex > 1_000) continue;
      const list = (sheets[source.documentId] ??= []);
      while (list.length < locator.sheetIndex) list.push("");
      list[locator.sheetIndex - 1] = locator.sheet;
    }
  }
  for (const [id, list] of Object.entries(given ?? {})) if (Array.isArray(list)) sheets[id] = list.map((name) => (typeof name === "string" ? name : ""));
  return sheets;
}


/** A name for no document: the hider then never takes a citation that names no file as the one known file's. */
const NO_FILE = "\u0000";

/** Whether a stored source is of a workbook: a row, cell or sheet locator, or a workbook's name. */
const inWorkbook = (source: Partial<CitedSource>): boolean => /\.xls[xm]?$/i.test(source.name ?? "")
  || (Array.isArray(source.locators) && source.locators.some((locator) => locator.kind === "row" || locator.kind === "cell" || locator.kind === "sheet"));

/** A source's place as a workbook row (a row locator with its sheet's name), or undefined. */
const workbookRow = (locator: SourceLocator): { sheet: string; rows: string } | undefined => (locator.kind === "row" && typeof locator.sheet === "string" && locator.sheet
  ? { sheet: locator.sheet, rows: locator.toRow !== undefined && locator.toRow !== locator.row ? `Rows ${locator.row}-${locator.toRow}` : `Row ${locator.row}` }
  : undefined);

/** "budget.xlsx, Budget, Row 32": U1's form without its parenthesis, one per sheet, rows in the order cited. */
function rowsParts(name: string, locators: readonly SourceLocator[]): string[] | undefined {
  const bySheet = new Map<string, string[]>();
  for (const locator of locators) {
    const row = workbookRow(locator);
    if (!row) return undefined;
    bySheet.set(row.sheet, [...bySheet.get(row.sheet) ?? [], row.rows]);
  }
  if (bySheet.size === 0) return undefined;
  return [...bySheet].map(([sheet, rows]) => `${name}, ${sheet}, ${rows.join(", ")}`);
}

/** "(budget.xlsx, Budget, Row 32)": U1's form, one parenthesis per sheet, rows in the order cited. */
function rowsForm(name: string, locators: readonly SourceLocator[]): string | undefined {
  return rowsParts(name, locators)?.map((part) => `(${part})`).join(" ");
}

/** Where a number of a citation of two files is written in it, and the documents it goes with. */
type GroupNumber = { ids: string[]; end: number; run: number };

/**
 * The documents each number of a citation that names two files goes with ("(memo.txt L3; salary.txt
 * L1)": L3 memo.txt's, L1 salary.txt's): the files named after the number before it (or the start)
 * and before it, or, with none there, the file of the number before it ("budget.xlsx L8, L12"). A
 * name written after the number that the hider's name rule gives it ("line 8 of budget.xlsx", "L8
 * budget.xlsx", "שורה 8 בקובץ budget.xlsx"), with no comma, semicolon or sentence end between
 * them, is its file, its run from the number to that name.
 * `run`: where the name that starts its run is written, in the citation's text. Undefined for a
 * number not found in the text, and for every number when the first has no name before it and none
 * after it that the name rule gives it: it is then looked up by every file the citation names.
 */
function groupNumbers(entry: HiderEntry, ids: readonly string[], names: ReadonlyMap<string, string>): Array<GroupNumber | undefined> {
  const text = entry.text;
  // Each name (or document ID) written in it, with the documents it names; one inside a longer one is not read.
  const written: Array<{ start: number; end: number; ids: string[] }> = [];
  const words = new Map<string, string[]>();
  for (const id of ids) for (const word of new Set([names.get(id) ?? id, id])) if (word) words.set(word, [...words.get(word) ?? [], id]);
  for (const [word, of] of words) for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) written.push({ start: at, end: at + word.length, ids: of });
  const named = written.filter((one) => !written.some((other) => other !== one && other.start <= one.start && other.end >= one.end && other.end - other.start > one.end - one.start));
  const tokens = attributedCitations(text, Object.fromEntries(ids.map((id) => [id, names.get(id) ?? id]))).sort((one, other) => one.start - other.start);
  const owned: Array<GroupNumber | undefined> = [];
  let previous: GroupNumber | undefined;
  let after = 0;
  const same = (one: readonly string[], other: readonly string[]) => one.length === other.length && one.every((id) => other.includes(id));
  for (const token of tokens) {
    const before = named.filter((one) => one.start >= after && one.end <= token.start);
    const beforeIds = [...new Set(before.flatMap((one) => one.ids))];
    // The documents the hider's name rule gives it: a name after it introduced as its own ("line 8
    // of x", "שורה 8 בקובץ x"), or nearer than the one before ("L8 x"), is its name (R3-1-1).
    const given = (token.ids ?? []).filter((one) => ids.includes(one));
    // Only one nothing parts from it: past a comma, semicolon or sentence end the name is the next
    // part's ("(budget.xlsx L8, L9; memo.txt L3)": L9 is budget.xlsx's, as its stored source says).
    const candidate = given.length > 0 && !(before.length > 0 && same(beforeIds, given)) && !(before.length === 0 && previous !== undefined && same(previous.ids, given))
      ? named.find((one) => one.start >= token.end && one.ids.some((of) => given.includes(of)))
      : undefined;
    const nameAfter = candidate !== undefined && !/[,;:.!?\n]/.test(text.slice(token.end, candidate.start)) ? candidate : undefined;
    if (nameAfter !== undefined) {
      // Its run is from the number to the name after it: "L8 budget.xlsx" in "(memo.txt L3; L8 budget.xlsx)".
      previous = { ids: [...new Set(given)], end: nameAfter.end, run: token.start };
      owned.push(previous);
      after = nameAfter.end;
      continue;
    }
    if (before.length === 0 && previous === undefined) return entry.numbers.map(() => undefined);
    previous = before.length > 0
      ? { ids: beforeIds, end: token.end, run: Math.min(...before.map((one) => one.start)) }
      : { ...previous!, end: Math.max(previous!.end, token.end) };
    owned.push(previous);
    after = Math.max(after, token.end);
  }
  // The k-th number of these lines is the k-th citation of them written.
  const used = new Set<number>();
  return entry.numbers.map((number) => {
    const index = tokens.findIndex((token, at) => !used.has(at) && token.from === number.from && token.to === number.to);
    if (index < 0) return undefined;
    used.add(index);
    return owned[index];
  });
}

/**
 * HISTORY-CITES' minimal edit of an answer (E13), or E14's for a record with no sources. Each
 * citation the hider reads in it again is kept as written, written in the current form, taken out
 * with its separator, or put in words.
 */
function historyText(text: string, record: AssistantTurnRecord, live: ReadonlySet<string>, names: ReadonlyMap<string, string>, givenSheets: AssistantTurnOptions["sheets"], rewriteRows: boolean): string {
  const sources = Array.isArray(record.sources) ? record.sources : undefined;
  // A key is resolved when every anchor that opens it is; with no anchors, when it has no candidates.
  const status = new Map<string, boolean>();
  for (const anchor of record.anchors ?? []) for (const key of anchor.sources ?? []) status.set(key, (status.get(key) ?? true) && anchor.status === "resolved");
  const resolved = (source: Partial<CitedSource>): boolean => source.removed !== true && (status.get(source.key!) ?? (record.anchors === undefined && !source.candidates));
  // With no file named, the one stored source of those lines when only one file has one: the
  // answer's tracker decided the file (by what the files hold), and the key says which.
  const sheetLists = sheetsOf(sources, givenSheets);
  // The sheet a key names after its lines ("budget-1:6-6@Costs": 0.99.16's key of a citation that
  // names a sheet of the workbook, F1 of its review), or undefined for a key with none.
  const keySheet = (source: Partial<CitedSource>, id: string, number: { from: number; to: number }): string | undefined => {
    const plain = `${id}:${number.from}-${number.to}`;
    return typeof source.key === "string" && source.key.startsWith(`${plain}@`) ? source.key.slice(plain.length + 1) : undefined;
  };
  // Whether a source of those lines is of the sheet the citation names: a key with a sheet, of that
  // sheet; a key with none, when the citation names no sheet, or its locator is of that sheet (or says none).
  const sheetFits = (source: Partial<CitedSource>, id: string, number: { from: number; to: number; sheet?: string }): boolean => {
    const ofKey = keySheet(source, id, number);
    if (number.sheet === undefined) return ofKey === undefined;
    const list = sheetLists[id] ?? [];
    const index = sheetIndexOf(list, number.sheet);
    if (ofKey !== undefined) return index !== undefined ? sheetIndexOf(list, ofKey) === index : ofKey.trim().toLowerCase() === number.sheet.trim().toLowerCase();
    const located = Array.isArray(source.locators) ? source.locators.find((locator) => (locator.kind === "row" || locator.kind === "sheet") && typeof locator.sheetIndex === "number") : undefined;
    return located === undefined || index === undefined || (located as { sheetIndex: number }).sheetIndex === index;
  };
  // The stored sources of a file's lines, of the sheet the citation names: one whose key names it first.
  const sourcesOf = (id: string, number: { from: number; to: number; sheet?: string }): Array<Partial<CitedSource>> => {
    const plain = `${id}:${number.from}-${number.to}`;
    const found = (sources ?? []).filter((source) => typeof source?.key === "string" && (source.key === plain || source.key.startsWith(`${plain}@`)) && sheetFits(source, id, number));
    return found.sort((left, right) => Number(left.key === plain) - Number(right.key === plain));
  };
  const sourceOf = (id: string | undefined, number: { from: number; to: number; form: "line" | "row"; sheet?: string }) => {
    // Outside a workbook a row form names text lines ("שורה 1" is "L1"): the form is told apart in workbooks only.
    const fits = (source: Partial<CitedSource> | undefined) => source !== undefined && ((source.form ?? "line") === number.form || !inWorkbook(source));
    if (id !== undefined) {
      const source = sourcesOf(id, number)[0];
      return fits(source) ? source : undefined;
    }
    const found = (sources ?? []).filter((source) => typeof source?.documentId === "string" && source.from === number.from && source.to === number.to && sheetFits(source, source.documentId, number) && fits(source));
    return new Set(found.map((source) => source.documentId)).size === 1 ? found[0] : undefined;
  };
  // The words of a needed place, as the page put them: the stored places of a resolved citation, else its numbers (the hider's own).
  const describe = (place: HiderPlace): string | undefined => {
    if (place.ids.length !== 1) return undefined;
    const words = place.numbers.map((number) => {
      const source = sourceOf(place.ids[0], number);
      const locator = source && resolved(source) && Array.isArray(source.locators) && source.locators.length === 1 ? source.locators[0]! : undefined;
      return locator && locator.kind !== "document" ? locatorInWords(locator, place.hebrew ? "he" : "en") : undefined;
    });
    return words.every((word) => word !== undefined) ? words.join(", ") : undefined;
  };
  // With no sources, a citation that names no file is not given to the one file whose name is
  // known (E14 does not guess): a name no text holds keeps the hider from taking it as the question's one document.
  const hiderNames = Object.fromEntries(names);
  if (!sources && names.size === 1) hiderNames[NO_FILE] = "";
  const hider = new CitationHider(hiderNames, [], { wholeAnswer: false, sheets: sheetLists, describe });
  // What the question's tools showed, as askWithFiles gave it to its hider: a citation form written
  // there is a word of the file. A whole-file read's notes hold the model's own citations: left out.
  for (const turn of record.toolTurns ?? []) for (const call of turn.calls ?? []) if (call.name !== TOOL_NAMES.analyze) hider.addToolResult(call.result);
  hider.push(text);
  hider.flush();
  const shown = typeof record.text === "string" ? record.text : undefined;
  const edits: Array<{ span: [number, number]; text: string; separator: boolean }> = [];
  const takeOut = (entry: HiderEntry) => edits.push(entry.kind === "converted" ? { span: entry.span, text: entry.words ?? entry.text, separator: false } : { span: entry.span, text: "", separator: true });
  for (const entry of hider.entries()) {
    if (entry.kind === "kept" || entry.numbers.length === 0) continue;
    const id = entry.documentId;
    // Every document the citation names ("(memo.txt L3; salary.txt L1)" names two; a name two files
    // share names both). A file it names is removed when no document of that name in it is live:
    // with a live file of the same name, which one it meant is not guessed.
    const ids = entry.ids && entry.ids.length > 0 ? [...new Set(entry.ids)] : id !== undefined ? [id] : [];
    const byName = new Map<string, boolean>();
    for (const one of ids) byName.set(names.get(one) ?? one, (byName.get(names.get(one) ?? one) ?? false) || live.has(one));
    const namesRemoved = [...byName.values()].some((isLive) => !isLive);
    if (!sources) {
      // E14: only the citations of removed files whose name is known go.
      if (namesRemoved && ids.some((one) => !live.has(one) && names.has(one))) takeOut(entry);
      continue;
    }
    // The page showed it as written: a word of a file, not a citation, when it was answered.
    if (shown !== undefined && shown.includes(entry.text)) continue;
    // Each number by the stored sources of the live files the citation names (by its own file, in a
    // citation of two), or, when it names none, by the one file that has a source of those lines.
    // A number of a citation of two files is the file's written beside it (I2 of 0.99.17's review r2).
    const owners = !namesRemoved && ids.length > 1 ? groupNumbers(entry, ids, names) : [];
    const found = namesRemoved ? [] : entry.numbers.map((number, index) => (ids.length === 0
      ? [sourceOf(undefined, number)].filter((source) => source !== undefined)
      : (owners[index]?.ids ?? ids).filter((one) => live.has(one)).flatMap((one) => [sourceOf(one, number)].filter((source) => source !== undefined))));
    const files = new Set(found.flat().map((source) => source.documentId));
    if (found.length > 0 && found.every((list) => list.length > 0 && list.every((source) => typeof source.documentId === "string" && live.has(source.documentId) && resolved(source)))
      && (ids.length > 0 || files.size === 1)) {
      // A citation that named no file keeps its form: the current one would name it.
      const file = found[0]![0]!;
      const form = rewriteRows && id !== undefined && files.size === 1 && found.every((list) => list.length === 1)
        ? rowsForm(file.name ?? names.get(file.documentId!) ?? "", found.flatMap((list) => list[0]!.locators ?? []))
        : undefined;
      if (form !== undefined && form !== entry.text) edits.push({ span: entry.span, text: form, separator: false });
      // In a citation of two files, a workbook's part ("budget.xlsx L8") is written in the current form
      // inside it, "(budget.xlsx, Budget, Row 6; memo.txt L3)"; the other files' parts as written.
      else if (rewriteRows && files.size > 1) edits.push(...groupRows(text, entry, owners, found, names));
      continue;
    }
    takeOut(entry);
  }
  let out = text;
  for (const edit of edits.sort((left, right) => right.span[0] - left.span[0])) {
    let [from, to] = edit.span;
    if (edit.separator) {
      // The space before it goes with it; at the start of a line, the space after it.
      let before = from;
      while (before > 0 && (out[before - 1] === " " || out[before - 1] === "\t")) before--;
      if (before > 0 && out[before - 1] !== "\n") from = before;
      else while (to < out.length && (out[to] === " " || out[to] === "\t")) to++;
    }
    out = out.slice(0, from) + edit.text + out.slice(to);
  }
  return out;
}

/**
 * The edits that write each workbook run of a citation of two files ("budget.xlsx L8" in "(budget.xlsx
 * L8; memo.txt L3)") in the current form: a run of one file, from its name to its last number, each
 * number of which is found, with one stored source of row locators.
 */
function groupRows(text: string, entry: HiderEntry, owners: ReadonlyArray<GroupNumber | undefined>, found: ReadonlyArray<ReadonlyArray<Partial<CitedSource>>>, names: ReadonlyMap<string, string>): Array<{ span: [number, number]; text: string; separator: boolean }> {
  const offset = text.slice(entry.span[0], entry.span[1]).indexOf(entry.text);
  if (offset < 0 || owners.length !== entry.numbers.length || owners.some((owner) => owner === undefined)) return [];
  const runs = new Map<number, number[]>();
  owners.forEach((owner, index) => runs.set(owner!.run, [...runs.get(owner!.run) ?? [], index]));
  const edits: Array<{ span: [number, number]; text: string; separator: boolean }> = [];
  for (const [run, indexes] of runs) {
    const owner = owners[indexes[0]!]!;
    if (owner.ids.length !== 1 || indexes.some((index) => found[index]!.length !== 1 || found[index]![0]!.documentId !== owner.ids[0])) continue;
    const name = found[indexes[0]!]![0]!.name ?? names.get(owner.ids[0]!) ?? "";
    const parts = name ? rowsParts(name, indexes.flatMap((index) => found[index]![0]!.locators ?? [])) : undefined;
    if (!parts) continue;
    const end = Math.max(...indexes.map((index) => owners[index]!.end));
    const start = entry.span[0] + offset;
    edits.push({ span: [start + run, start + end], text: parts.join("; "), separator: false });
  }
  return edits;
}

// ---- The attachments line (E17, unit u13) ----

/**
 * The line that goes before the user's words in a turn that says which files came with it
 * (`ChatTurn.attachments`): `[Attached with this message: "invoice.txt"]`. Names JSON-quoted, as
 * frames quote them; the document_id too when two files of the question share the name. A file the
 * question does not plan is "no longer available", by the name its stored rounds give, if any.
 * `planned`: the question's documents (ID and name); `names`: names of others, from the history.
 */
export function attachmentsLine(ids: readonly string[], planned: ReadonlyArray<{ id: string; name: string }>, names: ReadonlyMap<string, string>): string {
  const count = new Map<string, number>();
  for (const meta of planned) count.set(meta.name, (count.get(meta.name) ?? 0) + 1);
  const byId = new Map(planned.map((meta) => [meta.id, meta.name]));
  let gone = false;
  const items = [...new Set(ids)].map((id) => {
    const name = byId.get(id);
    if (name !== undefined) return (count.get(name) ?? 0) > 1 ? `${JSON.stringify(name)} (document_id ${JSON.stringify(id)})` : JSON.stringify(name);
    gone = true;
    const known = names.get(id);
    return known !== undefined ? `${JSON.stringify(known)}, no longer available` : "a file that is no longer available";
  });
  // "; " between them once one says ", no longer available", so the list still reads as one.
  return `[Attached with this message: ${items.join(gone && items.length > 1 ? "; " : ", ")}]`;
}

/**
 * The turns of the user that say which files came with them, by the message `toMessages` made of
 * each (the same index), and the IDs.
 */
export function attachedByTurn(given: readonly ChatMessage[], messages: readonly ModelMessage[]): Array<{ message: ModelTextMessage; ids: readonly string[] }> {
  const out: Array<{ message: ModelTextMessage; ids: readonly string[] }> = [];
  given.forEach((message, index) => {
    const ids = (message as Partial<ChatTurn>).attachments;
    const made = messages[index];
    if (message.role === "user" && Array.isArray(ids) && ids.length > 0 && made && made.role === "user") out.push({ message: made, ids });
  });
  return out;
}
