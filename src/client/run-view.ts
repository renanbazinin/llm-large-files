// The state of a running question as a page shows it (0.99.18, the rest of DX-7): the answer so
// far, the tool calls with their outcome and progress, the status line, the notices, the chips and
// how it ended, built from the events one at a time. Browser-safe: types and plain objects only.
// Every application wrote this reducer by hand from the guide; `applyAskEvent` is that code, kept
// right as events gain fields.
import type { DocumentRef, EventError, NoticeCode, NoticeDisplay, ToolOutcome } from "../events.js";
import type { SseAskEvent, SseFinishResult, SsePartialResult } from "../event-visibility.js";
import type { Evidence } from "../evidence.js";
import type { CitationAnchor, CitedSource } from "../sources.js";
import type { ToolSummary } from "../types.js";

/** A tool call of a run view: what its `tool.start` said, then its progress, then how it ended. New in 0.99.18. */
export type RunViewCall = {
  /** "call_1", "call_2"…, unique in the run. */
  callId: string;
  tool: string;
  /** One line of plain text: "Search app.log (exact) for “timeout”". Render it as text, never as HTML. */
  label: string;
  /** The arguments as the model sent them. */
  args: Record<string, unknown>;
  documentId?: string;
  round: number;
  /** The last progress of a whole-file read, while it runs. */
  progress?: { stage: "map" | "reduce"; done: number; total: number; message: string };
  /** How it ended. Absent while it runs. */
  outcome?: ToolOutcome;
  /** The finished step, when the call has one: its label and what it found. */
  step?: string;
  /** What it found, as numbers. */
  summary?: ToolSummary;
  /** What it showed the model: the document, and the lines or pages. */
  evidence?: Evidence;
  /** The error the model was sent, when the result is one. */
  error?: string;
  /** From its start to its end, in milliseconds. */
  ms?: number;
};

/** A notice of a run view: its code, its message, and where the callbacks of earlier versions showed it (`display`). New in 0.99.18. */
export type RunViewNotice = { code: NoticeCode; message: string; display: NoticeDisplay; documentIds?: string[]; counts?: { failed: number; parts: number } };

/**
 * A question as a page shows it, at one moment. Plain data that JSON can hold. Make one with
 * `createRunView()` and pass each event through `applyAskEvent`. New in 0.99.18.
 */
export type RunView = {
  /** "idle": no event yet. "running": events are coming. "finished": `run.finish` came. "failed": `run.error` came. */
  status: "idle" | "running" | "finished" | "failed";
  runId?: string;
  questionId?: string;
  /** The `seq` of the last event applied, 0 before any: what a page sends as `afterSeq` when its stream breaks. */
  seq: number;
  /**
   * The answer so far: the deltas of the `text` events joined, less what a notice with
   * `discardText` took back. Once finished, the result's `text`.
   */
  text: string;
  /**
   * False when the view missed text: it joined a running question with nothing replayed, so
   * `text` holds only what came since. A page then shows a placeholder until `run.finish`, which
   * brings the whole text.
   */
  textComplete: boolean;
  /**
   * The status line: the label of the last call started, its progress, a retry, or a notice shown
   * as activity, as the event carried it (a label and a progress message have no "…" at their
   * end; a retry and such a notice have one). Absent once the run ended.
   */
  activity?: string;
  /** The tool calls, in the order they started. */
  calls: RunViewCall[];
  /** The notices, in order: "remark" and other codes a page may want to act on. */
  notices: RunViewNotice[];
  /** The chips of the answer so far (`citation` events), in order: where each goes in `text`, and the sources it opens. */
  citations: Array<{ anchor: CitationAnchor; sources: CitedSource[] }>;
  /** Which documents went in whole and which are searched, once the `plan` event came. */
  plan?: { inline: DocumentRef[]; searchable: DocumentRef[] };
  /** The result of `run.finish`. */
  result?: SseFinishResult;
  /** The error of `run.error`: its `message` is safe to show. */
  error?: EventError;
  /** What the question found before it failed. */
  partial?: SsePartialResult;
};

/** A run view with nothing in it: `status` "idle". New in 0.99.18. */
export function createRunView(): RunView {
  return { status: "idle", seq: 0, text: "", textComplete: true, calls: [], notices: [], citations: [] };
}

/** The view with one of its calls changed, or as it is when it has no such call. */
function withCall(view: RunView, callId: string, change: (call: RunViewCall) => RunViewCall): RunViewCall[] {
  const at = view.calls.findIndex((call) => call.callId === callId);
  if (at === -1) return view.calls;
  return view.calls.map((call, index) => (index === at ? change(call) : call));
}

