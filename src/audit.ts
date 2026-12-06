// The audit record of an answer (0.99.18): one plain object for an application's log that says
// which question it was, which models answered, what they were shown of which documents and when,
// what was asked for and not shown, what the answer cites and whether the model saw it, and what
// it cost. It holds no text of a document and no text of the answer.
import type { AskResult } from "./ask.js";
import type { CitationCheck } from "./citations.js";
import type { Evidence, RefusedRead } from "./evidence.js";
import type { UsageTotals } from "./model.js";
import type { CitedSource } from "./sources.js";

/** A place an answer cites, in an audit record: a `CitedSource` without its quote. New in 0.99.18. */
export type AuditSource = Omit<CitedSource, "quote">;

/**
 * What `auditRecordOf` gives: an answer as an application's log keeps it. Plain data that JSON can
 * hold. No text of a document is in it, and no text of the answer: names, IDs, lines, pages,
 * counts and times. `read[].query` is what the model searched for, in the model's words. New in
 * 0.99.18.
 */
export type AuditRecord = {
  /** `AskOptions.questionId`, when the question had one. */
  questionId?: string;
  /** The adapter ids of the models that were asked, in the order of `usage.byModel`. */
  models: string[];
  /** Whether the answer is one (`AskResult.answered`). */
  answered: boolean;
  /** How the answer ended (`AskResult.finish`), in the provider's word (`finishReason`), and why a prompt was refused (`blockReason`). */
  finish?: AskResult["finish"];
  finishReason?: string;
  blockReason?: string;
  /**
   * What the model was shown, in order (`AskResult.evidence`): each file sent whole, then what each
   * tool call showed, the document, its lines or pages, the call (`callId`) and when (`time`).
   */
  read: Evidence[];
  /** The tool calls that showed the model less than they asked for, or nothing (`AskResult.refusedReads`): refused, replaced by your hook, failed, or not run. */
  refused: RefusedRead[];
  /**
   * Each place the answer cites (`AskResult.sources`, with `citationMarkers` "remove" or
   * "token"), without its quote: the file, the lines, where a person finds them (`locators`), and
   * how far the model was shown them (`seen`, `shown`, `redacted`). Empty when the question kept
   * its citation marks: `citations` then says what was cited.
   */
  sources: AuditSource[];
  /** The citations of the answer checked against what was shown (`AskResult.citations`): how many are supported, and each one's file, lines and status. */
  citations?: CitationCheck;
  /** The documents the answer used (`AskResult.usedDocumentIds`), and those of the question that were missing. */
  usedDocumentIds?: string[];
  missing?: string[];
  /** Model requests of the chat, and the tokens and requests of the whole question, per model. */
  turns: number;
  usage: UsageTotals;
};

/** A copy of plain data. */
const copy = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

/**
 * The audit record of an answer: who was asked, what was read, what was refused, what is cited and
 * whether it was shown, and what it cost, with no text of a document and no text of the answer.
 * For your log or your database, next to the user and the time you know. It reads the result
 * `askWithFiles` returns, the `result` of `run.finish`, or a partial result (`partialResultOf`).
 * The record is a copy: changing it changes nothing of the result. New in 0.99.18.
 *
 * Left out, because they hold text: `text`, `modelText`, `remarks`, `steps` (which quote the
 * model's words), `toolTurns`, the `plan` (document metadata), and each source's `quote`.
 */
export function auditRecordOf(result: Pick<AskResult, "answered" | "evidence" | "turns" | "usage"> & Partial<AskResult>): AuditRecord {
  const { questionId, finish, finishReason, blockReason, citations, usedDocumentIds, missing } = result;
  return {
    ...(typeof questionId === "string" ? { questionId } : {}),
    models: Object.keys(result.usage?.byModel ?? {}),
    answered: result.answered === true,
    ...(finish !== undefined ? { finish } : {}),
    ...(typeof finishReason === "string" ? { finishReason } : {}),
    ...(typeof blockReason === "string" ? { blockReason } : {}),
    read: copy(result.evidence ?? []),
    refused: copy(result.refusedReads ?? []),
    sources: (result.sources ?? []).map(({ quote: _quote, ...source }) => copy(source)),
    ...(citations ? { citations: copy(citations) } : {}),
    ...(usedDocumentIds ? { usedDocumentIds: [...usedDocumentIds] } : {}),
    ...(missing ? { missing: [...missing] } : {}),
    turns: result.turns,
    usage: copy(result.usage),
  };
}