/**
 * The view after one more event: a new object, with the lists that changed copied, so a `useState`
 * or a store sees the change; the same object when the event changes nothing. Pure, and it never
 * throws on an event of a later version: an event type it does not know only moves `seq`.
 *
 * - An event already applied (its `seq` is not past the view's, in the same run) changes nothing,
 *   so events sent twice after a reconnect are safe.
 * - `run.start` starts a new view: a question that ran again starts clean.
 * - An event of a run the view has not seen from its start (a request that joined a running
 *   question) starts a view with `textComplete: false`.
 * - A notice with `discardText` takes text back: all of it, or what is past `keepChars`, with the
 *   chips placed there.
 * - `run.snapshot` (what a request that joins a running question gets when the events it missed
 *   are no longer kept) replaces the view with the question so far.
 * - After `run.finish` or `run.error` nothing more of that run is applied.
 *
 * It takes the events as `onEvent` gives them and as `sseMessageOf` sends them. New in 0.99.18.
 */
export function applyAskEvent(view: RunView, event: SseAskEvent): RunView {
  if (event === null || typeof event !== "object" || typeof event.type !== "string") return view;
  const sameRun = view.runId !== undefined && event.runId === view.runId;
  if (sameRun && (event.seq <= view.seq || view.status === "finished" || view.status === "failed")) return view;
  // A run this view has not seen: from its start, or (a joiner) from the middle.
  const fresh: RunView = { ...createRunView(), status: "running", runId: event.runId, ...(event.questionId !== undefined ? { questionId: event.questionId } : {}) };
  let base: RunView;
  if (event.type === "run.start") base = fresh;
  else if (!sameRun) base = { ...fresh, textComplete: false };
  // Events were missed inside the run: its text may have a hole.
  else base = event.seq > view.seq + 1 ? { ...view, textComplete: false } : view;
  const next: RunView = { ...base, seq: event.seq };
  switch (event.type) {
    case "run.start":
      return next;
    case "plan":
      return { ...next, plan: { inline: event.inline, searchable: event.searchable } };
    case "run.snapshot":
      // The question so far, in place of the events this view missed: taken as it is.
      return event.view !== null && typeof event.view === "object" ? { ...createRunView(), ...event.view, seq: event.seq } : next;
    case "text": {
      // `at` (0.99.18) says where the delta starts. Text this view does not hold before it was
      // missed; text it holds past it is written over (the same delta again, from a replay).
      const at = typeof event.at === "number" ? event.at : next.text.length;
      if (at > next.text.length) return { ...next, text: next.text + event.delta, textComplete: false };
      return { ...next, text: next.text.slice(0, at) + event.delta };
    }
    case "citation":
      return { ...next, citations: [...next.citations, { anchor: event.anchor, sources: event.sources }] };
    case "tool.start": {
      const call: RunViewCall = { callId: event.callId, tool: event.tool, label: event.label, args: event.args, ...(event.documentId !== undefined ? { documentId: event.documentId } : {}), round: event.round };
      return { ...next, calls: [...next.calls, call], activity: event.label };
    }
    case "tool.progress":
      return { ...next, calls: withCall(next, event.callId, (call) => ({ ...call, progress: { stage: event.stage, done: event.done, total: event.total, message: event.message } })), activity: event.message };
    case "tool.end":
      return {
        ...next,
        calls: withCall(next, event.callId, ({ progress: _progress, ...call }) => ({
          ...call,
          outcome: event.outcome,
          ms: event.ms,
          ...(event.step !== undefined ? { step: event.step } : {}),
          ...(event.summary !== undefined ? { summary: event.summary } : {}),
          ...(event.evidence !== undefined ? { evidence: event.evidence } : {}),
          ...(event.error !== undefined ? { error: event.error } : {}),
        })),
      };
    case "retry":
      return { ...next, activity: event.message };
    case "notice": {
      const notice: RunViewNotice = { code: event.code, message: event.message, display: event.display, ...(event.documentIds ? { documentIds: event.documentIds } : {}), ...(event.counts ? { counts: event.counts } : {}) };
      const told: RunView = { ...next, notices: [...next.notices, notice], ...(event.display === "activity" ? { activity: event.message } : {}) };
      if (!event.discardText) return told;
      // Text already shown is taken back: all of it, or what is past `keepChars`, with its chips.
      const keep = Math.max(0, Math.min(told.text.length, event.keepChars ?? 0));
      return { ...told, text: told.text.slice(0, keep), citations: told.citations.filter((chip) => chip.anchor.at < keep) };
    }
    case "run.finish": {
      const { activity: _activity, ...ended } = next;
      const result = event.result;
      // The result has the whole text and every chip, also for a view that missed some.
      const sources = new Map((result.sources ?? []).map((source) => [source.key, source as CitedSource]));
      const chips = result.anchors?.map((anchor) => ({ anchor, sources: anchor.sources.flatMap((key) => (sources.has(key) ? [sources.get(key)!] : [])) }));
      return { ...ended, status: "finished", text: typeof result.text === "string" ? result.text : ended.text, textComplete: true, ...(chips ? { citations: chips } : {}), result };
    }
    case "run.error": {
      const { activity: _activity, ...ended } = next;
      return { ...ended, status: "failed", error: event.error, ...(event.partial ? { partial: event.partial } : {}) };
    }
    default:
      // A request's start and end, and any event of a later version: the view only moves on.
      return next;
  }
}
